/**
 * Lecture de l'état des pièces et exécution des commandes.
 *
 * Une commande se déroule ainsi :
 *   1. on lit l'état de la pièce (mémoire récente, sinon Atlantic : ≈ 2 s) ;
 *   2. planCommand() la valide et la traduit en écritures de capacités ;
 *   3. chaque écriture est envoyée, puis on suit son « exécution » côté Atlantic
 *      jusqu'à confirmation, refus, ou expiration du délai d'attente ;
 *   4. confirmée, le relais retient les valeurs écrites : la commande suivante
 *      n'a pas à relire l'état, et une lecture d'Atlantic encore en retard (il
 *      met quelques secondes à montrer une valeur confirmée) ne les efface pas.
 * Le journal (console.log du Worker) indique où le temps est passé.
 */

import { absenceDevice, ABSENCE_CAP, planAbsence, readAbsence, setupBody, windowValue } from "./absence.js";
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

/** Lit une exécution une fois : "confirmed", "pending" (pas encore finie, ou illisible) ou "failed". */
async function checkExecution(run, executionId) {
  run.trace.checks += 1;
  const state = await run.client.getExecutionState(executionId);
  if (state === EXECUTION_DONE) return "confirmed";
  if (state === null || state === EXECUTION_WAITING || state === EXECUTION_RUNNING) return "pending";
  return "failed";
}

/** Suit une exécution jusqu'à sa fin, ou jusqu'au bout du délai d'attente ("pending"). */
async function waitForExecution(run, executionId) {
  const started = run.now();
  try {
    for (const delay of EXECUTION_POLL_DELAYS_MS) {
      await run.sleep(delay);
      const outcome = await checkExecution(run, executionId);
      if (outcome !== "pending") return outcome;
    }
    return "pending";
  } finally {
    run.trace.waitMs += run.now() - started;
  }
}

async function send(run, roomId, { capabilityId, value }) {
  const started = run.now();
  const { status, executionId } = await run.client.writeCapability(roomId, capabilityId, value);
  run.trace.writes += 1;
  run.trace.sendMs += run.now() - started;
  if (!executionId) {
    throw new CommandError(
      "COMMAND_REFUSED",
      status >= 500
        ? `Les serveurs d'Atlantic ont une erreur (HTTP ${status}). Réessayez plus tard, ou utilisez la télécommande.`
        : `Atlantic a refusé la commande (HTTP ${status}).`,
    );
  }
  return executionId;
}

/** Contexte d'une commande : client, horloge, et relevé des temps pour le journal. */
function newRun(client, { now, sleep }) {
  return { client, now, sleep, trace: { state: null, writes: 0, sendMs: 0, waitMs: 0, checks: 0 } };
}

/** Retient (confirmées) ou oublie (incertaines) les valeurs d'une commande. */
function recordWrites(roomId, writes, confirmed, now) {
  for (const { capabilityId, value } of writes) {
    const key = `${roomId}:${capabilityId}`;
    if (confirmed) confirmedWrites.set(key, { value, until: now() + CONFIRMED_MS });
    else confirmedWrites.delete(key);
  }
}

/**
 * Écritures dépendantes (ex. durée de dérogation, puis dérogation, puis
 * consigne) : chacune attend la confirmation de la précédente.
 */
async function runInOrder(run, roomId, writes) {
  const outcomes = [];
  for (const write of writes) {
    const outcome = await waitForExecution(run, await send(run, roomId, write));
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
async function runAsBatch(run, roomId, writes) {
  const executions = [];
  for (const write of writes) executions.push(await send(run, roomId, write));
  const last = await waitForExecution(run, executions.at(-1));
  const others = [];
  for (const executionId of executions.slice(0, -1)) others.push(await checkExecution(run, executionId));
  return [...others, last];
}

/**
 * Valide puis exécute une commande sur une pièce.
 * @returns {Promise<{ status: "confirmed" | "pending", elapsedMs: number, trace: object, program?: object }>}
 *   trace : où le temps est passé (pour le journal, pas pour le téléphone)
 * @throws {CommandError} demande invalide, pièce inconnue, ou refus d'Atlantic
 */
export async function runCommand(client, env, { roomId, setting, value }, { now, sleep }) {
  const started = now();
  const run = newRun(client, { now, sleep });
  const fromMemory = inMemory(env, now, SETUP_MAX_AGE_MS);
  const setup = withConfirmedWrites(await loadSetup(client, env, now, SETUP_MAX_AGE_MS), now);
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
export function describeTrace({ state, writes, sendMs, waitMs, checks }) {
  const plural = (n, word) => `${n} ${word}${n > 1 ? "s" : ""}`;
  return [
    state === "memory" ? "état en mémoire" : `état relu chez Atlantic en ${state} ms`,
    `${plural(writes, "écriture")} (envoi ${sendMs} ms)`,
    `attente d'Atlantic ${waitMs} ms`,
    plural(checks, "vérification"),
  ].join(" · ");
}

/**
 * Programme ou annule l'absence de tout le logement.
 * @param {{ start: number, end: number } | null} request  null pour annuler
 */
export async function runAbsence(client, env, request, { now, sleep }) {
  const started = now();
  const window = request === null ? null : planAbsence(request, now());
  const setup = await loadSetup(client, env, now, SETUP_MAX_AGE_MS);
  const hub = absenceDevice(setup);
  if (!hub) throw new CommandError("UNKNOWN_SETTING", "Ce logement ne propose pas de mode Absence.");

  let outcome;
  try {
    const { status } = await client.putSetup(setup.id, setupBody(setup, window));
    if (status < 200 || status >= 300) {
      throw new CommandError("COMMAND_REFUSED", `Atlantic a refusé l'absence (HTTP ${status}).`);
    }
    // Le logement a pris la fenêtre ; on la recopie sur le hub, comme l'appli
    // Cozytouch. Un refus du hub n'annule pas l'absence : elle reste « en attente ».
    const { executionId } = await client.writeCapability(hub.deviceId, ABSENCE_CAP.window, windowValue(window));
    outcome = executionId ? await waitForExecution(newRun(client, { now, sleep }), executionId) : "pending";
  } finally {
    // Le hub arrête ou relance les unités : ni l'état lu ni les valeurs retenues ne tiennent plus.
    setupCache = null;
    confirmedWrites.clear();
  }
  return { status: outcome === "confirmed" ? "confirmed" : "pending", elapsedMs: now() - started };
}
