// 브라우저 알림(Web Push) 암호화와 서명
//
// 내용은 받는 브라우저만 풀 수 있게 암호화하고(RFC 8291), 우리 사이트가 보냈다는 서명(VAPID, RFC 8292)을 붙입니다.
import { base64Url } from "./keys.ts";

type Bytes = Uint8Array<ArrayBuffer>;
export type VapidKeys = { publicKey: string; privateKey: JsonWebKey };

const encoder = new TextEncoder();
const CONTACT = "https://jshs-us.github.io/jshs/";

function fromBase64Url(text: string): Bytes {
  return Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
}

function join(...parts: Uint8Array[]): Bytes {
  const result = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

async function hmac(key: Bytes, data: Bytes): Promise<Bytes> {
  const imported = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, data));
}

export async function createVapidKeys(): Promise<VapidKeys> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  return {
    publicKey: base64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))),
    privateKey: await crypto.subtle.exportKey("jwk", pair.privateKey),
  };
}

async function vapidHeader(endpoint: string, keys: VapidKeys): Promise<string> {
  const part = (value: unknown) => base64Url(encoder.encode(JSON.stringify(value)));
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${
    part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: CONTACT })
  }`;
  const key = await crypto.subtle.importKey("jwk", keys.privateKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, encoder.encode(unsigned));
  return `vapid t=${unsigned}.${base64Url(new Uint8Array(signature))}, k=${keys.publicKey}`;
}

async function encrypt(message: string, p256dh: string, auth: string): Promise<Bytes> {
  const receiver = fromBase64Url(p256dh);
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const sender = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const receiverKey = await crypto.subtle.importKey("raw", receiver, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: receiverKey }, pair.privateKey, 256));

  const one = new Uint8Array([1]);
  const input = await hmac(
    await hmac(fromBase64Url(auth), shared),
    join(encoder.encode("WebPush: info\0"), receiver, sender, one),
  );
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const root = await hmac(salt, input);
  const contentKey = (await hmac(root, join(encoder.encode("Content-Encoding: aes128gcm\0"), one))).slice(0, 16);
  const nonce = (await hmac(root, join(encoder.encode("Content-Encoding: nonce\0"), one))).slice(0, 12);

  const key = await crypto.subtle.importKey("raw", contentKey, "AES-GCM", false, ["encrypt"]);
  const body = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce },
    key,
    join(encoder.encode(message), new Uint8Array([2])),
  ));
  const recordSize = new Uint8Array([0, 0, 16, 0]); // 4096
  return join(salt, recordSize, new Uint8Array([sender.length]), sender, body);
}

export async function sendWebPush(
  device: { token: string; p256dh: string; auth: string },
  payload: Record<string, unknown>,
  keys: VapidKeys,
): Promise<Response> {
  return await fetch(device.token, {
    method: "POST",
    headers: {
      "Authorization": await vapidHeader(device.token, keys),
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      "TTL": "86400",
      "Urgency": "high",
    },
    body: await encrypt(JSON.stringify(payload), device.p256dh, device.auth),
    signal: AbortSignal.timeout(10000),
  });
}
