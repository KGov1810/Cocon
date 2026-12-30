import { beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";

import { Notifier, encryptMessage, fromBase64Url, readSubscription, toBase64Url } from "../src/push.js";
import { memoryStorage } from "./fixtures/airing.js";
import { fakePhone } from "./fixtures/phone.js";

mock.method(console, "log", () => {});
mock.method(console, "error", () => {});

const ORIGIN = "https://cocon.test";
const START = Date.UTC(2026, 11, 30, 18);
const HOUR = 3600_000;
const MESSAGE = { title: "Fin de l'aération dans 2 min", body: "Fermez les fenêtres.", ttl: 120 };

describe("notifications : chiffrement", () => {
  it("donne exactement le résultat de l'exemple officiel (RFC 8291)", async () => {
    const serverPublic = fromBase64Url("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8");
    const jwk = {
      kty: "EC",
      crv: "P-256",
      x: toBase64Url(serverPublic.slice(1, 33)),
      y: toBase64Url(serverPublic.slice(33)),
    };
    const curve = { name: "ECDH", namedCurve: "P-256" };
    const serverKeys = {
      publicKey: await crypto.subtle.importKey("jwk", jwk, curve, true, []),
      privateKey: await crypto.subtle.importKey("jwk", { ...jwk, d: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw" }, curve, false, ["deriveBits"]),
    };
    const body = await encryptMessage(
      new TextEncoder().encode("When I grow up, I want to be a watermelon"),
      {
        p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
        auth: "BTBZMqHH6r4Tts7J_aSIgg",
      },
      { serverKeys, salt: fromBase64Url("DGv6ra1nlYgDCS1FRnbzlw") },
    );
    assert.equal(
      toBase64Url(body),
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });
});

describe("notifications : adresse envoyée par le téléphone", () => {
  it("accepte l'abonnement d'un iPhone", async () => {
    const { subscription } = await fakePhone();
    assert.deepEqual(readSubscription(subscription), { endpoint: subscription.endpoint, ...subscription.keys });
  });

  const broken = {
    "rien": () => null,
    "sans adresse": (s) => ({ keys: s.keys }),
    "adresse d'un autre site": (s) => ({ ...s, endpoint: "https://pirate.example/x" }),
    "adresse qui imite Apple": (s) => ({ ...s, endpoint: "https://web.push.apple.com.pirate.example/x" }),
    "nom collé à celui d'Apple": (s) => ({ ...s, endpoint: "https://xpush.apple.com/x" }),
    "adresse interne": (s) => ({ ...s, endpoint: "https://169.254.169.254/latest" }),
    "adresse non chiffrée": (s) => ({ ...s, endpoint: "http://web.push.apple.com/x" }),
    "autre port": (s) => ({ ...s, endpoint: "https://web.push.apple.com:8443/x" }),
    "adresse trop longue": (s) => ({ ...s, endpoint: `https://web.push.apple.com/${"x".repeat(600)}` }),
    "adresse qui n'est pas un texte": (s) => ({ ...s, endpoint: [s.endpoint] }),
    "sans clés": (s) => ({ endpoint: s.endpoint }),
    "clé trop courte": (s) => ({ ...s, keys: { ...s.keys, p256dh: "abc" } }),
    "secret trop long": (s) => ({ ...s, keys: { ...s.keys, auth: "x".repeat(40) } }),
  };
  for (const [name, change] of Object.entries(broken)) {
    it(`refuse : ${name}`, async () => {
      const { subscription } = await fakePhone();
      assert.throws(() => readSubscription(change(subscription)), { code: "INVALID_VALUE" });
    });
  }
});

describe("notifications : envoi", () => {
  let clock;
  let sent;
  let answers;
  let names;
  let storage;

  const notifier = () =>
    new Notifier(storage, {
      now: () => clock,
      names: () => names,
      fetchImpl: async (url, init) => {
        sent.push({ url, ...init });
        const answer = answers[url] ?? 201;
        if (answer instanceof Error) throw answer;
        return new Response(null, { status: answer });
      },
    });
  const device = (phone, name = "Kevin") => ({ name, origin: ORIGIN, ...readSubscription(phone.subscription) });

  beforeEach(() => {
    clock = START;
    sent = [];
    answers = {};
    names = ["Kevin", "Lea"];
    storage = memoryStorage();
  });

  it("envoie à Apple un message que seul ce téléphone peut lire", async () => {
    const phone = await fakePhone();
    const push = notifier();
    await push.add(device(phone));
    sent.length = 0;
    await push.send(MESSAGE);

    const [request] = sent;
    assert.equal(request.url, phone.endpoint);
    assert.equal(request.method, "POST");
    assert.equal(request.redirect, "manual");
    assert.equal(request.headers.TTL, "120");
    assert.equal(request.headers.Urgency, "high");
    assert.equal(request.headers["Content-Encoding"], "aes128gcm");
    assert.deepEqual(await phone.decrypt(request.body), {
      web_push: 8030,
      notification: { title: MESSAGE.title, body: MESSAGE.body, lang: "fr", navigate: `${ORIGIN}/` },
    });
    const { header, claims } = await phone.readToken(request.headers.Authorization, await push.publicKey());
    assert.deepEqual(header, { typ: "JWT", alg: "ES256" });
    assert.equal(claims.aud, "https://web.push.apple.com");
    assert.equal(claims.sub, ORIGIN);
    assert.ok(claims.exp * 1000 > clock && claims.exp * 1000 <= clock + 24 * HOUR);
  });

  it("garde la même clé d'un démarrage à l'autre, même demandée deux fois en même temps", async () => {
    const push = notifier();
    const [a, b] = await Promise.all([push.publicKey(), push.publicKey()]);
    assert.equal(a, b);
    assert.equal(await notifier().publicKey(), a);
    assert.equal(fromBase64Url(a).length, 65);
  });

  it("réutilise sa signature pendant des heures, puis la renouvelle avant la fin", async () => {
    await notifier().add(device(await fakePhone()));
    const authorization = async () => {
      sent.length = 0;
      await notifier().send(MESSAGE);
      return sent[0].headers.Authorization;
    };
    const first = await authorization();
    clock += 2 * HOUR;
    assert.equal(await authorization(), first);
    clock += 10 * HOUR;
    assert.notEqual(await authorization(), first);
  });

  it("envoie une notification d'essai à l'activation, une seule fois", async () => {
    const phone = await fakePhone();
    const push = notifier();
    assert.equal(await push.add(device(phone)), 201);
    assert.match((await phone.decrypt(sent[0].body)).notification.title, /activées/);
    assert.equal(await push.add(device(phone)), 201);
    assert.equal(sent.length, 1);
    await push.send(MESSAGE);
    assert.equal(sent.length, 2, "un seul exemplaire du téléphone");
  });

  it("n'inscrit pas un téléphone dont l'essai est refusé", async () => {
    const phone = await fakePhone();
    const push = notifier();
    answers[phone.endpoint] = 403;
    assert.equal(await push.add(device(phone)), 403);
    answers[phone.endpoint] = new Error("coupure");
    assert.equal(await push.add(device(phone)), 0);
    sent.length = 0;
    await push.send(MESSAGE);
    assert.equal(sent.length, 0);
  });

  it("prévient les deux téléphones, même si le premier échoue", async () => {
    const [one, two] = [await fakePhone("un"), await fakePhone("deux")];
    const push = notifier();
    await push.add(device(one));
    await push.add(device(two, "Lea"));
    answers[one.endpoint] = new Error("coupure");
    sent.length = 0;
    await push.send(MESSAGE);
    assert.deepEqual(sent.map((r) => r.url), [one.endpoint, two.endpoint]);
    answers = {};
    sent.length = 0;
    await push.send(MESSAGE);
    assert.equal(sent.length, 2, "une panne passagère ne désinscrit personne");
  });

  for (const status of [404, 410]) {
    it(`oublie un téléphone qu'Apple ne connaît plus (${status})`, async () => {
      const phone = await fakePhone();
      const push = notifier();
      await push.add(device(phone));
      answers[phone.endpoint] = status;
      await push.send(MESSAGE);
      sent.length = 0;
      await push.send(MESSAGE);
      assert.equal(sent.length, 0);
    });
  }

  it("oublie, sans lui écrire, le téléphone d'une personne dont la clé a été retirée", async () => {
    const [kevin, lea] = [await fakePhone("kevin"), await fakePhone("lea")];
    const push = notifier();
    await push.add(device(kevin));
    await push.add(device(lea, "Lea"));
    names = ["Kevin"];
    sent.length = 0;
    await push.send(MESSAGE);
    assert.deepEqual(sent.map((r) => r.url), [kevin.endpoint]);
    names = ["Kevin", "Lea"];
    sent.length = 0;
    await push.send(MESSAGE);
    assert.equal(sent.length, 1);
  });

  it("efface l'adresse d'un téléphone qui coupe le réglage", async () => {
    const phone = await fakePhone();
    const push = notifier();
    await push.add(device(phone));
    await push.remove(phone.endpoint);
    sent.length = 0;
    await push.send(MESSAGE);
    assert.equal(sent.length, 0);
    assert.deepEqual(await push.devices(), []);
  });

  it("garde au plus 10 téléphones, les plus récents", async () => {
    const push = notifier();
    for (let i = 0; i < 12; i += 1) await push.add(device(await fakePhone(`t${i}`)));
    const kept = (await push.devices()).map((d) => d.endpoint.split("/").at(-1));
    assert.deepEqual(kept, ["t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9", "t10", "t11"]);
  });
});
