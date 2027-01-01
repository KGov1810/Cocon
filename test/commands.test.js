// Routes de l'application : état des pièces et envoi des commandes.
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import { resetTokenCache } from "../src/atlantic.js";
import { resetSetupCache } from "../src/commands.js";
import { handleApi } from "../src/worker.js";
import { idleAiring } from "./fixtures/airing.js";
import { makeSetup } from "./fixtures/setup.js";

const ORIGIN = "https://cocon.test";
const KEY = "cle-de-test-suffisamment-longue";
const ENV = {
  COZYTOUCH_EMAIL: "test@exemple.fr",
  COZYTOUCH_PASSWORD: "secret",
  COZYTOUCH_CLIENT_ID: "Y2xpZW50OnNlY3JldA==",
  ACCESS_KEYS: `Kevin:${KEY}`,
  ATLANTIC_API: "https://atlantic.test",
  AIRING: idleAiring(),
};

/**
 * Faux cloud Atlantic qui accepte les écritures.
 * `executionStates` : états successifs renvoyés pour chaque exécution.
 */
function fakeAtlantic({
  setup = makeSetup(),
  executionStates = [1, 3],
  writeStatus = 201,
  onSetup,
  clock, // si fourni : une exécution est terminée `executionDelayMs` après son écriture
  executionDelayMs = 1500,
} = {}) {
  const calls = [];
  const writes = [];
  const polls = new Map();
  const writtenAt = new Map();
  let nextExecution = 500;

  const reply = (status, body) => new Response(JSON.stringify(body), { status });

  const fetchImpl = async (url, init = {}) => {
    const { pathname } = new URL(url);
    calls.push(pathname);
    if (pathname === "/users/token") return reply(200, { access_token: "jeton", expires_in: 3600 });
    if (pathname === "/magellan/cozytouch/setupviewv2") {
      onSetup?.();
      return reply(200, [setup]);
    }
    if (pathname === "/magellan/executions/writecapability") {
      writes.push(JSON.parse(init.body));
      if (writeStatus !== 201) return reply(writeStatus, {});
      nextExecution += 1;
      writtenAt.set(String(nextExecution), clock?.());
      return reply(201, nextExecution);
    }
    const execution = pathname.match(/^\/magellan\/executions\/(\d+)$/);
    if (execution) {
      const id = execution[1];
      if (clock) return reply(200, { state: clock() - writtenAt.get(id) >= executionDelayMs ? 3 : 1 });
      const count = polls.get(id) ?? 0;
      polls.set(id, count + 1);
      const state = executionStates[Math.min(count, executionStates.length - 1)];
      return reply(200, { state });
    }
    return reply(404, {});
  };
  return { fetchImpl, calls, writes };
}

/** Horloge et attente factices : le test ne dort jamais. */
function fakeTime() {
  let clock = 1_000_000;
  return { now: () => clock, sleep: async (ms) => void (clock += ms) };
}

const getState = () => new Request(`${ORIGIN}/api/state`, { headers: { Cookie: `cocon_key=${KEY}` } });

function command(roomId, body, { origin = ORIGIN, cookie = true } = {}) {
  return new Request(`${ORIGIN}/api/rooms/${roomId}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(origin ? { Origin: origin } : {}),
      ...(cookie ? { Cookie: `cocon_key=${KEY}` } : {}),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  resetTokenCache();
  resetSetupCache();
});

describe("état des pièces", () => {
  it("renvoie les deux pièces avec leurs réglages, sans données internes", async () => {
    const { fetchImpl } = fakeAtlantic();
    const res = await handleApi(getState(), ENV, { fetchImpl, ...fakeTime() });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(
      body.rooms.map((r) => [r.id, r.name, r.mode]),
      [
        [1001, "Chambre", "heat"],
        [1003, "Salon", "off"],
      ],
    );
    assert.equal(body.rooms[0].setpoint, 26);
    assert.ok(typeof body.updatedAt === "string");
    assert.ok(!JSON.stringify(body).includes("100044"), "aucune capacité brute dans la réponse");
  });

  it("exige une session", async () => {
    const { fetchImpl } = fakeAtlantic();
    const req = new Request(`${ORIGIN}/api/state`);
    assert.equal((await handleApi(req, ENV, { fetchImpl })).status, 401);
  });
});

describe("commandes", () => {
  it("écrit la capacité puis attend la confirmation d'Atlantic", async () => {
    const { fetchImpl, writes } = fakeAtlantic({ executionStates: [1, 2, 3] });
    const res = await handleApi(command(1001, { setting: "mode", value: "cool" }), ENV, {
      fetchImpl,
      ...fakeTime(),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, "confirmed");
    assert.ok(body.elapsedMs > 0);
    assert.deepEqual(writes, [{ capabilityId: 7, deviceId: 1001, value: "3" }]);
  });

  it("envoie les écritures dans l'ordre (dérogation puis consigne)", async () => {
    const setup = makeSetup({ chambre: { 184: "1" } });
    const { fetchImpl, writes } = fakeAtlantic({ setup });
    const res = await handleApi(command(1001, { setting: "setpoint", value: 21 }), ENV, {
      fetchImpl,
      ...fakeTime(),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(
      writes.map((w) => [w.capabilityId, w.value]),
      [
        // Horloge factice : jeudi 02:16 heure du logement ; prochain créneau à 06:00.
        [158, "224"],
        [157, "1"],
        [40, "21"],
      ],
    );
  });

  const weekdays = {
    setting: "schedule",
    value: { kind: "heat", days: [0, 1, 2, 3, 4], slots: [{ minutes: 390, setpoint: 21 }] },
  };
  const executionPolls = (calls) => calls.filter((path) => /^\/magellan\/executions\/\d+$/.test(path)).length;

  it("écrit un programme sur plusieurs jours sans dépasser le quota d'Atlantic", async () => {
    const time = fakeTime();
    const { fetchImpl, writes, calls } = fakeAtlantic({ clock: time.now });
    const res = await handleApi(command(1001, weekdays), ENV, { fetchImpl, ...time });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, "confirmed");
    assert.deepEqual(
      writes.map((w) => w.capabilityId),
      [100320, 100321, 100322, 100323, 100324],
    );
    // Suivre chaque jour jusqu'à sa confirmation coûterait au moins 2 lectures par
    // jour ; on suit la dernière écriture puis on vérifie les autres une fois.
    assert.ok(executionPolls(calls) <= writes.length + 2, `${executionPolls(calls)} lectures d'exécution`);
  });

  it("répond « en attente » si le programme n'est pas encore confirmé", async () => {
    const { fetchImpl } = fakeAtlantic({ executionStates: [1] });
    const res = await handleApi(command(1001, weekdays), ENV, { fetchImpl, ...fakeTime() });
    assert.equal(res.status, 202);
  });

  it("signale un programme refusé par l'unité", async () => {
    const { fetchImpl } = fakeAtlantic({ executionStates: [5] });
    const res = await handleApi(command(1001, weekdays), ENV, { fetchImpl, ...fakeTime() });
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error.code, "COMMAND_FAILED");
  });

  it("répond « en attente » si Atlantic ne confirme pas à temps", async () => {
    const { fetchImpl } = fakeAtlantic({ executionStates: [1] });
    const res = await handleApi(command(1001, { setting: "fan", value: "high" }), ENV, {
      fetchImpl,
      ...fakeTime(),
    });
    assert.equal(res.status, 202);
    assert.equal((await res.json()).status, "pending");
  });

  it("renvoie le programme à jour avec la confirmation, sans attendre qu'Atlantic le montre", async () => {
    const { fetchImpl } = fakeAtlantic();
    const time = fakeTime();
    const post = async (body) => (await handleApi(command(1001, body), ENV, { fetchImpl, ...time })).json();

    const followed = await post({ setting: "program", value: true });
    assert.equal(followed.program.active, true);
    assert.ok(followed.program.next, "prochain changement calculé");

    const slots = [{ minutes: 480, setpoint: 22, off: false }];
    const saved = await post({ setting: "schedule", value: { kind: "heat", days: [2], slots } });
    assert.deepEqual(saved.program.heat[2], slots.map((slot) => ({ ...slot, eco: false })));
    assert.equal(saved.program.active, true, "le suivi confirmé juste avant est conservé");
    assert.equal(saved.program.heat[3].length, 2, "les autres jours ne changent pas");
  });

  it("ne renvoie pas de programme sans confirmation, ni pour un autre réglage", async () => {
    const silent = fakeAtlantic({ executionStates: [1] });
    const pending = await handleApi(command(1001, { setting: "program", value: true }), ENV, {
      fetchImpl: silent.fetchImpl,
      ...fakeTime(),
    });
    assert.equal("program" in (await pending.json()), false);
    resetSetupCache();
    const { fetchImpl } = fakeAtlantic();
    const fan = await handleApi(command(1001, { setting: "fan", value: "low" }), ENV, { fetchImpl, ...fakeTime() });
    assert.equal("program" in (await fan.json()), false);
  });

  it("continue de suivre une exécution momentanément illisible", async () => {
    // Réponse sans état lisible, puis exécution terminée : ce n'est pas un échec.
    const { fetchImpl } = fakeAtlantic({ executionStates: [undefined, 3] });
    const res = await handleApi(command(1001, { setting: "fan", value: "high" }), ENV, {
      fetchImpl,
      ...fakeTime(),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, "confirmed");
  });

  it("ne prend pas un état vide (null) pour un refus", async () => {
    // État vide, puis terminé (envoyé en texte, ce qu'Atlantic peut faire).
    const { fetchImpl } = fakeAtlantic({ executionStates: [null, "3"] });
    const res = await handleApi(command(1001, { setting: "fan", value: "high" }), ENV, {
      fetchImpl,
      ...fakeTime(),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, "confirmed");
  });

  it("signale une exécution refusée par Atlantic", async () => {
    const { fetchImpl } = fakeAtlantic({ executionStates: [1, 5] });
    const res = await handleApi(command(1001, { setting: "fan", value: "high" }), ENV, {
      fetchImpl,
      ...fakeTime(),
    });
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error.code, "COMMAND_FAILED");
  });

  it("signale une écriture rejetée par Atlantic", async () => {
    const { fetchImpl } = fakeAtlantic({ writeStatus: 400 });
    const res = await handleApi(command(1001, { setting: "fan", value: "high" }), ENV, {
      fetchImpl,
      ...fakeTime(),
    });
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error.code, "COMMAND_REFUSED");
  });

  it("refuse une valeur invalide sans rien écrire", async () => {
    const { fetchImpl, writes } = fakeAtlantic();
    const res = await handleApi(command(1001, { setting: "setpoint", value: 45 }), ENV, {
      fetchImpl,
      ...fakeTime(),
    });
    assert.equal(res.status, 422);
    assert.equal((await res.json()).error.code, "INVALID_VALUE");
    assert.equal(writes.length, 0);
  });

  it("refuse d'écrire sur un appareil qui n'est pas une pièce (le hub)", async () => {
    const { fetchImpl, writes } = fakeAtlantic();
    const res = await handleApi(command(1000, { setting: "mode", value: "off" }), ENV, {
      fetchImpl,
      ...fakeTime(),
    });
    assert.equal(res.status, 404);
    assert.equal(writes.length, 0);
  });

  it("refuse un identifiant de pièce mal formé", async () => {
    const { fetchImpl, writes } = fakeAtlantic();
    const res = await handleApi(command("1001abc", { setting: "mode", value: "off" }), ENV, {
      fetchImpl,
      ...fakeTime(),
    });
    assert.equal(res.status, 404);
    assert.equal(writes.length, 0);
  });

  it("refuse un corps de requête mal formé", async () => {
    const { fetchImpl } = fakeAtlantic();
    for (const body of ["{pas du json", JSON.stringify({ setting: 3 }), JSON.stringify([1])]) {
      const res = await handleApi(command(1001, body), ENV, { fetchImpl, ...fakeTime() });
      assert.equal(res.status, 400, `corps accepté à tort : ${body}`);
    }
  });

  it("exige une session et l'origine de l'application", async () => {
    const { fetchImpl, writes } = fakeAtlantic();
    const noSession = await handleApi(command(1001, { setting: "mode", value: "off" }, { cookie: false }), ENV, {
      fetchImpl,
    });
    assert.equal(noSession.status, 401);
    const foreign = await handleApi(
      command(1001, { setting: "mode", value: "off" }, { origin: "https://pirate.example" }),
      ENV,
      { fetchImpl },
    );
    assert.equal(foreign.status, 403);
    assert.equal(writes.length, 0);
  });

  it("réutilise l'état lu juste avant au lieu de relire le logement", async () => {
    let setupReads = 0;
    const { fetchImpl } = fakeAtlantic({ onSetup: () => (setupReads += 1) });
    const time = fakeTime();
    await handleApi(getState(), ENV, { fetchImpl, ...time });
    await handleApi(command(1001, { setting: "fan", value: "low" }), ENV, { fetchImpl, ...time });
    assert.equal(setupReads, 1);
  });

  it("garde en mémoire les valeurs confirmées : pas de relecture avant la commande suivante", async () => {
    let setupReads = 0;
    const { fetchImpl, writes } = fakeAtlantic({ onSetup: () => (setupReads += 1) });
    const time = fakeTime();
    await handleApi(command(1001, { setting: "fan", value: "quiet" }), ENV, { fetchImpl, ...time });
    await handleApi(command(1001, { setting: "fan", value: "high" }), ENV, { fetchImpl, ...time });
    assert.equal(setupReads, 1);
    // La seconde commande sait que Silence est actif (valeur confirmée) : elle le coupe d'abord.
    assert.deepEqual(
      writes.map((w) => [w.capabilityId, w.value]),
      [
        [100802, "1"],
        [100802, "0"],
        [100801, "3"],
      ],
    );
  });

  it("une lecture d'Atlantic en retard n'efface pas une valeur confirmée", async () => {
    // Le faux Atlantic ne montre jamais les écritures : comme le vrai pendant quelques secondes.
    const { fetchImpl, writes } = fakeAtlantic();
    const time = fakeTime();
    await handleApi(command(1003, { setting: "mode", value: "heat" }), ENV, { fetchImpl, ...time });
    await handleApi(getState(), ENV, { fetchImpl, ...time }); // le Salon y est encore à l'arrêt
    const res = await handleApi(command(1003, { setting: "setpoint", value: 26 }), ENV, { fetchImpl, ...time });
    assert.equal(res.status, 200);
    assert.deepEqual(writes.at(-1), { capabilityId: 40, deviceId: 1003, value: "26" });
  });

  it("oublie une valeur confirmée qu'Atlantic ne montre toujours pas après 90 s", async () => {
    const { fetchImpl, writes } = fakeAtlantic();
    const time = fakeTime();
    await handleApi(command(1003, { setting: "mode", value: "heat" }), ENV, { fetchImpl, ...time });
    await time.sleep(91_000);
    const res = await handleApi(command(1003, { setting: "setpoint", value: 26 }), ENV, { fetchImpl, ...time });
    assert.equal((await res.json()).error.code, "INVALID_STATE");
    assert.equal(writes.length, 1);
  });

  it("oublie une valeur confirmée dès qu'Atlantic la montre (puis suit Atlantic)", async () => {
    const setup = makeSetup();
    const { fetchImpl } = fakeAtlantic({ setup });
    const salonMode = setup.devices.find((d) => d.deviceId === 1003).capabilities.find((c) => c.capabilityId === 7);
    const time = fakeTime();
    await handleApi(command(1003, { setting: "mode", value: "heat" }), ENV, { fetchImpl, ...time });
    salonMode.value = "4"; // Atlantic montre enfin le chauffage…
    await handleApi(getState(), ENV, { fetchImpl, ...time });
    salonMode.value = "0"; // … puis la télécommande arrête l'unité.
    await handleApi(getState(), ENV, { fetchImpl, ...time });
    const res = await handleApi(command(1003, { setting: "setpoint", value: 26 }), ENV, { fetchImpl, ...time });
    assert.equal((await res.json()).error.code, "INVALID_STATE");
  });

  it("une commande sans confirmation annule la valeur retenue juste avant", async () => {
    const time = fakeTime();
    const confirming = fakeAtlantic();
    await handleApi(command(1003, { setting: "mode", value: "heat" }), ENV, { fetchImpl: confirming.fetchImpl, ...time });
    const silent = fakeAtlantic({ executionStates: [1] });
    await handleApi(command(1003, { setting: "mode", value: "cool" }), ENV, { fetchImpl: silent.fetchImpl, ...time });
    // Mode incertain : le relais suit de nouveau Atlantic (Salon à l'arrêt), pas le chauffage d'avant.
    const res = await handleApi(command(1003, { setting: "setpoint", value: 26 }), ENV, {
      fetchImpl: confirming.fetchImpl,
      ...time,
    });
    assert.equal((await res.json()).error.code, "INVALID_STATE");
  });

  it("relit le logement après une commande non confirmée", async () => {
    let setupReads = 0;
    const { fetchImpl } = fakeAtlantic({ onSetup: () => (setupReads += 1), executionStates: [1] });
    const time = fakeTime();
    await handleApi(command(1001, { setting: "fan", value: "low" }), ENV, { fetchImpl, ...time });
    await handleApi(command(1001, { setting: "fan", value: "high" }), ENV, { fetchImpl, ...time });
    assert.equal(setupReads, 2);
  });

  it("vérifie souvent au début : une exécution finie en 1,6 s est vue avant 2,1 s", async () => {
    const time = fakeTime();
    const { fetchImpl } = fakeAtlantic({ clock: time.now, executionDelayMs: 1600 });
    const res = await handleApi(command(1001, { setting: "fan", value: "high" }), ENV, { fetchImpl, ...time });
    const body = await res.json();
    assert.equal(body.status, "confirmed");
    assert.ok(body.elapsedMs <= 2100, `${body.elapsedMs} ms`);
  });

  it("attend environ 9 s au plus, avec au plus 10 vérifications par écriture", async () => {
    const { fetchImpl, calls } = fakeAtlantic({ executionStates: [1] });
    const res = await handleApi(command(1001, { setting: "fan", value: "high" }), ENV, {
      fetchImpl,
      ...fakeTime(),
    });
    const body = await res.json();
    assert.equal(body.status, "pending");
    assert.ok(body.elapsedMs >= 8500 && body.elapsedMs <= 9500, `${body.elapsedMs} ms`);
    assert.ok(executionPolls(calls) <= 10, `${executionPolls(calls)} vérifications`);
  });

  it("note dans le journal où passe le temps d'une commande", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const { fetchImpl } = fakeAtlantic({ executionStates: [1, 3] });
    const time = fakeTime();
    await handleApi(getState(), ENV, { fetchImpl, ...time });
    const res = await handleApi(command(1001, { setting: "fan", value: "low" }), ENV, { fetchImpl, ...time });
    assert.equal(res.status, 200);
    assert.equal("trace" in (await res.json()), false, "le détail reste dans le journal");
    const line = log.mock.calls.map((c) => c.arguments.join(" ")).find((l) => l.startsWith("Commande"));
    assert.match(line, /état en mémoire/);
    assert.match(line, /1 écriture/);
    assert.match(line, /2 vérifications/);
    log.mock.restore();

    const log2 = t.mock.method(console, "log", () => {});
    await handleApi(command(1001, { setting: "fan", value: "high" }), ENV, { fetchImpl, ...fakeTime() });
    resetSetupCache();
    await handleApi(command(1001, { setting: "fan", value: "medium" }), ENV, { fetchImpl, ...fakeTime() });
    const last = log2.mock.calls.map((c) => c.arguments.join(" ")).filter((l) => l.startsWith("Commande")).at(-1);
    assert.match(last, /état relu chez Atlantic en \d+ ms/);
  });

  it("n'accepte qu'un identifiant d'exécution numérique (pas de chemin injecté)", async () => {
    const { fetchImpl, calls } = fakeAtlantic();
    const tampered = async (url, init) => {
      if (new URL(url).pathname === "/magellan/executions/writecapability") {
        return new Response(JSON.stringify("../../users/token"), { status: 201 });
      }
      return fetchImpl(url, init);
    };
    const res = await handleApi(command(1001, { setting: "fan", value: "low" }), ENV, {
      fetchImpl: tampered,
      ...fakeTime(),
    });
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error.code, "COMMAND_REFUSED");
    assert.ok(!calls.some((path) => path.includes("..")));
  });

  it("relit le logement si l'état en cache est trop ancien", async () => {
    let setupReads = 0;
    const { fetchImpl } = fakeAtlantic({ onSetup: () => (setupReads += 1) });
    const time = fakeTime();
    await handleApi(getState(), ENV, { fetchImpl, ...time });
    await time.sleep(5 * 60_000);
    await handleApi(command(1001, { setting: "fan", value: "low" }), ENV, { fetchImpl, ...time });
    assert.equal(setupReads, 2);
  });
});

describe("commandes : Atlantic applique l'ordre sans le dire à temps", () => {
  const timeout = () => Object.assign(new Error("trop long"), { name: "TimeoutError" });
  const never = () => new Promise(() => {});

  function slowAtlantic({ onWrite, ignores = () => false, appliedAfterReads = 1, onPoll = () => 3, setup = makeSetup(), format = (value) => value }) {
    const applied = [];
    const counts = { writes: 0, reads: 0, polls: 0 };
    const reply = (status, body) => new Response(JSON.stringify(body), { status });
    const fetchImpl = async (url, init = {}) => {
      const { pathname } = new URL(url);
      if (pathname === "/users/token") return reply(200, { access_token: "jeton", expires_in: 3600 });
      if (pathname === "/magellan/cozytouch/setupviewv2") {
        counts.reads += 1;
        for (const { at, deviceId, capabilityId, value } of applied) {
          if (counts.reads < at) continue;
          setup.devices.find((d) => d.deviceId === deviceId).capabilities.find((c) => c.capabilityId === capabilityId).value = format(value);
        }
        return reply(200, [structuredClone(setup)]);
      }
      if (pathname === "/magellan/executions/writecapability") {
        counts.writes += 1;
        const order = JSON.parse(init.body);
        if (appliedAfterReads !== null && !ignores(order)) applied.push({ at: counts.reads + appliedAfterReads, ...order });
        return onWrite(reply);
      }
      counts.polls += 1;
      const state = onPoll();
      if (state instanceof Error) throw state;
      return reply(200, { state });
    };
    return { fetchImpl, counts };
  }

  async function run(atlantic, body, { roomId = 1001, slowMs = 20 } = {}) {
    const time = fakeTime();
    const started = time.now();
    const res = await handleApi(command(roomId, body), ENV, { fetchImpl: atlantic.fetchImpl, ...time, slowMs });
    return { status: res.status, body: await res.json(), ms: time.now() - started };
  }

  const fail = (err) => () => {
    throw err;
  };

  it("confirme dès que le changement se voit, sans renvoyer l'ordre", async () => {
    const atlantic = slowAtlantic({ onWrite: fail(timeout()), appliedAfterReads: 2 });
    const { status, body, ms } = await run(atlantic, { setting: "mode", value: "off" });
    assert.equal(status, 200);
    assert.equal(body.status, "confirmed");
    assert.equal(atlantic.counts.writes, 1);
    assert.ok(ms < 5000, `${ms} ms`);
  });

  it("n'attend pas la fin d'une réponse qui traîne", { timeout: 2000 }, async () => {
    const atlantic = slowAtlantic({ onWrite: never });
    const { status, body } = await run(atlantic, { setting: "program", value: true });
    assert.equal(status, 200);
    assert.equal(body.program.active, true);
    assert.equal(atlantic.counts.writes, 1);
  });

  it("reprend le suivi normal si la réponse finit par arriver", async () => {
    let answer;
    const atlantic = slowAtlantic({ onWrite: () => new Promise((resolve) => (answer = resolve)), appliedAfterReads: null });
    setTimeout(() => answer(new Response("501", { status: 201 })), 25);
    const res = await handleApi(command(1001, { setting: "mode", value: "off" }), ENV, {
      fetchImpl: atlantic.fetchImpl,
      now: Date.now,
      sleep: () => new Promise((resolve) => setTimeout(resolve, 15)),
      slowMs: 10,
    });
    assert.equal(res.status, 200);
    assert.ok(atlantic.counts.polls >= 1);
  });

  it("dit « pas encore confirmé », et non une erreur, si rien ne se voit", async () => {
    const atlantic = slowAtlantic({ onWrite: fail(timeout()), appliedAfterReads: null });
    const { status, body, ms } = await run(atlantic, { setting: "mode", value: "off" });
    assert.equal(status, 202);
    assert.equal(body.status, "pending");
    assert.ok(ms <= 10_000, `${ms} ms`);
    assert.ok(atlantic.counts.reads <= 7, `${atlantic.counts.reads} lectures`);
  });

  it("vérifie aussi quand c'est le suivi de l'ordre qui ne répond plus", async () => {
    const atlantic = slowAtlantic({ onWrite: (reply) => reply(201, 501), onPoll: timeout });
    const { status } = await run(atlantic, { setting: "mode", value: "off" });
    assert.equal(status, 200);
    assert.equal(atlantic.counts.writes, 1);
  });

  it("ordre accepté, puis suivi coupé et rien de visible : « pas encore confirmé »", async () => {
    const atlantic = slowAtlantic({ onWrite: (reply) => reply(201, 501), onPoll: () => new Error("coupure"), appliedAfterReads: null });
    assert.equal((await run(atlantic, { setting: "mode", value: "off" })).status, 202);
  });

  it("erreur 500 mais ordre appliqué : confirmé", async () => {
    const atlantic = slowAtlantic({ onWrite: (reply) => reply(500, {}) });
    assert.equal((await run(atlantic, { setting: "mode", value: "off" })).status, 200);
  });

  it("erreur 500 et rien n'a changé : le message parle des serveurs d'Atlantic", async () => {
    const atlantic = slowAtlantic({ onWrite: (reply) => reply(500, {}), appliedAfterReads: null });
    const { status, body } = await run(atlantic, { setting: "mode", value: "off" });
    assert.equal(status, 502);
    assert.match(body.error.message, /serveurs d'Atlantic.*HTTP 500.*télécommande/);
  });

  it("ne prend pas pour preuve une valeur qui était déjà affichée avant l'ordre", async () => {
    const atlantic = slowAtlantic({ onWrite: fail(timeout()), appliedAfterReads: null });
    const { status } = await run(atlantic, { setting: "mode", value: "heat" });
    assert.equal(status, 202);
  });

  it("quota dépassé : s'arrête aussitôt, sans lecture de plus", async () => {
    const atlantic = slowAtlantic({ onWrite: () => new Response("{}", { status: 429 }), appliedAfterReads: null });
    const { status } = await run(atlantic, { setting: "mode", value: "off" });
    assert.equal(status, 429);
    assert.equal(atlantic.counts.reads, 1);
  });

  it("reconnaît une consigne écrite autrement par Atlantic (21 et 21.0)", async () => {
    const atlantic = slowAtlantic({ onWrite: fail(timeout()), format: (value) => Number(value).toFixed(1) });
    assert.equal((await run(atlantic, { setting: "setpoint", value: 21 })).status, 200);
  });

  it("programme modifié sur plusieurs jours : confirmé quand tous les jours se voient", async () => {
    const slots = [{ minutes: 390, setpoint: 20 }, { minutes: 1290, setpoint: 18 }];
    for (const [appliedAfterReads, expected] of [[1, 200], [null, 202]]) {
      resetSetupCache();
      const atlantic = slowAtlantic({ onWrite: fail(timeout()), appliedAfterReads });
      const { status } = await run(atlantic, { setting: "schedule", value: { kind: "heat", days: [0, 1, 2], slots } });
      assert.equal(status, expected);
      assert.equal(atlantic.counts.writes, 3);
    }
  });

  it("la commande suivante part de la valeur vérifiée", async () => {
    const atlantic = slowAtlantic({ onWrite: fail(timeout()) });
    await run(atlantic, { setting: "mode", value: "off" });
    const { status, body } = await run(atlantic, { setting: "setpoint", value: 21 });
    assert.equal(status, 422);
    assert.equal(body.error.code, "INVALID_STATE");
  });

  it("dit le refus d'Atlantic même s'il arrive en retard", async () => {
    let answer;
    const atlantic = slowAtlantic({ onWrite: () => new Promise((resolve) => (answer = resolve)), appliedAfterReads: null });
    setTimeout(() => answer(new Response("{}", { status: 400 })), 25);
    const res = await handleApi(command(1001, { setting: "mode", value: "off" }), ENV, {
      fetchImpl: atlantic.fetchImpl,
      now: Date.now,
      sleep: () => new Promise((resolve) => setTimeout(resolve, 15)),
      slowMs: 10,
    });
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error.code, "COMMAND_REFUSED");
    assert.ok(atlantic.counts.reads <= 3, `${atlantic.counts.reads} lectures`);
  });

  it("plusieurs étapes sans réponse : l'attente ne s'additionne pas", async () => {
    const setup = makeSetup({ chambre: { 184: "1" } });
    const atlantic = slowAtlantic({ onWrite: fail(timeout()), appliedAfterReads: null, setup });
    const { status, ms } = await run(atlantic, { setting: "setpoint", value: 21 });
    assert.equal(status, 202);
    assert.ok(atlantic.counts.writes >= 2);
    assert.ok(ms <= 9000, `${ms} ms`);
  });

  it("programme modifié sur plusieurs jours : pas confirmé si un seul jour se voit", async () => {
    const atlantic = slowAtlantic({ onWrite: fail(timeout()), ignores: ({ capabilityId }) => capabilityId !== 100320 });
    const value = { kind: "heat", days: [0, 1, 2], slots: [{ minutes: 390, setpoint: 21 }] };
    assert.equal((await run(atlantic, { setting: "schedule", value })).status, 202);
  });

  it("répond en moins de 15 s quand plus rien ne répond", { timeout: 2000 }, async () => {
    const time = fakeTime();
    let silent = false;
    const atlantic = slowAtlantic({
      onWrite: () => {
        silent = true;
        return never();
      },
    });
    const fetchImpl = (url, init) => (silent ? never() : atlantic.fetchImpl(url, init));
    const res = await handleApi(command(1001, { setting: "mode", value: "off" }), ENV, { fetchImpl, ...time, slowMs: 10 });
    assert.equal(res.status, 202);
    assert.ok(time.now() - 1_000_000 <= 9000);
  });

  it("quota atteint pendant la vérification : n'insiste pas", async () => {
    let limited = false;
    let refusals = 0;
    const atlantic = slowAtlantic({
      onWrite: () => {
        limited = true;
        throw timeout();
      },
    });
    const fetchImpl = async (url, init) => {
      if (!limited) return atlantic.fetchImpl(url, init);
      refusals += 1;
      return new Response("{}", { status: 429 });
    };
    const res = await handleApi(command(1001, { setting: "mode", value: "off" }), ENV, { fetchImpl, ...fakeTime(), slowMs: 20 });
    assert.equal(res.status, 202);
    assert.equal(refusals, 1);
  });

  it("ne suit pas un ordre lent plus de 12 s", async () => {
    const time = fakeTime();
    const atlantic = slowAtlantic({
      onWrite: (reply) => reply(201, 501),
      onPoll: () => {
        time.sleep(2500);
        return 2;
      },
      appliedAfterReads: null,
    });
    const started = time.now();
    const res = await handleApi(command(1001, { setting: "mode", value: "off" }), ENV, { fetchImpl: atlantic.fetchImpl, ...time, slowMs: 20 });
    assert.equal(res.status, 202);
    assert.ok(time.now() - started <= 15_000, `${time.now() - started} ms`);
  });

  it("consigne pendant un programme : chaque étape est vérifiée, aucune n'est renvoyée", async () => {
    const setup = makeSetup({ chambre: { 184: "1", 157: "1" } });
    const atlantic = slowAtlantic({ onWrite: fail(timeout()), setup });
    const { status, ms } = await run(atlantic, { setting: "setpoint", value: 21 });
    assert.equal(status, 200);
    assert.ok(atlantic.counts.writes >= 2 && atlantic.counts.writes <= 3, `${atlantic.counts.writes} écritures`);
    assert.ok(ms < 1000, `${ms} ms`);
  });

  describe("plusieurs ordres et une réponse qui traîne", () => {
    const applied = (ms) => (setup, order) =>
      setTimeout(() => {
        setup.devices.find((d) => d.deviceId === order.deviceId).capabilities.find((c) => c.capabilityId === order.capabilityId).value = order.value;
      }, ms);

    async function runLive(body, { chambre = {}, onOrder = applied(200), answer = never } = {}) {
      const setup = makeSetup({ chambre });
      const orders = [];
      const reply = (status, value) => new Response(JSON.stringify(value), { status });
      const fetchImpl = async (url, init = {}) => {
        const { pathname } = new URL(url);
        if (pathname === "/users/token") return reply(200, { access_token: "jeton", expires_in: 3600 });
        if (pathname.endsWith("/setupviewv2")) return reply(200, [structuredClone(setup)]);
        if (!pathname.endsWith("/writecapability")) return reply(200, { state: 1 });
        const order = JSON.parse(init.body);
        orders.push({ ...order, at: Date.now() });
        onOrder(setup, order, orders.length);
        return answer(reply, orders.length);
      };
      const started = Date.now();
      const scale = 20;
      const res = await handleApi(command(1001, body), ENV, {
        fetchImpl,
        now: () => started + (Date.now() - started) * scale,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms / scale)),
        slowMs: 3000 / scale,
      });
      return { status: res.status, body: await res.json(), orders, seconds: ((Date.now() - started) * scale) / 1000 };
    }

    it("consigne pendant un programme : confirmée en moins de 12 s quand Atlantic l'applique en 4 s", async () => {
      const { status, orders, seconds } = await runLive({ setting: "setpoint", value: 21 }, { chambre: { 184: "1" } });
      assert.equal(status, 200);
      assert.deepEqual(orders.map((order) => order.capabilityId), [158, 157, 40]);
      assert.ok(seconds < 12, `${seconds} s`);
    });

    it("programme de toute la semaine : confirmé en moins de 15 s quand Atlantic l'applique en 4 s", async () => {
      const value = { kind: "heat", days: [0, 1, 2, 3, 4, 5, 6], slots: [{ minutes: 390, setpoint: 21 }] };
      const { status, orders, seconds } = await runLive({ setting: "schedule", value });
      assert.equal(status, 200);
      assert.equal(orders.length, 7);
      assert.ok(seconds < 15, `${seconds} s`);
    });

    it("erreur des serveurs sur une étape, jamais appliquée : les suivantes ne partent pas", async () => {
      const { status, orders } = await runLive(
        { setting: "setpoint", value: 21 },
        { chambre: { 184: "1" }, onOrder: () => {}, answer: (reply) => reply(500, {}) },
      );
      assert.equal(status, 502);
      assert.equal(orders.length, 1);
    });

    it("erreur des serveurs sur une étape pourtant appliquée : les suivantes partent", async () => {
      const { status, orders } = await runLive(
        { setting: "setpoint", value: 21 },
        { chambre: { 184: "1" }, onOrder: applied(0), answer: (reply) => reply(500, {}) },
      );
      assert.equal(status, 200);
      assert.equal(orders.length, 3);
    });

    it("dernière étape perdue : pas confirmée, même si les premières se voient", async () => {
      const { status } = await runLive(
        { setting: "setpoint", value: 21 },
        { chambre: { 184: "1" }, onOrder: (setup, order, count) => count < 3 && applied(50)(setup, order) },
      );
      assert.equal(status, 202);
    });

    it("consigne déjà affichée avant l'ordre : les étapes précédentes ne la prouvent pas", async () => {
      const { status } = await runLive({ setting: "setpoint", value: 26 }, { chambre: { 184: "1" } });
      assert.equal(status, 202);
    });

    it("erreur des serveurs sur une étape déjà en place : les suivantes partent", async () => {
      const { status, orders } = await runLive(
        { setting: "setpoint", value: 21 },
        { chambre: { 184: "1", 157: "1" }, onOrder: applied(0), answer: (reply) => reply(500, {}) },
      );
      assert.equal(status, 200);
      assert.equal(orders.length, 3);
    });

    for (const late of [1, 3]) it(`refus en retard de l'étape ${late} : il est dit`, async () => {
      const { status, body } = await runLive(
        { setting: "setpoint", value: 21 },
        {
          chambre: { 184: "1" },
          onOrder: () => {},
          answer: (reply, count) => (count === late ? new Promise((resolve) => setTimeout(() => resolve(reply(400, {})), 220)) : never()),
        },
      );
      assert.equal(status, 502);
      assert.equal(body.error.code, "COMMAND_REFUSED");
    });
  });
});
