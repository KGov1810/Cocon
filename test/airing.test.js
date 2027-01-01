import { beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";

import { AiringTimer, restartRooms, stopRooms } from "../src/airing.js";
import { createAtlanticClient, resetTokenCache } from "../src/atlantic.js";
import { resetSetupCache } from "../src/commands.js";
import { Notifier } from "../src/push.js";
import { handleApi } from "../src/worker.js";
import { airingBinding, memoryStorage } from "./fixtures/airing.js";
import { fakePhone } from "./fixtures/phone.js";
import { makeSetup } from "./fixtures/setup.js";

const ORIGIN = "https://cocon.test";
const KEY = "cle-de-test-suffisamment-longue";
const START = Date.UTC(2026, 11, 28, 19, 30);
const MINUTE = 60_000;
const CHAMBRE = 1001;
const SALON = 1003;
const MODE = 7;
const PROGRAM = 184;

function fakeAtlantic(setup) {
  const cloud = { setup, writes: [], refused: new Set(), silent: new Set(), down: false, frozen: false, writeStatus: null };
  const finished = new Map();
  const find = (id, cap) => setup.devices.find((d) => d.deviceId === id).capabilities.find((c) => c.capabilityId === cap);
  const reply = (status, body) => new Response(JSON.stringify(body), { status });

  cloud.value = (id, cap) => find(id, cap).value;
  cloud.set = (id, cap, value) => {
    find(id, cap).value = value;
  };
  cloud.fetchImpl = async (url, init = {}) => {
    const { pathname } = new URL(url);
    if (cloud.down) return reply(503, {});
    if (pathname === "/users/token") return reply(200, { access_token: "jeton", expires_in: 3600 });
    if (pathname === "/magellan/cozytouch/setupviewv2") return reply(200, [structuredClone(setup)]);
    if (pathname === "/magellan/executions/writecapability") {
      const { deviceId, capabilityId, value } = JSON.parse(init.body);
      if (cloud.writeStatus) return reply(cloud.writeStatus, {});
      cloud.writes.push([deviceId, capabilityId, value]);
      if (cloud.refused.has(deviceId)) return reply(400, {});
      const id = 500 + cloud.writes.length;
      finished.set(String(id), !cloud.silent.has(deviceId));
      if (!cloud.silent.has(deviceId) && !cloud.frozen) cloud.set(deviceId, capabilityId, value);
      return reply(201, id);
    }
    const execution = pathname.match(/^\/magellan\/executions\/(\d+)$/);
    if (execution) return reply(200, { state: finished.get(execution[1]) ? 3 : 2 });
    return reply(404, {});
  };
  return cloud;
}

function house(overrides = {}) {
  const cloud = fakeAtlantic(makeSetup({ salon: { [MODE]: "3" }, ...overrides }));
  let clock = START;
  const now = () => clock;
  const sleep = async (ms) => void (clock += ms);
  const storage = memoryStorage();
  const env = {
    COZYTOUCH_EMAIL: "test@exemple.fr",
    COZYTOUCH_PASSWORD: "secret",
    COZYTOUCH_CLIENT_ID: "Y2xpZW50OnNlY3JldA==",
    ACCESS_KEYS: `Kevin:${KEY}`,
    ATLANTIC_API: "https://atlantic.test",
  };
  const deps = { fetchImpl: cloud.fetchImpl, now, sleep };
  const notices = [];
  const timer = new AiringTimer(storage, {
    now,
    notify: async (message) => void notices.push({ title: message.title, at: clock }),
    stop: (rooms, stillWaiting) => stopRooms(createAtlanticClient(env, deps), env, rooms, { now, sleep, stillWaiting }),
    restart: (rooms) => restartRooms(createAtlanticClient(env, deps), env, rooms, { now, sleep }),
  });
  const apple = { status: 201, received: [] };
  const notifier = new Notifier(storage, {
    now,
    names: () => ["Kevin"],
    fetchImpl: async (url, init) => {
      apple.received.push({ url, ...init });
      return new Response(null, { status: apple.status });
    },
  });
  env.AIRING = airingBinding(timer, { notifier });

  const call = async (method, path, body) => {
    const res = await handleApi(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: { Origin: ORIGIN, Cookie: `cocon_key=${KEY}`, "Content-Type": "application/json" },
        body: body && JSON.stringify(body),
      }),
      env,
      deps,
    );
    return { status: res.status, body: await res.json() };
  };

  return {
    cloud,
    timer,
    storage,
    notices,
    apple,
    notifier,
    now,
    call,
    air: (minutes = 10) => call("POST", "/api/airing", { minutes }),
    restartNow: () => call("DELETE", "/api/airing"),
    state: async () => (await call("GET", "/api/state")).body,
    command: (roomId, setting, value) => call("POST", `/api/rooms/${roomId}`, { setting, value }),
    absence: (window) => call("POST", "/api/absence", window),
    async wake() {
      const at = storage.alarmAt;
      assert.notEqual(at, null, "aucun réveil prévu");
      clock = Math.max(clock, at);
      storage.alarmAt = null;
      resetSetupCache();
      await timer.alarm();
    },
    async ring() {
      const airing = await timer.read();
      while (airing && storage.alarmAt < airing.endsAt) await this.wake();
      await this.wake();
    },
  };
}

const modes = ({ cloud }) => [cloud.value(CHAMBRE, MODE), cloud.value(SALON, MODE)];

mock.method(console, "log", () => {});
mock.method(console, "error", () => {});

beforeEach(() => {
  resetTokenCache();
  resetSetupCache();
});

describe("aération : du départ au rallumage", () => {
  it("arrête les deux pièces, puis rallume chacune dans son mode à l'heure dite", async () => {
    const home = house();
    const started = await home.air(10);
    assert.equal(started.status, 200);
    assert.equal(started.body.status, "confirmed");
    assert.deepEqual(modes(home), ["0", "0"]);
    assert.deepEqual(started.body.airing.rooms, [
      { id: CHAMBRE, mode: "heat" },
      { id: SALON, mode: "cool" },
    ]);
    assert.ok(Math.abs(started.body.airing.endsAt - (START + 10 * MINUTE)) < 5000);

    await home.ring();
    assert.deepEqual(modes(home), ["4", "3"]);
    assert.equal((await home.state()).airing, null);
    assert.equal(home.storage.alarmAt, null);
  });

  for (const minutes of [5, 10, 15, 20]) {
    it(`rallume au bout de ${minutes} minutes`, async () => {
      const home = house();
      const { status, body } = await home.air(minutes);
      assert.equal(status, 200);
      assert.ok(Math.abs(body.airing.endsAt - (START + minutes * MINUTE)) < 5000);
      await home.ring();
      assert.ok(home.now() - body.airing.endsAt < 15_000, "pas de retard");
      assert.deepEqual(modes(home), ["4", "3"]);
    });
  }

  it("montre l'aération en cours à tous les téléphones", async () => {
    const home = house();
    assert.equal((await home.state()).airing, null);
    const { body } = await home.air(15);
    const { airing } = await home.state();
    assert.deepEqual(airing, body.airing);
    assert.equal(airing.late, false);
    assert.equal(airing.endsAt, home.storage.alarmAt + 2 * MINUTE);
  });

  it("laisse éteinte une pièce déjà à l'arrêt au départ", async () => {
    const home = house({ salon: {} });
    await home.air();
    await home.ring();
    assert.deepEqual(modes(home), ["4", "0"]);
    assert.ok(!home.cloud.writes.some(([id]) => id === SALON));
  });

  it("ne touche pas au programme quand l'unité l'a gardé", async () => {
    const home = house({ chambre: { [PROGRAM]: "1" } });
    await home.air();
    await home.ring();
    assert.equal(home.cloud.value(CHAMBRE, PROGRAM), "1");
    assert.ok(!home.cloud.writes.some(([, cap]) => cap === PROGRAM));
  });

  it("réactive le programme si l'unité l'a perdu en s'arrêtant", async () => {
    const home = house({ chambre: { [PROGRAM]: "1" } });
    await home.air();
    home.cloud.set(CHAMBRE, PROGRAM, "0");
    await home.ring();
    assert.equal(home.cloud.value(CHAMBRE, MODE), "4");
    assert.equal(home.cloud.value(CHAMBRE, PROGRAM), "1");
    assert.equal(home.cloud.value(SALON, PROGRAM), "0");
  });

  it("laisse à l'arrêt une pièce que son programme arrête pendant l'aération", async () => {
    const offAt2135 = JSON.stringify([[360, 20, 0], [21 * 60 + 35, 16, 1], ...Array(8).fill([0, 0, 0])]);
    const home = house({ chambre: { [PROGRAM]: "1", 100320: offAt2135 } });
    await home.air(10);
    await home.ring();
    assert.deepEqual(modes(home), ["0", "3"]);
    assert.equal((await home.state()).airing, null);
  });
});

describe("aération : choix faits pendant la pause", () => {
  it("garde le mode choisi dans Cocon, même si la pièce est ensuite éteinte", async () => {
    const home = house();
    await home.air();
    await home.command(CHAMBRE, "mode", "heat");
    await home.command(CHAMBRE, "mode", "off");
    assert.deepEqual((await home.state()).airing.rooms, [{ id: SALON, mode: "cool" }]);
    await home.ring();
    assert.deepEqual(modes(home), ["0", "3"]);
  });

  it("s'arrête quand toutes les pièces ont été reprises en main", async () => {
    const home = house();
    await home.air();
    await home.command(CHAMBRE, "mode", "heat");
    await home.command(SALON, "mode", "heat");
    assert.equal((await home.state()).airing, null);
    assert.equal(home.storage.alarmAt, null);
  });

  it("garde un mode choisi avec la télécommande", async () => {
    const home = house();
    await home.air();
    home.cloud.set(CHAMBRE, MODE, "7");
    await home.ring();
    assert.deepEqual(modes(home), ["7", "3"]);
    assert.equal((await home.state()).airing, null);
  });

  it("ne réactive pas un programme arrêté pendant l'aération", async () => {
    const home = house({ chambre: { [PROGRAM]: "1" } });
    await home.air();
    await home.command(CHAMBRE, "program", false);
    await home.ring();
    assert.equal(home.cloud.value(CHAMBRE, MODE), "4");
    assert.equal(home.cloud.value(CHAMBRE, PROGRAM), "0");
  });
});

describe("aération : rallumer maintenant", () => {
  it("rallume aussitôt et annule le réveil", async () => {
    const home = house();
    await home.air();
    const stopped = await home.restartNow();
    assert.equal(stopped.status, 200);
    assert.equal(stopped.body.status, "confirmed");
    assert.deepEqual(modes(home), ["4", "3"]);
    assert.equal(stopped.body.airing, null);
    assert.equal(home.storage.alarmAt, null);
  });

  it("rallume même si Atlantic montre encore les pièces allumées", async () => {
    const home = house();
    home.cloud.frozen = true;
    await home.air();
    resetSetupCache();
    home.cloud.writes.length = 0;
    await home.restartNow();
    assert.deepEqual(home.cloud.writes, [
      [CHAMBRE, MODE, "4"],
      [SALON, MODE, "3"],
    ]);
  });

  it("retient la demande si Atlantic est en panne, et réessaie une minute plus tard", async () => {
    const home = house();
    await home.air(20);
    home.cloud.down = true;
    const res = await home.restartNow();
    assert.equal(res.status, 202);
    assert.equal(res.body.airing.late, true);
    assert.ok(home.storage.alarmAt - home.now() <= MINUTE);
    home.cloud.down = false;
    await home.wake();
    assert.deepEqual(modes(home), ["4", "3"]);
    assert.equal((await home.state()).airing, null);
  });

  it("réessaie seul la pièce qui n'a pas confirmé", async () => {
    const home = house();
    await home.air();
    home.cloud.silent.add(CHAMBRE);
    const res = await home.restartNow();
    assert.equal(res.status, 202);
    assert.equal(res.body.airing.late, true);
    assert.deepEqual(res.body.airing.rooms, [{ id: CHAMBRE, mode: "heat" }]);
    assert.ok(home.storage.alarmAt - home.now() <= MINUTE);
    home.cloud.silent.clear();
    await home.ring();
    assert.deepEqual(modes(home), ["4", "3"]);
  });

  it("le dit quand aucune aération n'est en cours", async () => {
    const res = await house().restartNow();
    assert.equal(res.status, 422);
    assert.equal(res.body.error.code, "INVALID_STATE");
  });
});

describe("aération : rallumage difficile", () => {
  it("réessaie jusqu'à ce qu'Atlantic réponde, et le signale", async () => {
    const home = house();
    await home.air();
    home.cloud.down = true;
    await home.ring();
    await home.ring();
    home.cloud.down = false;
    assert.equal((await home.state()).airing.late, true);
    assert.deepEqual(modes(home), ["0", "0"]);
    await home.ring();
    assert.deepEqual(modes(home), ["4", "3"]);
    assert.equal((await home.state()).airing, null);
  });

  it("attend le retour d'une unité hors ligne", async () => {
    const home = house();
    await home.air();
    const chambre = home.cloud.setup.devices.find((d) => d.deviceId === CHAMBRE);
    chambre.isAvailable = false;
    await home.ring();
    assert.deepEqual(modes(home), ["0", "3"]);
    chambre.isAvailable = true;
    await home.ring();
    assert.deepEqual(modes(home), ["4", "3"]);
  });

  it("abandonne après 2 heures, sans dépasser un essai toutes les 5 minutes", async () => {
    const home = house();
    await home.air();
    home.cloud.down = true;
    const attempts = [];
    while (home.storage.alarmAt !== null && attempts.length < 200) {
      attempts.push(home.storage.alarmAt);
      await home.ring();
    }
    assert.ok(attempts.at(-1) - attempts[0] >= 115 * MINUTE);
    assert.ok(attempts.at(-1) - attempts[0] <= 125 * MINUTE);
    assert.ok(attempts.length <= 30, `${attempts.length} essais`);
    home.cloud.down = false;
    assert.equal((await home.state()).airing, null);
    assert.deepEqual(modes(home), ["0", "0"]);
  });

  it("ne rallume rien pendant une absence", async () => {
    const home = house();
    await home.air();
    home.cloud.set(1000, 152, "1");
    await home.ring();
    assert.deepEqual(modes(home), ["0", "0"]);
    assert.equal(home.storage.alarmAt, null);
  });
});

describe("aération : prévenir les téléphones", () => {
  const titles = (home) => home.notices.map((notice) => notice.title);

  for (const minutes of [5, 10, 15, 20]) {
    it(`prévient 2 min avant la fin d'une aération de ${minutes} min, sans rien rallumer`, async () => {
      const home = house();
      const { endsAt } = (await home.air(minutes)).body.airing;
      await home.wake();
      assert.deepEqual(home.notices, [{ title: "Fin de l'aération dans 2 min", at: endsAt - 2 * MINUTE }]);
      assert.deepEqual(modes(home), ["0", "0"]);
      assert.equal(home.storage.alarmAt, endsAt);
      await home.wake();
      assert.deepEqual(modes(home), ["4", "3"]);
      assert.equal(home.notices.length, 1);
    });
  }

  it("rallume à l'heure même si l'envoi de la notification échoue", async () => {
    const home = house();
    const { endsAt } = (await home.air()).body.airing;
    home.timer.notify = async () => {
      assert.equal(home.storage.alarmAt, endsAt, "le rallumage est prévu avant d'écrire à Apple");
      throw new Error("Apple injoignable");
    };
    await home.wake();
    await home.wake();
    assert.deepEqual(modes(home), ["4", "3"]);
  });

  it("rallume sans annonce si le premier réveil arrive après la fin", async () => {
    const home = house();
    const { endsAt } = (await home.air()).body.airing;
    home.storage.alarmAt = endsAt + 1000;
    await home.wake();
    assert.deepEqual(modes(home), ["4", "3"]);
    assert.deepEqual(home.notices, []);
  });

  it("rallume sans deuxième annonce si le réveil de fin arrive un peu trop tôt", async () => {
    const home = house();
    const { endsAt } = (await home.air()).body.airing;
    await home.wake();
    home.storage.alarmAt = endsAt - 50;
    await home.wake();
    assert.deepEqual(modes(home), ["4", "3"]);
    assert.equal(home.notices.length, 1);
  });

  it("ne prévient pas quand on a rallumé avant", async () => {
    const home = house();
    await home.air();
    await home.restartNow();
    assert.equal(home.storage.alarmAt, null);
    assert.deepEqual(home.notices, []);
  });

  it("n'annonce pas un redémarrage que le programme empêche", async () => {
    const offAt2135 = JSON.stringify([[360, 20, 0], [21 * 60 + 35, 16, 1], ...Array(8).fill([0, 0, 0])]);
    const home = house({ chambre: { [PROGRAM]: "1", 100320: offAt2135 }, salon: {} });
    await home.air(10);
    await home.ring();
    assert.deepEqual(modes(home), ["0", "0"]);
    assert.deepEqual(home.notices, []);
  });

  it("reste discret si le deuxième essai suffit", async () => {
    const home = house();
    await home.air();
    home.cloud.down = true;
    await home.ring();
    home.cloud.down = false;
    await home.wake();
    assert.deepEqual(modes(home), ["4", "3"]);
    assert.deepEqual(titles(home), ["Fin de l'aération dans 2 min"]);
  });

  it("alerte une fois après deux essais ratés, puis une fois à l'abandon", async () => {
    const home = house();
    const { endsAt } = (await home.air()).body.airing;
    home.cloud.down = true;
    while (home.storage.alarmAt !== null) await home.wake();
    assert.deepEqual(titles(home), ["Fin de l'aération dans 2 min", "Rallumage en retard", "Rallumage impossible"]);
    const [, late, abandoned] = home.notices;
    assert.ok(late.at - endsAt < 3 * MINUTE);
    assert.ok(abandoned.at - endsAt >= 120 * MINUTE);
  });
});

describe("notifications : réglage de chaque téléphone", () => {
  const subscribe = (home, body) => home.call("POST", "/api/notifications", body);

  it("donne la clé publique du relais, jamais la clé privée", async () => {
    const home = house();
    const { status, body } = await home.call("GET", "/api/notifications");
    assert.equal(status, 200);
    assert.deepEqual(body, { publicKey: await home.notifier.publicKey() });
  });

  it("inscrit le téléphone au nom de la personne connectée, puis l'efface", async () => {
    const home = house();
    const { subscription, endpoint } = await fakePhone();
    assert.equal((await subscribe(home, { ...subscription, name: "Pirate", origin: "https://pirate.example" })).status, 200);
    const [device] = await home.notifier.devices();
    assert.deepEqual([device.name, device.origin, device.endpoint], ["Kevin", ORIGIN, endpoint]);
    assert.equal(home.apple.received.length, 1);

    assert.equal((await home.call("DELETE", "/api/notifications", { endpoint })).status, 200);
    assert.deepEqual(await home.notifier.devices(), []);
  });

  it("le dit quand Apple refuse la notification d'essai", async () => {
    const home = house();
    home.apple.status = 403;
    const res = await subscribe(home, (await fakePhone()).subscription);
    assert.equal(res.status, 502);
    assert.match(res.body.error.message, /403/);
    assert.deepEqual(await home.notifier.devices(), []);
  });

  it("n'écrit jamais ailleurs que chez Apple", async () => {
    const home = house();
    const { subscription } = await fakePhone();
    const res = await subscribe(home, { ...subscription, endpoint: "https://pirate.example/x" });
    assert.equal(res.status, 422);
    assert.equal(home.apple.received.length, 0);
  });

  it("refuse une demande illisible", async () => {
    const home = house();
    assert.equal((await subscribe(home, undefined)).status, 422);
    assert.equal((await home.call("DELETE", "/api/notifications", {})).status, 422);
  });

  it("exige une session", async () => {
    const env = { ACCESS_KEYS: `Kevin:${KEY}` };
    for (const method of ["GET", "POST", "DELETE"]) {
      const request = new Request(`${ORIGIN}/api/notifications`, { method, headers: { Origin: ORIGIN } });
      assert.equal((await handleApi(request, env)).status, 401);
    }
  });
});

describe("aération : ordre d'arrêt qui n'aboutit pas", () => {
  const failures = {
    "Atlantic saturé (429)": [(cloud) => (cloud.writeStatus = 429), (cloud) => (cloud.writeStatus = null)],
    "ordre accepté mais jamais exécuté": [(cloud) => cloud.silent.add(CHAMBRE).add(SALON), (cloud) => cloud.silent.clear()],
  };

  for (const [name, [breakIt, repair]] of Object.entries(failures)) {
    it(`${name} : ne dit pas que les pièces sont en pause, réessaie et y arrive`, async () => {
      const home = house();
      breakIt(home.cloud);
      const started = await home.air(10);
      assert.equal(started.status, 202);
      assert.deepEqual(started.body.airing.waiting, [CHAMBRE, SALON]);
      assert.deepEqual((await home.state()).airing.waiting, [CHAMBRE, SALON]);
      assert.deepEqual(modes(home), ["4", "3"]);

      repair(home.cloud);
      const asked = home.now();
      await home.wake();
      assert.ok(home.now() - asked <= 45_000, "nouvel essai rapide");
      assert.deepEqual(modes(home), ["0", "0"]);
      const { airing } = await home.state();
      assert.deepEqual(airing.waiting, []);
      assert.equal(home.storage.alarmAt, airing.endsAt - 2 * MINUTE);
      await home.ring();
      assert.deepEqual(modes(home), ["4", "3"]);
      assert.deepEqual(home.notices.map((n) => n.title), ["Fin de l'aération dans 2 min"]);
    });
  }

  it("renonce après trois essais, alerte une fois, et ne touche à rien à la fin", async () => {
    const home = house();
    home.cloud.silent.add(CHAMBRE).add(SALON);
    const { endsAt } = (await home.air(5)).body.airing;
    for (let i = 0; i < 3; i += 1) {
      assert.equal((await home.state()).airing.stuck, false);
      await home.wake();
    }
    const { airing } = await home.state();
    assert.equal(airing.stuck, true);
    assert.deepEqual(airing.waiting, [CHAMBRE, SALON]);
    assert.deepEqual(home.notices.map((n) => n.title), ["Arrêt impossible"]);
    assert.ok(endsAt - home.now() > 2 * MINUTE, "fini avant l'annonce");
    home.cloud.writes.length = 0;
    await home.ring();
    assert.deepEqual(home.cloud.writes, []);
    assert.equal((await home.state()).airing, null);
  });

  it("une seule pièce récalcitrante : l'autre est en pause et se rallume", async () => {
    const home = house();
    home.cloud.silent.add(SALON);
    const res = await home.air(10);
    assert.deepEqual(res.body.airing.waiting, [SALON]);
    await home.ring();
    assert.deepEqual(modes(home), ["4", "3"]);
    assert.equal((await home.state()).airing, null);
  });

  it("laisse relancer une aération dont les pièces tournent encore", async () => {
    const home = house();
    home.cloud.writeStatus = 429;
    await home.air(10);
    home.cloud.writeStatus = null;
    const again = await home.air(10);
    assert.equal(again.status, 200);
    assert.deepEqual(again.body.airing.waiting, []);
    assert.deepEqual(modes(home), ["0", "0"]);
  });

  it("laisse annuler une aération dont les pièces tournent encore", async () => {
    const home = house();
    home.cloud.writeStatus = 429;
    await home.air(10);
    assert.equal((await home.restartNow()).status, 202);
    await home.wake();
    assert.equal((await home.state()).airing, null);
    assert.deepEqual(modes(home), ["4", "3"]);
  });

  it("reprendre en main la pièce en attente n'avance pas l'annonce", async () => {
    const home = house();
    home.cloud.silent.add(SALON);
    const { endsAt } = (await home.air(10)).body.airing;
    home.cloud.silent.clear();
    await home.command(SALON, "mode", "cool");
    while (!home.notices.length) await home.wake();
    assert.equal(home.notices[0].at, endsAt - 2 * MINUTE);
  });

  it("ne renvoie pas l'ordre quand l'arrêt est simplement arrivé en retard", async () => {
    const home = house({ salon: {} });
    home.cloud.silent.add(CHAMBRE);
    await home.air(10);
    home.cloud.set(CHAMBRE, MODE, "0");
    home.cloud.writes.length = 0;
    await home.wake();
    assert.deepEqual(home.cloud.writes, []);
    assert.deepEqual((await home.state()).airing.waiting, []);
  });

  it("s'efface si toutes les pièces sont reprises en main pendant le nouvel essai", async () => {
    const home = house({ salon: {} });
    home.cloud.silent.add(CHAMBRE);
    await home.air(10);
    home.cloud.silent.clear();
    const { stop } = home.timer;
    home.timer.stop = async (rooms, stillWaiting) => {
      await home.command(CHAMBRE, "mode", "heat");
      return stop(rooms, stillWaiting);
    };
    await home.wake();
    assert.equal((await home.state()).airing, null);
    assert.equal(home.storage.alarmAt, null);
    assert.deepEqual(modes(home), ["4", "0"]);
  });

  it("n'éteint pas une pièce rallumée pendant le nouvel essai d'arrêt", async () => {
    const home = house();
    home.cloud.silent.add(CHAMBRE).add(SALON);
    await home.air(10);
    home.cloud.silent.clear();
    const { stop } = home.timer;
    home.timer.stop = async (rooms, stillWaiting) => {
      await home.command(CHAMBRE, "mode", "heat");
      return stop(rooms, stillWaiting);
    };
    await home.wake();
    assert.deepEqual(modes(home), ["4", "0"]);
  });

  it("serveurs d'Atlantic en erreur (500) : rien n'est noté, et le message le dit", async () => {
    const home = house();
    home.cloud.writeStatus = 500;
    const res = await home.air();
    assert.equal(res.status, 502);
    assert.match(res.body.error.message, /serveurs d'Atlantic.*HTTP 500.*télécommande/);
    assert.equal((await home.state()).airing, null);
    assert.equal(home.storage.alarmAt, null);
    const command = await home.command(CHAMBRE, "mode", "off");
    assert.match(command.body.error.message, /serveurs d'Atlantic.*HTTP 500.*télécommande/);
  });

  it("termine normalement une aération lancée avant la mise à jour", async () => {
    const home = house();
    const { endsAt } = (await home.air(10)).body.airing;
    const airing = await home.timer.read();
    const rooms = airing.rooms.map(({ stopped, ...room }) => room);
    await home.storage.put("airing", { endsAt, rooms, attempts: 0, announced: false });
    home.cloud.writes.length = 0;
    assert.deepEqual((await home.state()).airing.waiting, []);
    await home.ring();
    assert.deepEqual(modes(home), ["4", "3"]);
    assert.ok(!home.cloud.writes.some(([, , value]) => value === "0"));
  });
});

describe("aération : départ refusé ou incertain", () => {
  for (const minutes of [undefined, 0, 4, 25, "10", 10.5]) {
    it(`refuse la durée ${JSON.stringify(minutes)}`, async () => {
      const home = house();
      const res = await home.air(minutes === undefined ? null : minutes);
      assert.equal(res.status, 422);
      assert.equal(res.body.error.code, "INVALID_VALUE");
      assert.equal(home.cloud.writes.length, 0);
      assert.equal(home.storage.alarmAt, null);
    });
  }

  it("refuse quand tout est déjà à l'arrêt", async () => {
    const home = house({ chambre: { [MODE]: "0" }, salon: {} });
    const res = await home.air();
    assert.equal(res.status, 422);
    assert.equal(home.storage.alarmAt, null);
  });

  it("accepte une nouvelle demande : la dernière durée compte, la pièce déjà en pause garde son mode", async () => {
    const home = house();
    await home.air(5);
    home.cloud.set(CHAMBRE, MODE, "4");
    resetSetupCache();
    const res = await home.air(20);
    assert.equal(res.status, 200);
    assert.ok(res.body.airing.endsAt - home.now() > 19 * MINUTE);
    assert.deepEqual(res.body.airing.rooms, [
      { id: SALON, mode: "cool" },
      { id: CHAMBRE, mode: "heat" },
    ]);
    assert.deepEqual(modes(home), ["0", "0"]);
    await home.ring();
    assert.deepEqual(modes(home), ["4", "3"]);
  });

  it("refuse pendant une absence, ou juste avant", async () => {
    const soon = START / 1000 + 300;
    for (const hub of [{ 152: "1", 222: `[${soon - 3600},${soon}]` }, { 152: "2", 222: `[${soon},${soon + 86400}]` }]) {
      resetSetupCache();
      const home = house({ hub });
      const res = await home.air();
      assert.equal(res.status, 422);
      assert.match(res.body.error.message, /absence/);
      assert.equal(home.cloud.writes.length, 0);
    }
  });

  it("accepte quand l'absence prévue est plus tard", async () => {
    const later = START / 1000 + 86400;
    const home = house({ hub: { 152: "2", 222: `[${later},${later + 86400}]` } });
    assert.equal((await home.air()).status, 200);
  });

  it("refuse de programmer une absence pendant l'aération", async () => {
    const home = house();
    await home.air();
    const res = await home.absence({ start: home.now() / 1000, end: home.now() / 1000 + 3600 });
    assert.equal(res.status, 422);
    assert.match(res.body.error.message, /aération/i);
  });

  it("annule tout si aucune unité n'accepte l'arrêt", async () => {
    const home = house();
    home.cloud.refused.add(CHAMBRE).add(SALON);
    const res = await home.air();
    assert.equal(res.status, 502);
    assert.equal((await home.state()).airing, null);
    assert.equal(home.storage.alarmAt, null);
  });

  it("nomme la pièce qui refuse l'arrêt et garde l'autre en pause", async () => {
    const home = house();
    home.cloud.refused.add(SALON);
    const res = await home.air();
    assert.equal(res.status, 502);
    assert.match(res.body.error.message, /Salon/);
    assert.deepEqual((await home.state()).airing.rooms, [{ id: CHAMBRE, mode: "heat" }]);
    await home.ring();
    assert.deepEqual(modes(home), ["4", "3"]);
  });

  it("garde le rallumage prévu quand l'arrêt n'est pas confirmé", async () => {
    const home = house();
    home.cloud.silent.add(CHAMBRE);
    const res = await home.air();
    assert.equal(res.status, 202);
    home.cloud.set(CHAMBRE, MODE, "0");
    home.cloud.silent.clear();
    await home.ring();
    assert.deepEqual(modes(home), ["4", "3"]);
  });

  it("pièce rallumée à la main mais ordre perdu : le rallumage prévu est conservé", async () => {
    const home = house();
    await home.air();
    home.cloud.silent.add(CHAMBRE);
    assert.equal((await home.command(CHAMBRE, "mode", "heat")).status, 202);
    assert.equal(home.cloud.value(CHAMBRE, MODE), "0");
    home.cloud.silent.clear();
    await home.ring();
    assert.deepEqual(modes(home), ["4", "3"]);
  });

  it("arrêt demandé à la main, pas encore confirmé : la pièce ne se rallume pas", async () => {
    const home = house();
    await home.air();
    home.cloud.silent.add(CHAMBRE);
    assert.equal((await home.command(CHAMBRE, "mode", "off")).status, 202);
    home.cloud.silent.clear();
    await home.ring();
    assert.deepEqual(modes(home), ["0", "3"]);
  });

  const startWith = (home, fetchImpl) =>
    handleApi(
      new Request(`${ORIGIN}/api/airing`, { method: "POST", headers: { Origin: ORIGIN, Cookie: `cocon_key=${KEY}` }, body: JSON.stringify({ minutes: 10 }) }),
      { AIRING: airingBinding(home.timer), ACCESS_KEYS: `Kevin:${KEY}`, COZYTOUCH_EMAIL: "a", COZYTOUCH_PASSWORD: "b", COZYTOUCH_CLIENT_ID: "c", ATLANTIC_API: "https://atlantic.test" },
      { fetchImpl, now: home.now, sleep: async () => {} },
    );

  it("annonce les pièces arrêtées dès que l'état le montre, même si le suivi ne répond plus", async () => {
    const home = house();
    const res = await startWith(home, async (url, init) => {
      if (/^\/magellan\/executions\/\d+$/.test(new URL(url).pathname)) throw new Error("coupure");
      return home.cloud.fetchImpl(url, init);
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).airing.waiting.length, 0);
    assert.equal(home.cloud.writes.length, 2);
  });

  it("garde le rallumage prévu quand Atlantic lâche en plein arrêt", async () => {
    const home = house();
    const res = await startWith(home, async (url, init) => {
      if (home.cloud.writes.length === 2 && !new URL(url).pathname.endsWith("/writecapability")) throw new Error("coupure");
      return home.cloud.fetchImpl(url, init);
    });
    assert.equal(res.status, 202);
    assert.deepEqual(modes(home), ["0", "0"]);
    await home.ring();
    assert.deepEqual(modes(home), ["4", "3"]);
  });
});

describe("aération : le reste de l'application continue", () => {
  it("l'état et les commandes répondent même si le minuteur est en panne", async () => {
    const home = house();
    for (const method of ["read", "release", "follow"]) {
      home.timer[method] = async () => {
        throw new Error("minuteur indisponible");
      };
    }
    const state = await home.state();
    assert.equal(state.rooms.length, 2);
    assert.equal(state.airing, null);
    assert.equal((await home.command(CHAMBRE, "mode", "off")).status, 200);
  });

  it("n'arrête aucune pièce si le rallumage ne peut pas être enregistré", async () => {
    const home = house();
    home.timer.begin = async () => {
      throw new Error("minuteur indisponible");
    };
    assert.equal((await home.air()).status, 500);
    assert.equal(home.cloud.writes.length, 0);
  });

  it("exige une session et l'origine de l'application", async () => {
    const env = { ACCESS_KEYS: `Kevin:${KEY}` };
    const request = (headers) => new Request(`${ORIGIN}/api/airing`, { method: "POST", headers, body: "{}" });
    assert.equal((await handleApi(request({ Origin: ORIGIN }), env)).status, 401);
    assert.equal((await handleApi(request({ Origin: "https://pirate.example", Cookie: `cocon_key=${KEY}` }), env)).status, 403);
  });
});
