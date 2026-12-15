import { assert, assertEquals, assertNotEquals } from "@std/assert";
import { apnsSender } from "../_shared/push/apns.ts";
import { decode, encode, type PushPayload, utf8 } from "../_shared/push/common.ts";
import type { ChatRow, PushSubscriptionRow, Trigger } from "../_shared/types.ts";
import { createNotifier, HELD_FOR_QUIET, type NotifierDeps, type NotifyInput } from "./notify.ts";
import { duePlant, OWNER_ID, PLANT_ID } from "./testing.ts";

const now = new Date("2026-12-08T05:00:00Z");
const remindAt = "2026-12-08T09:00:00+00:00";
const message: ChatRow = {
  id: 130,
  role: "plant",
  plant_id: PLANT_ID,
  kind: "care_prompt",
  content: "I'm a little thirsty.",
  trigger: "mood_change",
  payload: {
    care_kind: "watered",
    actions: [{ id: "log_care" }, { id: "remind", remind_at: remindAt }],
  },
  created_at: now.toISOString(),
  dedupe_key: null,
  reply_to: null,
  based_on_reading_at: null,
  model: null,
  tokens_in: null,
  tokens_out: null,
  error: null,
};
const expected: PushPayload = {
  title: "Sparks",
  body: message.content,
  plant_id: PLANT_ID,
  message_id: 130,
  category: "CARE_PROMPT_REMIND",
  trigger: "mood_change",
  care_kind: "watered",
  remind_at: remindAt,
};
const awake = () => Promise.resolve(false);
const input = { message, plant: duePlant(), quietAtDelivery: awake };
type TestInput = Omit<NotifyInput, "quietAtDelivery"> & Partial<Pick<NotifyInput, "quietAtDelivery">>;

function device(id: number, overrides: Partial<PushSubscriptionRow> = {}): PushSubscriptionRow {
  return {
    id,
    owner_id: OWNER_ID,
    platform: "ios",
    token: id.toString(16).padStart(64, "0"),
    keys: {},
    created_at: now.toISOString(),
    last_seen_at: now.toISOString(),
    disabled_at: null,
    ...overrides,
  };
}

function setup(rows: PushSubscriptionRow[], values: Record<string, string> = {}) {
  const logs: Record<string, unknown>[] = [];
  const requests: Request[] = [];
  const owners: string[] = [];
  const touched: [number, Date][] = [];
  const disabled: [number, Date][] = [];
  const responses: (Response | Error)[] = [];
  const deps: NotifierDeps = {
    env: { get: (k) => values[k] },
    now,
    log: (e) => logs.push(e),
    store: {
      listPushSubscriptions: (owner) => {
        owners.push(owner);
        return Promise.resolve(rows);
      },
      disablePushSubscription: (id, at) => {
        disabled.push([id, at]);
        return Promise.resolve();
      },
      touchPushSubscription: (id, at) => {
        touched.push([id, at]);
        return Promise.resolve();
      },
    },
    fetchImpl: (url, init) => {
      requests.push(new Request(url, init));
      const response = responses.shift();
      if (response instanceof Error) return Promise.reject(response);
      return Promise.resolve(response ?? new Response(null, { status: 200 }));
    },
  };
  const notifier = createNotifier(deps);
  const notify = (i: TestInput) => notifier({ quietAtDelivery: awake, ...i });
  return { deps, notify, logs, requests, owners, touched, disabled, responses };
}

async function credentials() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return {
    verify: pair.publicKey,
    ios: {
      APNS_KEY_ID: "test-key",
      APNS_TEAM_ID: "test-team",
      APNS_PRIVATE_KEY: `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`,
    },
    web: {
      VAPID_PUBLIC_KEY: encode(raw),
      VAPID_PRIVATE_KEY: jwk.d!,
      VAPID_SUBJECT: "mailto:olvar@example.org",
    },
  };
}

async function verifyJwt(token: string, key: CryptoKey) {
  assert(/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token));
  const [header, claims, signature] = token.split(".");
  assertEquals(decode(signature).length, 64);
  assert(
    await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      decode(signature),
      utf8.encode(`${header}.${claims}`),
    ),
  );
  const parse = (s: string) => JSON.parse(new TextDecoder().decode(decode(s)));
  return { header: parse(header), claims: parse(claims) };
}

Deno.test("APNs sandbox: signed token, passive care alert, owner and active subscription only", async () => {
  const { ios, verify } = await credentials();
  const s = setup([device(1), device(2, { owner_id: "other" }), device(3, { disabled_at: now.toISOString() })], {
    ...ios,
    APNS_ENV: "sandbox",
    APNS_TOPIC: "app.test",
  });
  const before = Math.floor(Date.now() / 1000);
  assertEquals(await s.notify({ message, plant: duePlant({ show_on_lock_screen: false }) }), 1);
  assertEquals(s.owners, [OWNER_ID]);
  assertEquals(s.touched, [[1, now]]);
  assertEquals(s.requests.length, 1);
  const [req] = s.requests;
  assertEquals(req.url, `https://api.sandbox.push.apple.com/3/device/${device(1).token}`);
  assertEquals(req.method, "POST");
  assertEquals(req.redirect, "error");
  assertEquals(req.headers.get("apns-topic"), "app.test");
  assertEquals(req.headers.get("apns-push-type"), "alert");
  assertEquals(req.headers.get("apns-priority"), "10");
  const [scheme, token] = req.headers.get("authorization")!.split(" ");
  assertEquals(scheme, "bearer");
  const { header, claims } = await verifyJwt(token, verify);
  assertEquals(header, { alg: "ES256", kid: "test-key" });
  assertEquals(claims.iss, "test-team");
  assert(claims.iat >= before && claims.iat <= Math.floor(Date.now() / 1000));
  assertEquals(await req.json(), {
    ...expected,
    aps: {
      alert: { title: "Sparks", body: message.content },
      category: "CARE_PROMPT_REMIND",
      sound: "default",
      "thread-id": PLANT_ID,
      "interruption-level": "passive",
    },
  });
});

Deno.test("APNs defaults, concurrent reuse and 50 minute token refresh across ticks", async () => {
  const { ios } = await credentials();
  const s = setup([], ios);
  let time = now.getTime();
  const send = () => apnsSender(s.deps.env, s.deps.fetchImpl, () => time)!(device(1), expected, true);
  await Promise.all([send(), send()]);
  time += 50 * 60_000 - 1;
  await send();
  time++;
  await send();
  const [a, b, c, d] = s.requests.map((r) => r.headers.get("authorization"));
  assertEquals(a, b);
  assertEquals(a, c);
  assertNotEquals(a, d);
  assertEquals(s.requests[0].url, `https://api.push.apple.com/3/device/${device(1).token}`);
  assertEquals(s.requests[0].headers.get("apns-topic"), "app.olvar.dashboard");
  assertEquals((await s.requests[0].json()).aps["interruption-level"], "active");
});

Deno.test("settings gate every trigger before lookup, including care cards in morning summaries", async () => {
  const { ios } = await credentials();
  const s = setup([device(1)], ios);
  const cases: [Trigger[], "notify_care" | "notify_morning" | "notify_weekly_insight"][] = [
    [["mood_change", "reminder"], "notify_care"],
    [["welcome", "check_in", "summary"], "notify_morning"],
    [["insight"], "notify_weekly_insight"],
  ];
  for (const [triggers, setting] of cases) {
    for (const trigger of triggers) {
      const row = { ...message, trigger };
      assertEquals(await s.notify({ plant: duePlant({ [setting]: false }), message: row }), 0);
      const plant = duePlant({
        notify_care: false,
        notify_morning: false,
        notify_weekly_insight: false,
        [setting]: true,
      });
      assertEquals(await s.notify({ plant, message: row }), 1);
    }
  }
  for (const trigger of ["reply", "care_thanks", null] as const) {
    assertEquals(await s.notify({ ...input, message: { ...message, trigger } }), 0);
  }
  assertEquals(s.owners.length, 6);
  assertEquals(s.requests.length, 6);
  assertEquals(s.logs, [{ event: "notify_skipped", platform: "web", reason: "missing_secrets" }]);
});

Deno.test("text messages omit card fields, preserve 178 characters and truncate longer Unicode text", async () => {
  const s = setup([device(1)], (await credentials()).ios);
  for (const length of [178, 179]) {
    const content = "🌿".repeat(length);
    await s.notify({ ...input, message: { ...message, kind: "text", content } });
    const body = await s.requests.pop()!.json();
    assertEquals(body.category, "MESSAGE");
    assertEquals(body.aps.category, "MESSAGE");
    assert(!("care_kind" in body || "remind_at" in body));
    assertEquals(body.body, length === 178 ? content : "🌿".repeat(175) + "...");
    assertEquals(body.aps.alert.body, body.body);
  }
  const payload = { care_kind: "watered", actions: [{ id: "log_care" }] };
  await s.notify({ ...input, message: { ...message, trigger: "reminder", payload } });
  assert(!("remind_at" in await s.requests[0].json()));
});

async function browser() {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const row = device(9, {
    platform: "web",
    token: "https://updates.push.services.mozilla.com/wpush/v2/test",
    keys: { p256dh: encode(raw), auth: encode(auth) },
  });

  async function hmac(key: Uint8Array<ArrayBuffer>, bytes: Uint8Array<ArrayBuffer>) {
    const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return new Uint8Array(await crypto.subtle.sign("HMAC", k, bytes));
  }

  async function decrypt(bytes: Uint8Array<ArrayBuffer>) {
    assertEquals(new DataView(bytes.buffer).getUint32(16), 4096);
    assertEquals(bytes[20], 65);
    const sender = bytes.slice(21, 86);
    const publicKey = await crypto.subtle.importKey("raw", sender, { name: "ECDH", namedCurve: "P-256" }, false, []);
    const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: publicKey }, pair.privateKey, 256);
    const prkKey = await hmac(auth, new Uint8Array(shared));
    const ikm = await hmac(prkKey, new Uint8Array([...utf8.encode("WebPush: info"), 0, ...raw, ...sender, 1]));
    const prk = await hmac(bytes.slice(0, 16), ikm);
    const cek = await hmac(prk, utf8.encode("Content-Encoding: aes128gcm\x00\x01"));
    const nonce = await hmac(prk, utf8.encode("Content-Encoding: nonce\x00\x01"));
    const key = await crypto.subtle.importKey("raw", cek.slice(0, 16), "AES-GCM", false, ["decrypt"]);
    const clear = await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce.slice(0, 12) }, key, bytes.slice(86));
    const plain = new Uint8Array(clear);
    assertEquals(plain.at(-1), 2);
    return JSON.parse(new TextDecoder().decode(plain.slice(0, -1)));
  }
  return { row, decrypt };
}

Deno.test("Web Push: verify VAPID and decrypt aes128gcm with the subscriber private key", async () => {
  const { web, verify } = await credentials();
  const { row, decrypt } = await browser();
  const s = setup([row], web);
  s.responses.push(new Response(null, { status: 201 }));
  assertEquals(await s.notify(input), 1);
  assertEquals(s.touched, [[row.id, now]]);
  const [req] = s.requests;
  assertEquals(req.url, row.token);
  assertEquals(req.redirect, "error");
  assertEquals(req.method, "POST");
  assertEquals(req.headers.get("content-encoding"), "aes128gcm");
  assertEquals(req.headers.get("content-type"), "application/octet-stream");
  assertEquals(req.headers.get("ttl"), "86400");
  assertEquals(req.headers.get("urgency"), "high");
  const match = /^vapid t=([\w.-]+), k=([\w-]+)$/.exec(req.headers.get("authorization")!);
  assert(match);
  assertEquals(match[2], web.VAPID_PUBLIC_KEY);
  const { header, claims } = await verifyJwt(match[1], verify);
  assertEquals(header, { typ: "JWT", alg: "ES256" });
  assertEquals(claims.aud, new URL(row.token).origin);
  assertEquals(claims.sub, web.VAPID_SUBJECT);
  const remaining = claims.exp - Date.now() / 1000;
  assert(remaining > 0 && remaining <= 86400);
  const bytes = new Uint8Array(await req.arrayBuffer());
  assertNotEquals(encode(bytes.slice(21, 86)), web.VAPID_PUBLIC_KEY);
  assertEquals(await decrypt(bytes), expected);

  assertEquals(await s.notify({ ...input, message: { ...message, kind: "text" } }), 1);
  const next = new Uint8Array(await s.requests[1].arrayBuffer());
  assertEquals(s.requests[1].headers.get("urgency"), "normal");
  assertNotEquals(next.slice(0, 16), bytes.slice(0, 16));
  assertNotEquals(next.slice(21, 86), bytes.slice(21, 86));
  assertEquals((await decrypt(next)).category, "MESSAGE");
});

Deno.test("only a remind action with its own time enables Remind me later", async () => {
  const s = setup([device(1)], (await credentials()).ios);
  const actions = [{ id: "log_care", remind_at: remindAt }, { id: "remind" }];
  const payload = { care_kind: "moved", actions };
  assertEquals(await s.notify({ ...input, message: { ...message, payload } }), 1);
  const logOnly = await s.requests[0].json();
  assertEquals(logOnly.aps.category, "CARE_PROMPT");
  assertEquals(logOnly.care_kind, "moved");
  assert(!("remind_at" in logOnly));

  const later = "2026-12-09T03:00:00Z";
  actions.push({ id: "remind", remind_at: later });
  assertEquals(await s.notify({ ...input, message: { ...message, payload } }), 1);
  const withReminder = await s.requests[1].json();
  assertEquals(withReminder.aps.category, "CARE_PROMPT_REMIND");
  assertEquals(withReminder.category, "CARE_PROMPT_REMIND");
  assertEquals(withReminder.care_kind, "moved");
  assertEquals(withReminder.remind_at, later);
});

Deno.test("care prompt without a remind time uses CARE_PROMPT on both channels with high Web Push urgency", async () => {
  const { row, decrypt } = await browser();
  const { ios, web } = await credentials();
  const s = setup([device(1), row], { ...ios, ...web });
  const logOnly = { ...message, payload: { care_kind: "watered", actions: [{ id: "log_care" }, { id: "remind" }] } };
  assertEquals(await s.notify({ ...input, message: logOnly }), 2);
  const apple = s.requests.find((r) => r.url.startsWith("https://api.push.apple.com/"))!;
  const browserRequest = s.requests.find((r) => r.url === row.token)!;
  const { aps, ...custom } = await apple.json();
  assertEquals(aps.category, "CARE_PROMPT");
  const { remind_at: _, ...withoutRemind } = expected;
  assertEquals(custom, { ...withoutRemind, category: "CARE_PROMPT" });
  assertEquals(browserRequest.headers.get("urgency"), "high");
  const delivered = await decrypt(new Uint8Array(await browserRequest.arrayBuffer()));
  assertEquals(delivered.category, "CARE_PROMPT");
  assertEquals("remind_at" in delivered, false);
  assertEquals(delivered, custom);
});

Deno.test("Web Push disables only 404/410, rejects invalid keys and untrusted destinations before fetch", async () => {
  const { row } = await browser();
  const s = setup([row], (await credentials()).web);
  for (const status of [404, 410, 403, 429, 503]) {
    s.responses.push(new Response(null, { status }));
    assertEquals(await s.notify(input), 0);
  }
  assertEquals(s.disabled, [[row.id, now], [row.id, now]]);
  assertEquals(s.touched, []);
  for (
    const token of ["https://localhost/test", "https://fcm.googleapis.com.example.org/a", "http://fcm.googleapis.com/a"]
  ) {
    row.token = token;
    assertEquals(await s.notify(input), 0);
  }
  row.token = "https://fcm.googleapis.com/fcm/send/test";
  row.keys.auth = "invalid";
  assertEquals(await s.notify(input), 0);
  assertEquals(s.requests.length, 5);
});

Deno.test("APNs disables expired subscriptions, isolates transient failures and redacts logs", async () => {
  const { ios } = await credentials();
  const s = setup([device(1)], ios);
  s.responses.push(
    new Response(null, { status: 410 }),
    Response.json({ reason: "BadDeviceToken" }, { status: 400 }),
    Response.json({ reason: "Unregistered" }, { status: 400 }),
    Response.json({ reason: "ExpiredProviderToken" }, { status: 403 }),
    new Response("busy", { status: 503 }),
    new Error(device(1).token),
  );
  for (let i = 0; i < 6; i++) assertEquals(await s.notify(input), 0);
  assertEquals(s.disabled, Array(3).fill([1, now]));
  assertEquals(s.touched, []);
  assertEquals(s.logs.filter((e) => e.event === "push_failed").length, 3);
  const logs = JSON.stringify(s.logs);
  for (const secret of [device(1).token, message.content, ios.APNS_PRIVATE_KEY]) assert(!logs.includes(secret));
});

Deno.test("mixed recipients count both channels and receive the same notification data", async () => {
  const { row, decrypt } = await browser();
  const { ios } = await credentials();
  const { web } = await credentials();
  const s = setup([device(1), row], { ...ios, ...web });
  assertEquals(await s.notify(input), 2);
  assertEquals(s.logs, []);
  assertEquals(s.touched.map(([id]) => id).sort(), [1, row.id]);
  const apple = s.requests.find((r) => r.url.startsWith("https://api.push.apple.com/"))!;
  const browserRequest = s.requests.find((r) => r.url === row.token)!;
  const { aps, ...custom } = await apple.json();
  assertEquals(aps.category, "CARE_PROMPT_REMIND");
  assertEquals(custom, await decrypt(new Uint8Array(await browserRequest.arrayBuffer())));
});

Deno.test("one broken channel, fetch or store operation cannot undo a successful delivery", async () => {
  const { web, ios } = await credentials();
  const { row } = await browser();
  const s = setup([row, device(1), device(2)], { ...web, ...ios, VAPID_PRIVATE_KEY: "invalid!" });
  s.responses.push(new Error("network unavailable"), new Response(null, { status: 200 }));
  s.deps.store.touchPushSubscription = () => Promise.reject(new Error("touch failed"));
  assertEquals(await s.notify(input), 1);
  assertEquals(s.requests.length, 2);
  assert(s.logs.some((e) => e.event === "push_touch_failed"));
  s.deps.store.listPushSubscriptions = () => Promise.reject(new Error("lookup failed"));
  assertEquals(await s.notify(input), 0);
  assertEquals(s.logs.at(-1)?.event, "notify_failed");
});

Deno.test("unconfigured channels log once each per tick and skip subscription reads", async () => {
  const s = setup([device(1)], { APNS_TEAM_ID: "partial", VAPID_PUBLIC_KEY: "partial" });
  assertEquals(await s.notify(input), 0);
  assertEquals(await s.notify(input), 0);
  assertEquals(s.logs.map((e) => e.platform), ["ios", "web"]);
  assertEquals(await createNotifier(s.deps)(input), 0);
  assertEquals(s.logs.map((e) => e.platform), ["ios", "web", "ios", "web"]);
  assertEquals(s.owners, []);
  assertEquals(s.requests, []);
});

Deno.test("quiet hours that begin during the subscription lookup hold the push before the first batch", async () => {
  const { ios } = await credentials();
  const order: string[] = [];
  const s = setup([device(1), device(2)], ios);
  const list = s.deps.store.listPushSubscriptions;
  s.deps.store.listPushSubscriptions = async (owner) => {
    const rows = await list(owner);
    order.push("lookup");
    return rows;
  };
  const quietAtDelivery = () => {
    order.push("quiet check");
    return Promise.resolve(true);
  };
  assertEquals(await createNotifier(s.deps)({ ...input, quietAtDelivery }), HELD_FOR_QUIET);
  assertEquals(order, ["lookup", "quiet check"]);
  assertEquals([s.requests, s.touched], [[], []]);
  assert(s.logs.some((e) => e.event === "push_held_for_quiet" && e.message_id === message.id));
});

Deno.test("the delivery quiet check is skipped when nobody can receive the push", async () => {
  const { ios } = await credentials();
  const s = setup([device(1, { disabled_at: now.toISOString() })], ios);
  let checked = false;
  const quietAtDelivery = () => {
    checked = true;
    return Promise.resolve(true);
  };
  assertEquals(await createNotifier(s.deps)({ ...input, quietAtDelivery }), 0);
  assertEquals(checked, false);
});
