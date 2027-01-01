/**
 * Lecture de l'état des pièces et exécution des commandes.
 *
 * Une commande se déroule ainsi :
 *   1. on lit l'état de la pièce (mémoire récente, sinon Atlantic : ≈ 2 s) ;
 *   2. planCommand() la valide et la traduit en écritures de capacités ;
 *   3. chaque écriture est envoyée, puis on suit son « exécution » côté Atlantic
 *      jusqu'à confirmation, refus, ou expiration du délai d'attente ; si Atlantic
 *      tarde à répondre, c'est l'état du logement qui confirme la valeur écrite ;
 *   4. confirmée, le relais retient les valeurs écrites : la commande suivante
 *      n'a pas à relire l'état, et une lecture d'Atlantic encore en retard (il
 *      met quelques secondes à montrer une valeur confirmée) ne les efface pas.
 * Le journal (console.log du Worker) indique où le temps est passé.
 */

import { absenceDevice, ABSENCE_CAP, planAbsence, readAbsence, setupBody, windowValue } from "./absence.js";
import { AtlanticError } from "./atlantic.js";
import { CommandError } from "./errors.js";
import { planCommand, readRooms } from "./rooms.js";

/** Âge maximal de l'état en cache pour valider une commande. */
const SETUP_MAX_AGE_MS = 60_000;

/**
 * Attentes successives avant chaque lecture d'une exécution (9 s au total).
 * Toutes les 0,5 s pendant 2,5 s, là où Atlantic répond le plus souvent, puis
 * de plus en plus espacées : au plus 10 lectures, pour ménager le quota
 * d'Atlantic (≈ 30 requêtes par minute, partagé avec l'appli officielle).
 */
const EXECUTION_POLL_DELAYS_MS = [500, 500, 500, 500, 500, 700, 1000, 1300, 1500, 2000];

/** Durée pendant laquelle une valeur confirmée prime sur une lecture d'Atlantic qui ne la montre pas. */
const CONFIRMED_MS = 90_000;

const EXECUTION_WAIT_MAX_MS = 12_000;

const SLOW_ANSWER_MS = 3000;
const SHORTER_WAIT_AFTER_A_SLOW_ANSWER = 6;
const HOME_CHECK_DELAYS_MS = [0, 2000, 3000, 4000];
const HOME_WATCH_MS = 9000;

const PROGRAM_SETTINGS = new Set(["program", "schedule"]);

const EXECUTION_WAITING = 1;
const EXECUTION_RUNNING = 2;
const EXECUTION_DONE = 3;

/*
 * Dernier état lu, partagé entre les requêtes d'une même instance du Worker :
 * il évite une lecture complète (≈ 2 s) avant chaque commande.
 */
let setupCache = null; // { at, account, setup }

/*
 * Valeurs confirmées par Atlantic qu'il ne montre pas encore dans sa vue du
 * logement. Elles servent à préparer les commandes suivantes, et s'effacent dès
 * qu'une lecture les montre, au bout de 90 s, ou quand une absence est envoyée.
 */
const confirmedWrites = new Map(); // "deviceId:capabilityId" → { value, until }

/** Vide le cache (utilisé par les tests). */
export function resetSetupCache() {
  setupCache = null;
  confirmedWrites.clear();
}

// maxAgeMs = 0 : toujours relire (« < » et non « <= », même dans la même milliseconde).
const inMemory = (env, now, maxAgeMs) =>
  Boolean(setupCache && setupCache.account === env.COZYTOUCH_EMAIL && now() - setupCache.at < maxAgeMs);

async function loadSetup(client, env, now, maxAgeMs) {
  if (inMemory(env, now, maxAgeMs)) return setupCache.setup;
  const setup = await client.getSetup();
  setupCache = { at: now(), account: env.COZYTOUCH_EMAIL, setup };
  forgetShownWrites(setup, now);
  return setup;
}

function findCapability(setup, key) {
  const [deviceId, capabilityId] = key.split(":").map(Number);
  return setup.devices?.find((d) => d.deviceId === deviceId)?.capabilities?.find((c) => c.capabilityId === capabilityId);
}

/** Oublie les valeurs confirmées qu'Atlantic montre enfin, et celles de plus de 90 s. */
function forgetShownWrites(setup, now) {
  for (const [key, { value, until }] of confirmedWrites) {
    if (until <= now() || findCapability(setup, key)?.value === value) confirmedWrites.delete(key);
  }
}

/** L'état lu chez Atlantic, complété des valeurs confirmées qu'il ne montre pas encore. */
function withConfirmedWrites(setup, now) {
  const pending = [...confirmedWrites].filter(([, { until }]) => until > now());
  if (!pending.length) return setup;
  const copy = structuredClone(setup);
  for (const [key, { value }] of pending) {
    const capability = findCapability(copy, key);
    if (capability) capability.value = value;
  }
  return copy;
}

/** État complet des pièces, toujours relu chez Atlantic. */
export async function readState(client, env, now) {
  const setup = await loadSetup(client, env, now, 0);
  return {
    rooms: readRooms(setup, now()),
    absence: readAbsence(setup),
    updatedAt: new Date(now()).toISOString(),
  };
}

export async function readKnownState(client, env, now) {
  const setup = withConfirmedWrites(await loadSetup(client, env, now, 0), now);
  return { rooms: readRooms(setup, now()), absence: readAbsence(setup) };
}

function patiently(run, promise, patienceMs = run.slowMs) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new AtlanticError("TIMEOUT", "Le cloud Atlantic tarde à répondre.")), patienceMs);
  });
  promise.catch(() => {});
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

const isDoubtful = (err) => err.code === "TIMEOUT" || err.code === "UPSTREAM" || err.status >= 500;

const compact = (value) => String(value).replaceAll(" ", "");

const sameValue = (a, b) => a != null && a !== "" && (compact(a) === compact(b) || Number(a) === Number(b));

const showsWrites = (deviceId, writes) => (setup) =>
  writes.every(({ capabilityId, value }) => sameValue(findCapability(setup, `${deviceId}:${capabilityId}`)?.value, value));

const showsAbsence = (window) => (setup) => {
  const { status, start, end } = readAbsence(setup);
  return window ? status !== "off" && start === window.start && end === window.end : status === "off";
};

async function homeShows(run, shows) {
  if (!run.reading) {
    run.trace.homeReads += 1;
    run.reading = loadSetup(run.client, run.env, run.now, 0).finally(() => (run.reading = null));
  }
  return shows(await patiently(run, run.reading));
}

async function watchHome(run, { shows, canProve, doubt, sendings }) {
  let reason = doubt;
  const answers = [];
  for (const sending of sendings) {
    sending.then(
      (executionId) => answers.push(executionId),
      (err) => (reason = isDoubtful(reason) ? err : reason),
    );
  }
  const allAnswered = () => answers.length === sendings.length;
  const checkAnswer = async () => (sendings.length === 1 && answers[0] ? checkExecution(run, answers[0]) : "pending");
  run.watchEnd ??= run.now() + HOME_WATCH_MS;
  for (const delay of HOME_CHECK_DELAYS_MS) {
    if (delay > 0 && run.now() + delay > run.watchEnd) break;
    await run.sleep(delay);
    if (!isDoubtful(reason)) throw reason;
    if (answers[0] === null) return "confirmed";
    const [execution, home] = await Promise.allSettled([checkAnswer(), canProve && homeShows(run, shows)]);
    if (home.value === true) return "confirmed";
    if (execution.value && execution.value !== "pending") return execution.value;
    if ([execution, home].some((check) => check.reason && !isDoubtful(check.reason))) break;
  }
  if (allAnswered() || reason.code === "TIMEOUT") return "pending";
  throw reason;
}

/** Lit une exécution une fois : "confirmed", "pending" (pas encore finie, ou illisible) ou "failed". */
async function checkExecution(run, executionId) {
  run.trace.checks += 1;
  const state = await patiently(run, run.client.getExecutionState(executionId));
  if (state === EXECUTION_DONE) return "confirmed";
  if (state === null || state === EXECUTION_WAITING || state === EXECUTION_RUNNING) return "pending";
  return "failed";
}

/** Suit une exécution jusqu'à sa fin, ou jusqu'au bout du délai d'attente ("pending"). */
async function waitForExecution(run, executionId) {
  const started = run.now();
  try {
    for (const delay of EXECUTION_POLL_DELAYS_MS) {
      if (run.now() - started + delay > EXECUTION_WAIT_MAX_MS) break;
      await run.sleep(delay);
      const outcome = await checkExecution(run, executionId);
      if (outcome !== "pending") return outcome;
    }
    return "pending";
  } finally {
    run.trace.waitMs += run.now() - started;
  }
}

async function send(run, deviceId, { capabilityId, value }) {
  const started = run.now();
  run.trace.writes += 1;
  const { status, executionId } = await run.client.writeCapability(deviceId, capabilityId, value);
  run.trace.sendMs += run.now() - started;
  if (!executionId) {
    const refusal = new CommandError(
      "COMMAND_REFUSED",
      status >= 500
        ? `Les serveurs d'Atlantic ont une erreur (HTTP ${status}). Réessayez plus tard, ou utilisez la télécommande.`
        : `Atlantic a refusé la commande (HTTP ${status}).`,
    );
    throw Object.assign(refusal, { status });
  }
  return executionId;
}

/** Contexte d'une commande : client, horloge, et relevé des temps pour le journal. */
function newRun(client, env, { now, sleep, slowMs = SLOW_ANSWER_MS }) {
  const trace = { state: null, writes: 0, sendMs: 0, waitMs: 0, checks: 0, homeReads: 0 };
  return { client, env, now, sleep, slowMs, trace, before: null, reading: null, watchEnd: null };
}

/** Retient (confirmées) ou oublie (incertaines) les valeurs d'une commande. */
function recordWrites(roomId, writes, confirmed, now) {
  for (const { capabilityId, value } of writes) {
    const key = `${roomId}:${capabilityId}`;
    if (confirmed) confirmedWrites.set(key, { value, until: now() + CONFIRMED_MS });
    else confirmedWrites.delete(key);
  }
}

async function sendAll(run, deviceId, writes, doubt = null) {
  const sent = { sendings: [], executions: [], doubt };
  for (const write of writes) {
    const sending = send(run, deviceId, write);
    sent.sendings.push(sending);
    try {
      sent.executions.push(await patiently(run, sending, sent.doubt ? run.slowMs / SHORTER_WAIT_AFTER_A_SLOW_ANSWER : run.slowMs));
    } catch (err) {
      if (!isDoubtful(err)) throw err;
      sent.doubt ??= err;
    }
  }
  return sent;
}

/**
 * Écritures dépendantes (ex. durée de dérogation, puis dérogation, puis
 * consigne) : chacune attend la confirmation de la précédente. Si Atlantic tarde
 * à répondre, les suivantes partent sans attendre et sont vérifiées ensemble.
 */
async function runInOrder(run, deviceId, writes) {
  const outcomes = [];
  for (let i = 0; i < writes.length; i += 1) {
    const sending = send(run, deviceId, writes[i]);
    let outcome;
    try {
      outcome = await waitForExecution(run, await patiently(run, sending));
    } catch (doubt) {
      if (!isDoubtful(doubt)) throw doubt;
      const end = doubt.code === "TIMEOUT" ? writes.length : i + 1;
      const { sendings } = await sendAll(run, deviceId, writes.slice(i + 1, end), doubt);
      outcome = await watchHome(run, {
        shows: showsWrites(deviceId, writes.slice(i, end)),
        canProve: !showsWrites(deviceId, writes.slice(-1))(run.before),
        doubt,
        sendings: [sending, ...sendings],
      });
      i = end - 1;
    }
    if (outcome === "failed") return ["failed"];
    outcomes.push(outcome);
  }
  return outcomes;
}

/**
 * Écritures indépendantes (un jour de programme par écriture) : on envoie tout,
 * on suit la dernière jusqu'au bout, puis on vérifie les autres une seule fois.
 * Suivre chaque jour séparément dépasserait vite le quota d'Atlantic (≈ 30 req/min).
 */
async function runAsBatch(run, deviceId, writes) {
  const { sendings, executions, doubt } = await sendAll(run, deviceId, writes);
  const shows = showsWrites(deviceId, writes);
  const watch = (reason) => watchHome(run, { shows, canProve: !shows(run.before), doubt: reason, sendings });
  if (doubt) return [await watch(doubt)];
  try {
    const last = await waitForExecution(run, executions.at(-1));
    const others = [];
    for (const executionId of executions.slice(0, -1)) others.push(await checkExecution(run, executionId));
    return [...others, last];
  } catch (err) {
    if (!isDoubtful(err)) throw err;
    return [await watch(err)];
  }
}

/**
 * Valide puis exécute une commande sur une pièce.
 * @returns {Promise<{ status: "confirmed" | "pending", elapsedMs: number, trace: object, program?: object }>}
 *   trace : où le temps est passé (pour le journal, pas pour le téléphone)
 * @throws {CommandError} demande invalide, pièce inconnue, ou refus d'Atlantic
 */
export async function runCommand(client, env, { roomId, setting, value }, { now, sleep, slowMs }) {
  const started = now();
  const run = newRun(client, env, { now, sleep, slowMs });
  const fromMemory = inMemory(env, now, SETUP_MAX_AGE_MS);
  run.before = await loadSetup(client, env, now, SETUP_MAX_AGE_MS);
  const setup = withConfirmedWrites(run.before, now);
  run.trace.state = fromMemory ? "memory" : now() - started;
  const readRoom = (source) => readRooms(source, now()).find((r) => r.id === roomId);
  const room = readRoom(setup);
  if (!room) throw new CommandError("ROOM_NOT_FOUND", "Pièce introuvable.");

  const writes = planCommand(room, setting, value);
  let outcomes = [];
  try {
    outcomes = setting === "schedule" ? await runAsBatch(run, roomId, writes) : await runInOrder(run, roomId, writes);
  } finally {
    // Confirmé : la mémoire reste bonne, complétée des valeurs écrites. Sinon, l'état
    // est incertain : la prochaine lecture viendra d'Atlantic.
    const confirmed = outcomes.length > 0 && outcomes.every((o) => o === "confirmed");
    recordWrites(roomId, writes, confirmed, now);
    if (!confirmed) setupCache = null;
  }
  if (outcomes.includes("failed")) {
    throw new CommandError("COMMAND_FAILED", "L'unité n'a pas pu appliquer la commande.");
  }
  const result = { status: outcomes.includes("pending") ? "pending" : "confirmed", elapsedMs: now() - started, trace: run.trace };
  if (result.status === "confirmed" && PROGRAM_SETTINGS.has(setting)) {
    result.program = readRoom(withConfirmedWrites(setup, now)).program;
  }
  return result;
}

/** Ligne de journal : où le temps d'une commande est passé. */
export function describeTrace({ state, writes, sendMs, waitMs, checks, homeReads }) {
  const plural = (n, word) => `${n} ${word}${n > 1 ? "s" : ""}`;
  return [
    state === "memory" ? "état en mémoire" : `état relu chez Atlantic en ${state} ms`,
    `${plural(writes, "écriture")} (envoi ${sendMs} ms)`,
    `attente d'Atlantic ${waitMs} ms`,
    plural(checks, "vérification"),
    homeReads > 0 && `réponse lente, ${plural(homeReads, "contrôle")} de l'état`,
  ]
    .filter(Boolean)
    .join(" · ");
}

async function saveAbsence(run, setup, window) {
  const { status } = await run.client.putSetup(setup.id, setupBody(setup, window));
  if (status >= 200 && status < 300) return null;
  throw Object.assign(new CommandError("COMMAND_REFUSED", `Atlantic a refusé l'absence (HTTP ${status}).`), { status });
}

async function applyAbsence(run, setup, window) {
  const sending = saveAbsence(run, setup, window);
  try {
    await patiently(run, sending);
    return "confirmed";
  } catch (doubt) {
    if (!isDoubtful(doubt)) throw doubt;
    const shows = showsAbsence(window);
    return watchHome(run, { shows, canProve: !shows(setup), doubt, sendings: [sending] });
  }
}

/**
 * Programme ou annule l'absence de tout le logement.
 * @param {{ start: number, end: number } | null} request  null pour annuler
 */
export async function runAbsence(client, env, request, { now, sleep, slowMs }) {
  const started = now();
  const window = request === null ? null : planAbsence(request, now());
  const setup = await loadSetup(client, env, now, SETUP_MAX_AGE_MS);
  const hub = absenceDevice(setup);
  if (!hub) throw new CommandError("UNKNOWN_SETTING", "Ce logement ne propose pas de mode Absence.");

  const run = newRun(client, env, { now, sleep, slowMs });
  run.before = setup;
  let outcome;
  try {
    outcome = await applyAbsence(run, setup, window);
    // Le logement a pris la fenêtre ; on la recopie sur le hub, comme l'appli
    // Cozytouch. Un refus du hub n'annule pas l'absence : elle reste « en attente ».
    if (outcome === "confirmed") {
      const copy = { capabilityId: ABSENCE_CAP.window, value: windowValue(window) };
      [outcome] = await runInOrder(run, hub.deviceId, [copy]).catch((err) => {
        if (err instanceof CommandError) return ["pending"];
        throw err;
      });
    }
  } finally {
    // Le hub arrête ou relance les unités : ni l'état lu ni les valeurs retenues ne tiennent plus.
    setupCache = null;
    confirmedWrites.clear();
  }
  return { status: outcome === "confirmed" ? "confirmed" : "pending", elapsedMs: now() - started };
}
