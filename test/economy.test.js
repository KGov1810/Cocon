import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import { createAtlanticClient, resetTokenCache } from "../src/atlantic.js";
import { readKnownState, resetSetupCache } from "../src/commands.js";
import { EconomyTimer, sendEconomy } from "../src/economy.js";
import { handleApi } from "../src/worker.js";
import { airingBinding, idleTimer, memoryStorage } from "./fixtures/airing.js";
import { makeSetup } from "./fixtures/setup.js";

console.log = () => {};
console.error = () => {};

const ORIGIN = "https://cocon.test";
const KEY = "cle-de-test-suffisamment-longue";
const CHAMBRE = 1001;
const SALON = 1003;
const MODE = 7;
const PROGRAM = 184;
const ECONOMY = 100507;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MONDAY_20H = Date.UTC(2026, 9, 5, 18, 0);
const DAY = JSON.stringify([[540, 20, 0], [1290, 18, 0]]);
const WEEK = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [100320 + i, DAY]));
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const NIGHT = [
  { minutes: 540, setpoint: 20, off: false, eco: false },
  { minutes: 1290, setpoint: 18, off: false, eco: true },
];

function house({ start = MONDAY_20H, chambre = {}, salon = {}, hub = {} } = {}) {
  const followed = { ...WEEK, [PROGRAM]: "1", [ECONOMY]: "0" };
  const setup = makeSetup({ chambre: { ...followed, ...chambre }, salon: { ...followed, [MODE]: "4", ...salon }, hub });
  const cap = (deviceId, id) => setup.devices.find((d) => d.deviceId === deviceId).capabilities.find((c) => c.capabilityId === id);
  const cloud = { down: false, refuse: false, reads: 0, writes: [], onRead: null };
  const reply = (status, body) => new Response(JSON.stringify(body), { status });
  let clock = start;
  const now = () => clock;
  const sleep = async (ms) => void (clock += ms);
  const fetchImpl = async (url, init = {}) => {
    const { pathname } = new URL(url);
    if (cloud.down) return reply(503, {});
    if (pathname === "/users/token") return reply(200, { access_token: "jeton", expires_in: 3600 });
    if (pathname.endsWith("/setupviewv2")) {
      cloud.reads += 1;
      const seen = structuredClone(setup);
      await cloud.onRead?.();
      return reply(200, [seen]);
    }
    if (pathname.endsWith("/writecapability")) {
      const { deviceId, capabilityId, value } = JSON.parse(init.body);
      cloud.writes.push([deviceId, capabilityId, value]);
      if (cloud.refuse) return reply(400, {});
      cap(deviceId, capabilityId).value = value;
      return reply(201, 500 + cloud.writes.length);
    }
    return reply(200, { state: 3 });
  };
  const env = {
    COZYTOUCH_EMAIL: "test@exemple.fr",
    COZYTOUCH_PASSWORD: "secret",
    COZYTOUCH_CLIENT_ID: "Y2xpZW50OnNlY3JldA==",
    ACCESS_KEYS: `Kevin:${KEY}`,
    ATLANTIC_API: "https://atlantic.test",
  };
  const deps = { fetchImpl, now, sleep };
  const client = () => createAtlanticClient(env, deps);
  const storage = memoryStorage();
  const economy = new EconomyTimer(storage, {
    now,
    readHome: () => readKnownState(client(), env, now),
    send: (roomId, on) => sendEconomy(client(), env, roomId, on, { now, sleep }),
  });
  env.AIRING = airingBinding(idleTimer(), { economy });
  const call = async (method, path, body) => {
    const res = await handleApi(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: { Origin: ORIGIN, Cookie: `cocon_key=${KEY}` },
        body: body && JSON.stringify(body),
      }),
      env,
      deps,
    );
    return { status: res.status, body: await res.json() };
  };
  return {
    setup,
    cloud,
    storage,
    economy,
    now,
    call,
    set: (id, capability, value) => void (cap(id, capability).value = value),
    isEconomyOn: (id = SALON) => cap(id, ECONOMY).value === "1",
    economyWrites: () => cloud.writes.filter(([, capability]) => capability === ECONOMY).length,
    save: (slots, { days = EVERY_DAY, room = SALON, kind = "heat" } = {}) =>
      call("POST", `/api/rooms/${room}`, { setting: "schedule", value: { kind, days, slots } }),
    async runUntil(time) {
      while (storage.alarmAt !== null && storage.alarmAt <= time) {
        clock = Math.max(clock, storage.alarmAt);
        storage.alarmAt = null;
        await economy.alarm();
      }
      clock = Math.max(clock, time);
    },
  };
}

beforeEach(() => {
  resetTokenCache();
  resetSetupCache();
});

describe("éco : réglage dans le programme", () => {
  it("garde les heures Éco et les rend avec le programme", async () => {
    const home = house();
    const saved = await home.save(NIGHT);
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.program.heat[3], NIGHT);

    const { body } = await home.call("GET", "/api/state");
    const salon = body.rooms.find((room) => room.id === SALON);
    assert.equal(salon.program.ecoAvailable, true);
    assert.deepEqual(salon.program.heat[6], NIGHT);
    const chambre = body.rooms.find((room) => room.id === CHAMBRE);
    assert.deepEqual(chambre.program.heat[6].map((slot) => slot.eco), [false, false]);
  });

  it("suivre ou non le programme garde les heures Éco affichées", async () => {
    const home = house();
    await home.save(NIGHT);
    const { body } = await home.call("POST", `/api/rooms/${SALON}`, { setting: "program", value: false });
    assert.deepEqual(body.program.heat[0], NIGHT);
  });

  it("ne change que les jours choisis", async () => {
    const home = house();
    await home.save(NIGHT);
    await home.save(NIGHT.map((slot) => ({ ...slot, eco: false })), { days: [5, 6] });
    const { body } = await home.call("GET", "/api/state");
    const { heat } = body.rooms.find((room) => room.id === SALON).program;
    assert.deepEqual(heat.map((day) => day.some((slot) => slot.eco)), [true, true, true, true, true, false, false]);
  });

  it("refuse une valeur Éco invalide sans rien écrire", async () => {
    const home = house();
    const { status } = await home.save([{ ...NIGHT[1], eco: "oui" }]);
    assert.equal(status, 422);
    assert.equal(home.cloud.writes.length, 0);
  });

  it("un programme envoyé sans Éco ne touche pas aux heures gardées", async () => {
    const home = house();
    await home.save(NIGHT);
    await home.save(NIGHT.map(({ eco, ...slot }) => slot));
    const { body } = await home.call("GET", "/api/state");
    assert.equal(body.rooms.find((room) => room.id === SALON).program.heat[0][1].eco, true);
  });

  it("Atlantic refuse le programme : les heures Éco ne sont pas gardées", async () => {
    const home = house();
    home.cloud.refuse = true;
    assert.equal((await home.save(NIGHT)).status, 502);
    assert.equal(home.storage.alarmAt, null);
  });

  it("dit quand Éco n'a pas pu être gardé", async () => {
    const home = house();
    home.economy.save = async () => {
      throw new Error("indisponible");
    };
    const { status, body } = await home.save(NIGHT);
    assert.equal(status, 502);
    assert.match(body.error.message, /programme est enregistré.*Éco/);
  });

  it("minuteur Éco indisponible : l'état s'affiche quand même, sans Éco", async () => {
    const home = house();
    home.economy.read = async () => {
      throw new Error("indisponible");
    };
    const { status, body } = await home.call("GET", "/api/state");
    assert.equal(status, 200);
    assert.equal(body.rooms[0].program.ecoAvailable, false);
  });

  it("une unité sans économie d'énergie ne propose pas Éco", async () => {
    const home = house();
    for (const device of home.setup.devices) device.capabilities = device.capabilities.filter((c) => c.capabilityId !== ECONOMY);
    const { body } = await home.call("GET", "/api/state");
    assert.equal(body.rooms[0].program.ecoAvailable, false);
    assert.equal((await home.save(NIGHT)).status, 422);
  });
});

describe("éco : à l'heure dite", () => {
  it("active l'économie à 21:30 et la coupe à 09:00, téléphone fermé", async () => {
    const home = house();
    await home.save(NIGHT);
    await home.runUntil(MONDAY_20H + 89 * MINUTE);
    assert.equal(home.isEconomyOn(), false);
    await home.runUntil(MONDAY_20H + 91 * MINUTE);
    assert.equal(home.isEconomyOn(), true);
    await home.runUntil(MONDAY_20H + 12.9 * HOUR);
    assert.equal(home.isEconomyOn(), true);
    await home.runUntil(MONDAY_20H + 13.1 * HOUR);
    assert.equal(home.isEconomyOn(), false);
    assert.equal(home.economyWrites(), 2);
    assert.equal(home.isEconomyOn(CHAMBRE), false);
  });

  it("enregistré pendant une heure Éco : appliqué dans la minute", async () => {
    const home = house({ start: MONDAY_20H + 3 * HOUR });
    await home.save(NIGHT);
    await home.runUntil(home.now() + MINUTE);
    assert.equal(home.isEconomyOn(), true);
  });

  it("heures Éco modifiées pendant le même créneau : appliquées dans la minute", async () => {
    const home = house({ start: MONDAY_20H + 3 * HOUR });
    await home.save(NIGHT);
    await home.runUntil(home.now() + MINUTE);
    assert.equal(home.isEconomyOn(), true);
    await home.save(NIGHT.map((slot) => ({ ...slot, eco: !slot.eco })));
    await home.runUntil(home.now() + MINUTE);
    assert.equal(home.isEconomyOn(), false);
  });

  it("unité hors ligne : rattrape dans le quart d'heure de son retour", async () => {
    const home = house();
    const salon = home.setup.devices.find((device) => device.deviceId === SALON);
    await home.save(NIGHT);
    salon.isAvailable = false;
    await home.runUntil(MONDAY_20H + 5 * HOUR);
    assert.equal(home.economyWrites(), 0);
    salon.isAvailable = true;
    await home.runUntil(MONDAY_20H + 5 * HOUR + 15 * MINUTE);
    assert.equal(home.isEconomyOn(), true);
  });

  it("la nuit du dimanche au lundi suit le créneau du dimanche", async () => {
    const home = house({ start: MONDAY_20H - 15 * HOUR });
    await home.save(NIGHT);
    await home.runUntil(home.now() + MINUTE);
    assert.equal(home.isEconomyOn(), true);
  });

  it("un changement à la main tient jusqu'au changement suivant", async () => {
    const home = house();
    await home.save(NIGHT);
    await home.runUntil(MONDAY_20H + 2 * HOUR);
    home.set(SALON, ECONOMY, "0");
    await home.runUntil(MONDAY_20H + 12 * HOUR);
    assert.equal(home.isEconomyOn(), false);
    await home.runUntil(MONDAY_20H + 26 * HOUR);
    assert.equal(home.isEconomyOn(), true);
  });

  it("un changement à la main tient aussi quand on modifie un autre jour du programme", async () => {
    const home = house({ start: MONDAY_20H + 14 * HOUR });
    await home.save(NIGHT);
    await home.runUntil(home.now() + 20 * MINUTE);
    home.set(SALON, ECONOMY, "1");
    await home.save(NIGHT.map((slot) => ({ ...slot, setpoint: 21 })), { days: [6] });
    await home.runUntil(home.now() + 20 * MINUTE);
    assert.equal(home.isEconomyOn(), true);
  });

  for (const [title, off, on] of [
    ["pièce à l'arrêt", [MODE, "0"], [MODE, "4"]],
    ["programme non suivi", [PROGRAM, "0"], [PROGRAM, "1"]],
  ]) {
    it(`${title} : rien n'est envoyé, puis Éco rattrape dans le quart d'heure`, async () => {
      const home = house({ salon: { [off[0]]: off[1] } });
      await home.save(NIGHT);
      await home.runUntil(MONDAY_20H + 3 * HOUR);
      assert.equal(home.economyWrites(), 0);
      home.set(SALON, on[0], on[1]);
      await home.runUntil(MONDAY_20H + 3 * HOUR + 15 * MINUTE);
      assert.equal(home.isEconomyOn(), true);
    });
  }

  it("absence en cours : rien n'est envoyé", async () => {
    const home = house({ hub: { 152: "1", 222: "[900,90000]" } });
    await home.save(NIGHT);
    await home.runUntil(MONDAY_20H + 3 * HOUR);
    assert.equal(home.economyWrites(), 0);
  });

  it("en froid, suit les heures Éco du programme Froid seulement", async () => {
    const home = house({ salon: { [MODE]: "3" } });
    await home.save(NIGHT);
    await home.runUntil(MONDAY_20H + 3 * HOUR);
    assert.equal(home.economyWrites(), 0);
    await home.save(NIGHT.map((slot) => ({ ...slot, setpoint: 24 })), { kind: "cool" });
    await home.runUntil(home.now() + MINUTE);
    assert.equal(home.isEconomyOn(), true);
  });

  it("créneau Arrêt : ne change pas l'économie", async () => {
    const home = house({ salon: { [ECONOMY]: "1" } });
    await home.save([NIGHT[1], { minutes: 1380, setpoint: null, off: true, eco: false }]);
    await home.runUntil(MONDAY_20H + 4 * HOUR);
    assert.equal(home.isEconomyOn(), true);
    assert.equal(home.economyWrites(), 0);
  });

  it("aucune heure Éco : l'économie n'est jamais touchée et le minuteur s'arrête", async () => {
    const home = house({ salon: { [ECONOMY]: "1" } });
    await home.save(NIGHT);
    await home.save(NIGHT.map((slot) => ({ ...slot, eco: false })));
    assert.equal(home.storage.alarmAt, null);
    assert.equal(home.economyWrites(), 0);
  });

  it("heures changées dans l'appli Cozytouch : Éco ne force plus rien", async () => {
    const home = house();
    await home.save(NIGHT);
    await home.runUntil(MONDAY_20H + 10 * MINUTE);
    home.set(SALON, ECONOMY, "1");
    for (let i = 0; i < 7; i += 1) home.set(SALON, 100320 + i, JSON.stringify([[600, 20, 0], [1260, 18, 0]]));
    await home.runUntil(MONDAY_20H + 24 * HOUR);
    assert.equal(home.economyWrites(), 0);
  });
});

describe("éco : quand Atlantic ne suit pas", () => {
  it("en panne à 21:30 : réessaie jusqu'au retour", async () => {
    const home = house();
    await home.save(NIGHT);
    await home.runUntil(MONDAY_20H + 80 * MINUTE);
    home.cloud.down = true;
    await home.runUntil(MONDAY_20H + 3 * HOUR);
    assert.equal(home.isEconomyOn(), false);
    home.cloud.down = false;
    await home.runUntil(MONDAY_20H + 3 * HOUR + 5 * MINUTE);
    assert.equal(home.isEconomyOn(), true);
  });

  it("refus répété : abandonne après 5 essais, et repart au changement suivant", async () => {
    const home = house();
    await home.save(NIGHT);
    home.cloud.refuse = true;
    await home.runUntil(MONDAY_20H + 12 * HOUR);
    assert.equal(home.economyWrites(), 5);
    home.cloud.refuse = false;
    await home.runUntil(MONDAY_20H + 26 * HOUR);
    assert.equal(home.isEconomyOn(), true);
  });

  it("après un abandon, enregistrer à nouveau relance les essais", async () => {
    const home = house({ start: MONDAY_20H + 3 * HOUR });
    home.set(SALON, ECONOMY, "0");
    await home.save(NIGHT);
    home.cloud.refuse = true;
    await home.runUntil(home.now() + 2 * HOUR);
    assert.equal(home.economyWrites(), 5);
    home.cloud.refuse = false;
    await home.save(NIGHT);
    await home.runUntil(home.now() + MINUTE);
    assert.equal(home.isEconomyOn(), true);
  });

  it("un enregistrement pendant une vérification n'est pas perdu", async () => {
    const home = house({ start: MONDAY_20H + 3 * HOUR });
    await home.save(NIGHT.map((slot, i) => ({ ...slot, eco: i === 0 })));
    home.cloud.onRead = async () => {
      home.cloud.onRead = null;
      await home.economy.save(SALON, { kind: "heat", days: EVERY_DAY, slots: NIGHT });
    };
    await home.runUntil(home.now() + 20 * MINUTE);
    assert.equal(home.isEconomyOn(), true);
  });

  it("ne lit Atlantic qu'une fois par quart d'heure", async () => {
    const home = house();
    await home.save(NIGHT);
    home.cloud.reads = 0;
    await home.runUntil(MONDAY_20H + 24 * HOUR);
    assert.ok(home.cloud.reads <= 100, `${home.cloud.reads} lectures`);
  });
});
