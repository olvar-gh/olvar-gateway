import {
  decode,
  encode,
  isCarePromptCategory,
  jwt,
  type PushEnv,
  type PushSender,
  signingCurve,
  utf8,
} from "./common.ts";

function pushEndpoint(token: string): URL {
  const url = new URL(token);
  const host = url.hostname;
  const known = host === "fcm.googleapis.com" || host === "android.googleapis.com" ||
    host.endsWith(".push.services.mozilla.com") || host.endsWith(".push.apple.com") ||
    host.endsWith(".notify.windows.com");
  if (!known || url.protocol !== "https:" || url.port || url.username || url.password || url.hash) {
    throw new Error("Unsupported push endpoint");
  }
  return url;
}

async function hkdf(secret: ArrayBuffer, salt: Uint8Array<ArrayBuffer>, info: Uint8Array<ArrayBuffer>, bits: number) {
  const key = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  return crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bits);
}

async function encrypt(keys: Record<string, string>, json: string) {
  const ua = decode(keys.p256dh);
  const auth = decode(keys.auth);
  if (ua.length !== 65 || ua[0] !== 4 || auth.length !== 16) throw new Error("Invalid push keys");
  const curve = { name: "ECDH", namedCurve: "P-256" };
  const receiver = await crypto.subtle.importKey("raw", ua, curve, false, []);
  const sender = await crypto.subtle.generateKey(curve, false, ["deriveBits"]);
  const ephemeral = new Uint8Array(await crypto.subtle.exportKey("raw", sender.publicKey));
  const secret = await crypto.subtle.deriveBits({ name: "ECDH", public: receiver }, sender.privateKey, 256);
  const info = new Uint8Array([...utf8.encode("WebPush: info\0"), ...ua, ...ephemeral]);
  const ikm = await hkdf(secret, auth, info, 256);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, utf8.encode("Content-Encoding: aes128gcm\0"), 128);
  const nonce = await hkdf(ikm, salt, utf8.encode("Content-Encoding: nonce\0"), 96);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);

  const plain = utf8.encode(json + "\x02");
  if (plain.length + 16 + 86 > 4096) throw new Error("Push payload too large");
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, plain);
  return new Uint8Array([...salt, 0, 0, 16, 0, ephemeral.length, ...ephemeral, ...new Uint8Array(encrypted)]);
}

function signingKey(publicKey: string, privateKey: string) {
  const point = decode(publicKey);
  if (point.length !== 65 || point[0] !== 4) throw new Error("Invalid VAPID public key");
  const jwk = {
    kty: "EC",
    crv: "P-256",
    x: encode(point.slice(1, 33)),
    y: encode(point.slice(33)),
    d: encode(decode(privateKey)),
  };
  return crypto.subtle.importKey("jwk", jwk, signingCurve, false, ["sign"]);
}

export function webSender(env: PushEnv, send = fetch): PushSender | undefined {
  const publicKey = env.get("VAPID_PUBLIC_KEY")?.trim().replace(/=+$/, "");
  const privateKey = env.get("VAPID_PRIVATE_KEY")?.trim();
  const subject = env.get("VAPID_SUBJECT")?.trim();
  if (!publicKey || !privateKey || !subject) return;
  let key: Promise<CryptoKey> | undefined;
  return async ({ token, keys }, payload) => {
    const url = pushEndpoint(token);
    if (!["mailto:", "https:"].includes(new URL(subject).protocol)) throw new Error("Invalid VAPID subject");
    key ??= signingKey(publicKey, privateKey);
    const signed = await jwt(await key, { typ: "JWT" }, {
      aud: url.origin,
      exp: Math.floor(Date.now() / 1000) + 12 * 3600,
      sub: subject,
    });
    const response = await send(url.href, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: {
        authorization: `vapid t=${signed}, k=${publicKey}`,
        "content-type": "application/octet-stream",
        "content-encoding": "aes128gcm",
        TTL: "86400",
        Urgency: isCarePromptCategory(payload.category) ? "high" : "normal",
      },
      body: await encrypt(keys, JSON.stringify(payload)),
    });
    await response.body?.cancel();
    const { status } = response;
    return { status, outcome: response.ok ? "sent" : status === 404 || status === 410 ? "disable" : "failed" };
  };
}
