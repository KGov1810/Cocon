import { concat, fromBase64Url, hkdf, toBase64Url } from "../../src/push.js";

const P256 = { name: "ECDH", namedCurve: "P-256" };
const text = (value) => new TextEncoder().encode(value);
const readJson = (bytes) => JSON.parse(new TextDecoder().decode(bytes));

export async function fakePhone(id = "telephone") {
  const pair = await crypto.subtle.generateKey(P256, true, ["deriveBits"]);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const endpoint = `https://web.push.apple.com/${id}`;

  async function decrypt(body) {
    const salt = body.slice(0, 16);
    const sender = body.slice(21, 86);
    const senderKey = await crypto.subtle.importKey("raw", sender, P256, false, []);
    const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: senderKey }, pair.privateKey, 256));
    const secret = await hkdf(auth, shared, concat(text("WebPush: info\0"), publicKey, sender), 32);
    const key = await crypto.subtle.importKey("raw", await hkdf(salt, secret, text("Content-Encoding: aes128gcm\0"), 16), "AES-GCM", false, ["decrypt"]);
    const iv = await hkdf(salt, secret, text("Content-Encoding: nonce\0"), 12);
    const padded = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, body.slice(86)));
    if (padded.at(-1) !== 2) throw new Error("fin de message invalide");
    return readJson(padded.slice(0, -1));
  }

  async function readToken(authorization, serverKey) {
    const [, jwt, k] = authorization.match(/^vapid t=([\w.-]+), k=([\w-]+)$/);
    if (k !== serverKey) throw new Error("clé publique différente de celle de l'abonnement");
    const [header, claims, signature] = jwt.split(".");
    const verifyKey = await crypto.subtle.importKey("raw", fromBase64Url(k), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, verifyKey, fromBase64Url(signature), text(`${header}.${claims}`));
    if (!valid) throw new Error("signature invalide");
    return { header: readJson(fromBase64Url(header)), claims: readJson(fromBase64Url(claims)) };
  }

  return {
    endpoint,
    subscription: { endpoint, expirationTime: null, keys: { p256dh: toBase64Url(publicKey), auth: toBase64Url(auth) } },
    decrypt,
    readToken,
  };
}
