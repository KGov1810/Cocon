import { CommandError } from "./errors.js";

const MAX_DEVICES = 10;
const MAX_ENDPOINT_LENGTH = 500;
const SEND_TIMEOUT_MS = 10_000;
const TOKEN_LIFETIME_S = 12 * 3600;
const TOKEN_MARGIN_S = 3600;
const RECORD_SIZE = 4096;

const DEVICES_KEY = "push:devices";
const SIGNING_KEY = "push:key";
const TOKEN_KEY = "push:token";

const ECDH = { name: "ECDH", namedCurve: "P-256" };
const ECDSA = { name: "ECDSA", namedCurve: "P-256" };

const WELCOME = {
  title: "Notifications activées",
  body: "Cocon vous préviendra 2 min avant la fin d'une aération.",
  ttl: 600,
};

const encode = (text) => new TextEncoder().encode(text);

export function concat(...parts) {
  const joined = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

export const toBase64Url = (bytes) =>
  btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

export const fromBase64Url = (text) =>
  Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));

export async function hkdf(salt, secret, info, length) {
  const key = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8));
}

export async function encryptMessage(plaintext, { p256dh, auth }, { serverKeys, salt } = {}) {
  const keys = serverKeys ?? (await crypto.subtle.generateKey(ECDH, true, ["deriveBits"]));
  const nonceSalt = salt ?? crypto.getRandomValues(new Uint8Array(16));
  const phonePublic = fromBase64Url(p256dh);
  const serverPublic = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey));
  const phoneKey = await crypto.subtle.importKey("raw", phonePublic, ECDH, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: phoneKey }, keys.privateKey, 256));
  const secret = await hkdf(fromBase64Url(auth), shared, concat(encode("WebPush: info\0"), phonePublic, serverPublic), 32);
  const contentKey = await hkdf(nonceSalt, secret, encode("Content-Encoding: aes128gcm\0"), 16);
  const iv = await hkdf(nonceSalt, secret, encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", contentKey, "AES-GCM", false, ["encrypt"]);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aes, concat(plaintext, [2])));
  const recordSize = new Uint8Array(4);
  new DataView(recordSize.buffer).setUint32(0, RECORD_SIZE);
  return concat(nonceSalt, recordSize, [serverPublic.length], serverPublic, sealed);
}

export function readSubscription(body) {
  const endpoint = body?.endpoint;
  const { p256dh, auth } = body?.keys ?? {};
  const url = typeof endpoint === "string" && endpoint.length <= MAX_ENDPOINT_LENGTH && URL.canParse(endpoint) ? new URL(endpoint) : null;
  const fromApple = url?.protocol === "https:" && url.host.endsWith(".push.apple.com");
  if (!fromApple || !/^[\w-]{87}$/.test(p256dh) || !/^[\w-]{22}$/.test(auth)) {
    throw new CommandError("INVALID_VALUE", "Ce téléphone n'a pas donné d'adresse de notification valide.");
  }
  return { endpoint, p256dh, auth };
}

export class Notifier {
  constructor(storage, { names, fetchImpl = (...args) => fetch(...args), now = Date.now }) {
    this.storage = storage;
    this.names = names;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.signingKey = null;
  }

  async devices() {
    return (await this.storage.get(DEVICES_KEY)) ?? [];
  }

  async publicKey() {
    return (await this.loadSigningKey()).publicKey;
  }

  async add(device) {
    const known = (await this.devices()).some(({ endpoint }) => endpoint === device.endpoint);
    if (!known) {
      const status = await this.deliver(device, WELCOME);
      if (status !== 201) return status;
    }
    const others = (await this.devices()).filter(({ endpoint }) => endpoint !== device.endpoint);
    await this.storage.put(DEVICES_KEY, [...others, device].slice(-MAX_DEVICES));
    return 201;
  }

  async remove(...endpoints) {
    const kept = (await this.devices()).filter(({ endpoint }) => !endpoints.includes(endpoint));
    await this.storage.put(DEVICES_KEY, kept);
  }

  async send(message) {
    const names = this.names();
    const gone = [];
    for (const device of await this.devices()) {
      const status = names.includes(device.name) ? await this.deliver(device, message) : 410;
      console.log("Notification", device.name, message.title, status);
      if (status === 404 || status === 410) gone.push(device.endpoint);
    }
    if (gone.length) await this.remove(...gone);
  }

  async deliver(device, { title, body, ttl }) {
    try {
      const notification = { title, body, lang: "fr", navigate: `${device.origin}/` };
      const response = await this.fetchImpl(device.endpoint, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        headers: {
          TTL: String(ttl),
          Urgency: "high",
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
          Authorization: await this.authorization(new URL(device.endpoint).origin, device.origin),
        },
        body: await encryptMessage(encode(JSON.stringify({ web_push: 8030, notification })), device),
      });
      if (response.status !== 201) console.error("Notification refusée", response.status, (await response.text()).slice(0, 200));
      return response.status;
    } catch (err) {
      console.error("Notification impossible", err?.name, err?.message);
      return 0;
    }
  }

  async authorization(audience, subject) {
    const { privateKey, publicKey } = await this.loadSigningKey();
    const now = Math.floor(this.now() / 1000);
    let token = await this.storage.get(TOKEN_KEY);
    if (token?.audience !== audience || token.subject !== subject || token.expiresAt - now < TOKEN_MARGIN_S) {
      const expiresAt = now + TOKEN_LIFETIME_S;
      const part = (value) => toBase64Url(encode(JSON.stringify(value)));
      const signed = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: audience, exp: expiresAt, sub: subject })}`;
      const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, encode(signed));
      token = { audience, subject, expiresAt, jwt: `${signed}.${toBase64Url(new Uint8Array(signature))}` };
      await this.storage.put(TOKEN_KEY, token);
    }
    return `vapid t=${token.jwt}, k=${publicKey}`;
  }

  loadSigningKey() {
    this.signingKey ??= this.readSigningKey().catch((err) => {
      this.signingKey = null;
      throw err;
    });
    return this.signingKey;
  }

  async readSigningKey() {
    let jwk = await this.storage.get(SIGNING_KEY);
    if (!jwk) {
      const pair = await crypto.subtle.generateKey(ECDSA, true, ["sign", "verify"]);
      const { kty, crv, x, y, d } = await crypto.subtle.exportKey("jwk", pair.privateKey);
      jwk = { kty, crv, x, y, d };
      await this.storage.put(SIGNING_KEY, jwk);
    }
    return {
      privateKey: await crypto.subtle.importKey("jwk", jwk, ECDSA, false, ["sign"]),
      publicKey: toBase64Url(concat([4], fromBase64Url(jwk.x), fromBase64Url(jwk.y))),
    };
  }
}
