import { runCommand } from "./commands.js";

const MINUTE_MS = 60_000;
const CHECK_EVERY_MS = 15 * MINUTE_MS;
const AFTER_SAVE_MS = 45_000;
const RETRY_MS = 3 * MINUTE_MS;
const MAX_TRIES = 5;
const STORAGE_KEY = "economy";

const emptyWeek = () => Array.from({ length: 7 }, () => []);

export function withEco(program, plans, roomId) {
  if (!plans) return { ...program, ecoAvailable: false };
  const mark = (kind) =>
    program[kind]?.map((slots, day) =>
      slots.map((slot) => ({ ...slot, eco: !slot.off && (plans[roomId]?.[kind][day].includes(slot.minutes) ?? false) })),
    ) ?? null;
  return { ...program, heat: mark("heat"), cool: mark("cool") };
}

function wantedEconomy(room, plans) {
  if (!room?.available || !room.program?.current) return null;
  const { kind, day, minutes, startedAt, off } = room.program.current;
  const week = withEco(room.program, plans, room.id)[kind];
  if (off || !week.flat().some((slot) => slot.eco)) return null;
  return { startedAt, on: week[day].some((slot) => slot.minutes === minutes && slot.eco === true) };
}

export async function sendEconomy(client, env, roomId, on, { now, sleep }) {
  const { status } = await runCommand(client, env, { roomId, setting: "economy", value: on }, { now, sleep });
  return status === "confirmed";
}

export class EconomyTimer {
  constructor(storage, { readHome, send, now = Date.now }) {
    this.storage = storage;
    this.readHome = readHome;
    this.send = send;
    this.now = now;
  }

  async read() {
    return (await this.storage.get(STORAGE_KEY)) ?? {};
  }

  async save(roomId, { kind, days, slots }) {
    const plans = await this.read();
    const plan = plans[roomId] ?? { heat: emptyWeek(), cool: emptyWeek() };
    for (const day of days) plan[kind][day] = slots.filter((slot) => slot.eco && !slot.off).map((slot) => slot.minutes);
    if ([plan.heat, plan.cool].flat(2).length) {
      const doneAt = plan.doneOn == null ? 0 : plan.doneAt;
      plans[roomId] = { ...plan, revision: (plan.revision ?? 0) + 1, doneAt, tries: 0 };
    } else {
      delete plans[roomId];
    }
    await this.storage.put(STORAGE_KEY, plans);
    if (Object.keys(plans).length) await this.storage.setAlarm(this.now() + AFTER_SAVE_MS);
    else await this.storage.deleteAlarm();
    return plans;
  }

  async alarm() {
    const plans = await this.read();
    if (!Object.keys(plans).length) return;
    const now = this.now();
    await this.storage.setAlarm(now - (now % CHECK_EVERY_MS) + CHECK_EVERY_MS);
    let complete = false;
    try {
      const { rooms, absence } = await this.readHome();
      const due = absence.status === "on" ? [] : rooms.filter((room) => plans[room.id]);
      complete = (await Promise.all(due.map((room) => this.apply(room, plans)))).every(Boolean);
    } catch (err) {
      console.error("Éco : état illisible", err?.code, err?.message);
    }
    if (!complete) await this.retrySoon();
  }

  async apply(room, plans) {
    const wanted = wantedEconomy(room, plans);
    const { revision, doneAt, doneOn, tries } = plans[room.id];
    if (!wanted || (wanted.startedAt <= doneAt && (doneOn ?? wanted.on) === wanted.on)) return true;
    const done = room.economy === wanted.on || (await this.trySend(room.id, wanted.on));
    const abandoned = !done && tries + 1 >= MAX_TRIES;
    if (abandoned) console.error("Éco : abandonné jusqu'au prochain changement", room.id);
    await this.note(
      room.id,
      revision,
      done || abandoned ? { doneAt: wanted.startedAt, doneOn: done ? wanted.on : null, tries: 0 } : { tries: tries + 1 },
    );
    return done || abandoned;
  }

  async trySend(roomId, on) {
    try {
      const done = await this.send(roomId, on);
      console.log("Éco", roomId, on ? "activé" : "coupé", done ? "confirmé" : "en attente");
      return done;
    } catch (err) {
      console.error("Éco : ordre refusé", roomId, err?.code, err?.message);
      return false;
    }
  }

  async note(roomId, revision, patch) {
    const plans = await this.read();
    if (plans[roomId]?.revision !== revision) return;
    await this.storage.put(STORAGE_KEY, { ...plans, [roomId]: { ...plans[roomId], ...patch } });
  }

  async retrySoon() {
    const at = this.now() + RETRY_MS;
    const planned = await this.storage.getAlarm();
    if (planned === null || planned > at) await this.storage.setAlarm(at);
  }
}
