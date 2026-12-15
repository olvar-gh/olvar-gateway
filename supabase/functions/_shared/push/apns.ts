import { decode, jwt, type PushEnv, type PushSender, signingCurve } from "./common.ts";

let cached: { keyId: string; teamId: string; pem: string; issued: number; token: Promise<string> } | undefined;

async function sign(keyId: string, teamId: string, pem: string, issued: number) {
  const der = pem.replaceAll("\\n", "\n").replace("-----BEGIN PRIVATE KEY-----", "")
    .replace("-----END PRIVATE KEY-----", "").replace(/\s/g, "");
  const key = await crypto.subtle.importKey("pkcs8", decode(der), signingCurve, false, ["sign"]);
  return jwt(key, { kid: keyId }, { iss: teamId, iat: issued });
}

function providerToken(keyId: string, teamId: string, pem: string, issued: number) {
  if (
    cached && cached.keyId === keyId && cached.teamId === teamId && cached.pem === pem &&
    issued >= cached.issued && issued - cached.issued < 50 * 60
  ) return cached.token;

  const token = sign(keyId, teamId, pem, issued).catch((error) => {
    if (cached?.token === token) cached = undefined;
    throw error;
  });
  cached = { keyId, teamId, pem, issued, token };
  return token;
}

let client: Deno.HttpClient | undefined;
const post: typeof fetch = (url, init) => {
  if (typeof Deno.createHttpClient !== "function") return fetch(url, init);
  client ??= Deno.createHttpClient({ http1: false, http2: true });
  return fetch(url, { ...init, client });
};

export function apnsSender(env: PushEnv, send = post, clock = Date.now): PushSender | undefined {
  const keyId = env.get("APNS_KEY_ID")?.trim();
  const teamId = env.get("APNS_TEAM_ID")?.trim();
  const pem = env.get("APNS_PRIVATE_KEY")?.trim();
  if (!keyId || !teamId || !pem) return;
  const topic = env.get("APNS_TOPIC")?.trim() || "app.olvar.dashboard";
  const mode = env.get("APNS_ENV")?.trim() || "production";
  const host = mode === "sandbox" ? "api.sandbox.push.apple.com" : "api.push.apple.com";

  return async ({ token }, payload, showOnLockScreen) => {
    if (mode !== "production" && mode !== "sandbox") throw new Error("Invalid APNS_ENV");
    const bearer = await providerToken(keyId, teamId, pem, Math.floor(clock() / 1000));
    const response = await send(`https://${host}/3/device/${token}`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: {
        authorization: `bearer ${bearer}`,
        "content-type": "application/json",
        "apns-topic": topic,
        "apns-push-type": "alert",
        "apns-priority": "10",
      },
      body: JSON.stringify({
        aps: {
          alert: { title: payload.title, body: payload.body },
          sound: "default",
          "thread-id": payload.plant_id,
          category: payload.category,
          "interruption-level": showOnLockScreen ? "active" : "passive",
        },
        ...payload,
      }),
    });
    const { status } = response;
    if (response.ok || status === 410) {
      await response.body?.cancel();
      return { status, outcome: response.ok ? "sent" : "disable" };
    }
    const error = await response.json().catch(() => null);
    const expired = error?.reason === "BadDeviceToken" || error?.reason === "Unregistered";
    return { status, outcome: expired ? "disable" : "failed" };
  };
}
