import { AtlanticError } from "./atlantic.js";
import { readKnownState, runCommand } from "./commands.js";
import { CommandError } from "./errors.js";

const DURATIONS_MIN = [5, 10, 15, 20];
const MINUTE_MS = 60_000;
const MAX_RETRY_DELAY_MS = 5 * MINUTE_MS;
const GIVE_UP_AFTER_MS = 120 * MINUTE_MS;
const NOTICE_BEFORE_MS = 2 * MINUTE_MS;
const FAILURES_BEFORE_ALERT = 2;
const STOP_RETRY_MS = 30_000;
const MAX_STOP_TRIES = 3;
const STORAGE_KEY = "airing";

const ENDING_SOON = {
  title: "Fin de l'aération dans 2 min",
  body: "Fermez les fenêtres : la pompe à chaleur va redémarrer.",
  ttl: 120,
};
const STOP_FAILED = {
  title: "Arrêt impossible",
  body: "Une pièce ne s'est pas arrêtée pour l'aération. Éteignez-la avec la télécommande.",
  ttl: 600,
};
const RESTART_LATE = {
  title: "Rallumage en retard",
  body: "Une pièce n'est pas encore rallumée. Cocon réessaie tout seul : ouvrez l'appli pour suivre.",
  ttl: 3600,
};
const RESTART_ABANDONED = {
  title: "Rallumage impossible",
  body: "Cocon n'a pas pu rallumer une pièce. Rallumez-la depuis l'appli ou avec la télécommande.",
  ttl: 12 * 3600,
};

const waitingRooms = (airing) => airing.rooms.filter((room) => room.stopped === false);
const canRetryStop = (airing) => waitingRooms(airing).length > 0 && airing.stopTries < MAX_STOP_TRIES;

export class AiringTimer {
  constructor(storage, { stop, restart, notify, now = Date.now }) {
    this.storage = storage;
    this.stop = stop;
    this.restart = restart;
    this.notify = notify;
    this.now = now;
  }

  async read() {
    return (await this.storage.get(STORAGE_KEY)) ?? null;
  }

  async begin({ endsAt, rooms }) {
    const ids = rooms.map((room) => room.id);
    const paused = ((await this.read())?.rooms ?? []).filter((room) => !ids.includes(room.id));
    const stopping = rooms.map((room) => ({ ...room, stopped: false }));
    await this.schedule({ endsAt, rooms: [...paused, ...stopping], attempts: 0, stopTries: 0, announced: false });
  }

  async schedule(airing) {
    const notice = airing.announced ? airing.endsAt : airing.endsAt - NOTICE_BEFORE_MS;
    await this.storage.put(STORAGE_KEY, airing);
    await this.storage.setAlarm(canRetryStop(airing) ? this.now() + STOP_RETRY_MS : notice);
    return airing;
  }

  async confirmStopped(roomIds) {
    const airing = await this.read();
    if (!airing) return null;
    const rooms = airing.rooms.map((room) => (roomIds.includes(room.id) ? { ...room, stopped: true } : room));
    return this.schedule({ ...airing, rooms });
  }

  async waitingIds() {
    const airing = await this.read();
    return airing && this.now() < airing.endsAt ? waitingRooms(airing).map((room) => room.id) : [];
  }

  async release(roomIds) {
    const airing = await this.read();
    if (!airing) return null;
    const rooms = airing.rooms.filter((room) => !roomIds.includes(room.id));
    if (!rooms.length) return this.clear();
    const kept = { ...airing, rooms };
    await this.storage.put(STORAGE_KEY, kept);
    return kept;
  }

  async follow(roomId, program) {
    const airing = await this.read();
    if (!airing) return;
    const rooms = airing.rooms.map((room) => (room.id === roomId ? { ...room, program } : room));
    await this.storage.put(STORAGE_KEY, { ...airing, rooms });
  }

  async finish(restartedIds) {
    const airing = await this.release(restartedIds);
    if (!airing) return null;
    const now = this.now();
    const endsAt = Math.min(airing.endsAt, now);
    if (now - endsAt >= GIVE_UP_AFTER_MS) {
      console.error("Aération : rallumage abandonné", airing.rooms.map((room) => room.id).join(", "));
      await this.clear();
      await this.tell(RESTART_ABANDONED);
      return null;
    }
    const late = { ...airing, endsAt, attempts: airing.attempts + 1 };
    await this.storage.put(STORAGE_KEY, late);
    await this.storage.setAlarm(now + Math.min(late.attempts * MINUTE_MS, MAX_RETRY_DELAY_MS));
    if (late.attempts === FAILURES_BEFORE_ALERT) await this.tell(RESTART_LATE);
    return late;
  }

  async alarm() {
    const airing = await this.read();
    if (!airing) return;
    if (this.now() < airing.endsAt) {
      if (canRetryStop(airing)) return this.retryStop(airing);
      if (!airing.announced) return this.announce(airing);
    }
    let restarted = [];
    try {
      restarted = await this.restart(airing.rooms);
    } catch (err) {
      console.error("Aération : rallumage impossible", err?.code, err?.message);
    }
    console.log("Aération terminée", `${restarted.length}/${airing.rooms.length} pièces`, `essai ${airing.attempts + 1}`);
    await this.finish(restarted);
  }

  async retryStop(airing) {
    let stopped = [];
    try {
      stopped = await this.stop(waitingRooms(airing), () => this.waitingIds());
    } catch (err) {
      console.error("Aération : arrêt impossible", err?.code, err?.message);
    }
    const latest = await this.confirmStopped(stopped);
    if (!latest) return;
    const tried = await this.schedule({ ...latest, stopTries: latest.stopTries + 1 });
    const waiting = waitingRooms(tried).length;
    console.log("Aération : nouvel essai d'arrêt", tried.stopTries, waiting ? `${waiting} en attente` : "réussi");
    if (waiting && !canRetryStop(tried)) await this.tell(STOP_FAILED);
  }

  async announce(airing) {
    if (this.now() < airing.endsAt - NOTICE_BEFORE_MS) return this.schedule(airing);
    await this.schedule({ ...airing, announced: true });
    const restarting = airing.rooms.some(({ stopAt }) => stopAt === null || stopAt > airing.endsAt);
    if (restarting) await this.tell(ENDING_SOON);
  }

  async tell(message) {
    try {
      await this.notify(message);
    } catch (err) {
      console.error("Notification : envoi impossible", err?.message);
    }
  }

  async clear() {
    await this.storage.delete(STORAGE_KEY);
    await this.storage.deleteAlarm();
    return null;
  }
}

export function publicAiring(airing) {
  if (!airing) return null;
  const waiting = waitingRooms(airing).map((room) => room.id);
  return {
    endsAt: airing.endsAt,
    late: airing.attempts > 0,
    waiting,
    stuck: waiting.length > 0 && !canRetryStop(airing),
    rooms: airing.rooms.map(({ id, mode }) => ({ id, mode })),
  };
}

function planAiring({ rooms, absence }, minutes, now) {
  const endsAt = now + minutes * MINUTE_MS;
  if (absence.status === "on" || (absence.status === "scheduled" && absence.start * 1000 <= endsAt)) {
    throw new CommandError("INVALID_STATE", "Une absence est en cours ou commence bientôt : les unités s'arrêtent déjà.");
  }
  const running = rooms.filter((room) => room.available && room.mode !== "off" && room.mode !== "unknown");
  if (!running.length) throw new CommandError("INVALID_STATE", "Toutes les pièces sont déjà à l'arrêt.");
  return {
    endsAt,
    rooms: running.map(({ id, name, mode, program }) => ({
      id,
      name,
      mode,
      program: program?.active ?? false,
      stopAt: program?.next?.off ? now + program.next.inMinutes * MINUTE_MS : null,
    })),
  };
}

export async function startAiring(client, env, timer, minutes, { now, sleep }) {
  if (!DURATIONS_MIN.includes(minutes)) throw new CommandError("INVALID_VALUE", "Durée attendue : 5, 10, 15 ou 20 minutes.");
  const started = now();
  const state = await readKnownState(client, env, now);
  const plan = planAiring(state, minutes, now());
  await timer.begin(plan);

  const outcomes = await Promise.allSettled(
    plan.rooms.map(({ id }) => runCommand(client, env, { roomId: id, setting: "mode", value: "off" }, { now, sleep })),
  );
  outcomes.forEach(({ reason }, i) => {
    if (reason) console.error("Aération : arrêt impossible", plan.rooms[i].id, reason.code, reason.message);
  });
  const stopped = plan.rooms.filter((_, i) => outcomes[i].value?.status === "confirmed");
  const airing = await timer.confirmStopped(stopped.map((room) => room.id));

  const refused = plan.rooms.filter((_, i) => outcomes[i].reason instanceof CommandError);
  if (refused.length) {
    const kept = await timer.release(refused.map((room) => room.id));
    const names = refused.map((room) => room.name).join(" et ");
    const { reason } = outcomes.find((outcome) => outcome.reason instanceof CommandError);
    throw new CommandError(
      "COMMAND_FAILED",
      `Arrêt impossible : ${names}. ${reason.message}${kept ? " L'autre pièce se rallumera comme prévu." : ""}`,
    );
  }
  return {
    status: stopped.length === plan.rooms.length ? "confirmed" : "pending",
    elapsedMs: now() - started,
    airing: publicAiring(airing),
  };
}

async function eachRoom(planned, action) {
  const done = await Promise.all(
    planned.map(async (plan) => {
      try {
        return await action(plan);
      } catch (err) {
        console.error("Aération : ordre refusé", plan.id, err?.code, err?.message);
        return false;
      }
    }),
  );
  return planned.filter((_, i) => done[i]).map((plan) => plan.id);
}

export async function stopRooms(client, env, planned, { now, sleep, stillWaiting }) {
  const { rooms } = await readKnownState(client, env, now);
  const wanted = await stillWaiting();
  return eachRoom(
    planned.filter((plan) => wanted.includes(plan.id)),
    async ({ id }) => {
      if (rooms.find((room) => room.id === id)?.mode === "off") return true;
      const { status } = await runCommand(client, env, { roomId: id, setting: "mode", value: "off" }, { now, sleep });
      return status === "confirmed";
    },
  );
}

async function restartRoom(plan, room, { now, force, send }) {
  if (plan.stopAt !== null && plan.stopAt <= now()) return true;
  if (!room) return false;
  if (force || room.mode === "off") {
    if (!(await send("mode", plan.mode))) return false;
  } else if (room.mode !== plan.mode) {
    return true;
  }
  return !plan.program || room.program?.active !== false || send("program", true);
}

export async function restartRooms(client, env, planned, { now, sleep, force = false }) {
  const { rooms, absence } = await readKnownState(client, env, now);
  if (absence.status === "on") return planned.map((plan) => plan.id);
  return eachRoom(planned, (plan) => {
    const send = async (setting, value) =>
      (await runCommand(client, env, { roomId: plan.id, setting, value }, { now, sleep })).status === "confirmed";
    return restartRoom(plan, rooms.find((room) => room.id === plan.id), { now, force, send });
  });
}

export async function stopAiring(client, env, timer, { now, sleep }) {
  const started = now();
  const airing = await timer.read();
  if (!airing) throw new CommandError("INVALID_STATE", "Aucune aération n'est en cours.");
  let restarted = [];
  try {
    restarted = await restartRooms(client, env, airing.rooms, { now, sleep, force: true });
  } catch (err) {
    if (!(err instanceof AtlanticError)) throw err;
    console.error("Aération : rallumage impossible", err.code, err.message);
  }
  const remaining = await timer.finish(restarted);
  return { status: remaining ? "pending" : "confirmed", elapsedMs: now() - started, airing: publicAiring(remaining) };
}
