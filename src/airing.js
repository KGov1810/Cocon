import { readKnownState, runCommand } from "./commands.js";
import { CommandError } from "./errors.js";

const DURATIONS_MIN = [5, 10, 15, 20];
const MINUTE_MS = 60_000;
const MAX_RETRY_DELAY_MS = 5 * MINUTE_MS;
const GIVE_UP_AFTER_MS = 120 * MINUTE_MS;
const NOTICE_BEFORE_MS = 2 * MINUTE_MS;
const FAILURES_BEFORE_ALERT = 2;
const STORAGE_KEY = "airing";

const ENDING_SOON = {
  title: "Fin de l'aération dans 2 min",
  body: "Fermez les fenêtres : la pompe à chaleur va redémarrer.",
  ttl: 120,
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

export class AiringTimer {
  constructor(storage, { restart, notify, now = Date.now }) {
    this.storage = storage;
    this.restart = restart;
    this.notify = notify;
    this.now = now;
  }

  async read() {
    return (await this.storage.get(STORAGE_KEY)) ?? null;
  }

  async begin({ endsAt, rooms }) {
    if (await this.read()) return false;
    await this.storage.put(STORAGE_KEY, { endsAt, rooms, attempts: 0, announced: false });
    await this.storage.setAlarm(endsAt - NOTICE_BEFORE_MS);
    return true;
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
    if (!airing.announced && this.now() < airing.endsAt) return this.announce(airing);
    let restarted = [];
    try {
      restarted = await this.restart(airing.rooms);
    } catch (err) {
      console.error("Aération : rallumage impossible", err?.code, err?.message);
    }
    console.log("Aération terminée", `${restarted.length}/${airing.rooms.length} pièces`, `essai ${airing.attempts + 1}`);
    await this.finish(restarted);
  }

  async announce(airing) {
    await this.storage.put(STORAGE_KEY, { ...airing, announced: true });
    await this.storage.setAlarm(airing.endsAt);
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
  return {
    endsAt: airing.endsAt,
    late: airing.attempts > 0,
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
  const airing = planAiring(state, minutes, now());
  if (!(await timer.begin(airing))) throw new CommandError("INVALID_STATE", "Une aération est déjà en cours.");

  const outcomes = await Promise.allSettled(
    airing.rooms.map(({ id }) => runCommand(client, env, { roomId: id, setting: "mode", value: "off" }, { now, sleep })),
  );
  const refused = airing.rooms.filter((_, i) => outcomes[i].reason instanceof CommandError);
  if (refused.length) {
    const kept = await timer.release(refused.map((room) => room.id));
    const names = refused.map((room) => room.name).join(" et ");
    throw new CommandError("COMMAND_FAILED", `Arrêt refusé : ${names}.${kept ? " L'autre pièce est en pause et se rallumera comme prévu." : ""}`);
  }
  return {
    status: outcomes.every(({ value }) => value?.status === "confirmed") ? "confirmed" : "pending",
    elapsedMs: now() - started,
    airing: publicAiring({ ...airing, attempts: 0 }),
  };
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
  const restarted = await Promise.all(
    planned.map(async (plan) => {
      const send = async (setting, value) =>
        (await runCommand(client, env, { roomId: plan.id, setting, value }, { now, sleep })).status === "confirmed";
      try {
        return await restartRoom(plan, rooms.find((room) => room.id === plan.id), { now, force, send });
      } catch (err) {
        console.error("Aération : rallumage refusé", plan.id, err?.code, err?.message);
        return false;
      }
    }),
  );
  return planned.filter((_, i) => restarted[i]).map((plan) => plan.id);
}

export async function stopAiring(client, env, timer, { now, sleep }) {
  const started = now();
  const airing = await timer.read();
  if (!airing) throw new CommandError("INVALID_STATE", "Aucune aération n'est en cours.");
  const remaining = await timer.finish(await restartRooms(client, env, airing.rooms, { now, sleep, force: true }));
  return { status: remaining ? "pending" : "confirmed", elapsedMs: now() - started, airing: publicAiring(remaining) };
}
