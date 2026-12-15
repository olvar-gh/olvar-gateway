import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import type { Prompt } from "../_shared/anthropic.ts";
import { careEventLabel, careLoggedContent } from "../_shared/care.ts";
import { CORS, withErrorBoundary } from "../_shared/http.ts";
import { type CareLogArgs, type ReminderArgs, StoreError } from "../_shared/store.ts";
import type { CareLogResult, CareOverview, ChatRow, NewPlantMessage, Reminder } from "../_shared/types.ts";
import { createHandler, type Deps, type Store } from "./handler.ts";

const PLANT = "aaaaaaaa-0000-4000-8000-000000000001";
const OWNER = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-12-08T09:05:00.000Z";
const KEY = "6f1c2b7e-1d2a-4c55-9d1e-7b1f0c9b2a10";
const LOG = { plant_id: PLANT, kinds: ["watered"] };
const REMIND = { plant_id: PLANT, source_message_id: 118, remind_at: "2026-12-10T09:05:00Z" };

const overview: CareOverview = {
  plant_id: PLANT,
  timezone: "Asia/Seoul",
  today: "2026-12-08",
  streak_days: 14,
  streak_since: "2026-11-25",
  week: [],
  last_event: null,
  next_water_at: "2026-12-11T09:05:00Z",
  next_water_hint: "In about 3 days",
  upcoming: [],
  counts_30d: { watered: 4, misted: 1, fertilised: 0, moved: 0, repotted: 0 },
  last_by_kind: { watered: NOW, misted: null, fertilised: null, moved: null, repotted: null },
};

function row(id: number, r: Partial<ChatRow>): ChatRow {
  return {
    id,
    plant_id: PLANT,
    role: "event",
    kind: "event",
    payload: {},
    trigger: null,
    dedupe_key: null,
    content: "",
    created_at: NOW,
    based_on_reading_at: null,
    reply_to: null,
    model: null,
    tokens_in: null,
    tokens_out: null,
    error: null,
    ...r,
  };
}

class FakeStore implements Store {
  logs: CareLogArgs[] = [];
  reminders: ReminderArgs[] = [];
  replies: ChatRow[] = [];
  requests = new Map<string, CareLogResult>();
  contextLoads = 0;
  failure?: StoreError;

  careLogApply(args: CareLogArgs): Promise<CareLogResult> {
    this.logs.push(args);
    if (this.failure) throw this.failure;
    const key = args.idempotencyKey;
    const prior = key && this.requests.get(key);
    if (prior) return Promise.resolve({ ...structuredClone(prior), replayed: true });

    const { kinds } = args;
    const occurred_at = args.occurredAt ?? NOW;
    const events = kinds.map((kind, i) => ({
      id: 41 + i,
      plant_id: args.plantId,
      kind,
      occurred_at,
      note: args.note ?? null,
      source: args.source ?? "quick_action",
      source_message_id: args.sourceMessageId ?? null,
      created_at: NOW,
    }));
    const payload = { kinds, occurred_at, event_ids: events.map((e) => e.id) };
    const label = careEventLabel(kinds, new Date(occurred_at), overview.timezone);
    const messages = [row(121, { content: label, payload: { ...payload, label } })];
    if (args.sourceMessageId) {
      messages.push(row(122, {
        role: "user",
        kind: "care_logged",
        content: careLoggedContent(kinds),
        payload: { ...payload, source_message_id: args.sourceMessageId },
      }));
    }
    const result = { events, messages, replayed: false };
    if (key) this.requests.set(key, structuredClone(result));
    return Promise.resolve(result);
  }

  reminderSet(args: ReminderArgs): Promise<Reminder> {
    this.reminders.push(args);
    if (this.failure) throw this.failure;
    return Promise.resolve({
      id: this.reminders.length,
      plant_id: args.plantId,
      source_message_id: args.sourceMessageId,
      kind: args.kind ?? "watered",
      due_at: args.dueAt,
      created_at: NOW,
      sent_at: null,
      sent_message_id: null,
      cancelled_at: null,
    });
  }

  getCareOverview() {
    return Promise.resolve(overview);
  }

  loadPlantContext() {
    this.contextLoads++;
    return Promise.resolve({
      nickname: "Sparks",
      timezone: overview.timezone,
      location: null,
      commonName: "Peace lily",
      scientificName: "Spathiphyllum wallisii",
      careNotes: "",
      thresholds: {},
      status: null,
      latest: { recorded_at: NOW, temperature_c: 21, humidity_pct: 55, lux: 900, soil_pct: 38 },
      hourly: [],
      daily: [],
      care: overview,
    });
  }

  insertPlantMessage(r: NewPlantMessage): Promise<ChatRow | null> {
    const message = row(123 + this.replies.length, r);
    this.replies.push(message);
    return Promise.resolve(message);
  }

  appendCareLogMessage(plantId: string, key: string, id: number) {
    assertEquals(plantId, PLANT);
    const messages = this.requests.get(key)!.messages;
    if (!messages.some((m) => m.id === id)) messages.push(this.replies.find((m) => m.id === id)!);
    return Promise.resolve();
  }
}

function setup(now = () => new Date(NOW)) {
  const store = new FakeStore();
  const prompts: Prompt[] = [];
  const counts: [string, number, Date][] = [];
  const deps: Deps = {
    store,
    verifyUser: (jwt) => Promise.resolve(jwt === "mine" ? OWNER : jwt === "other" ? "other" : null),
    canSeePlant: (jwt, id) => Promise.resolve(jwt === "mine" && id === PLANT),
    findThanks: () => Promise.reject(new Error("Unexpected partial replay")),
    priorLogs: (...args) => {
      counts.push(args);
      return Promise.resolve(19);
    },
    anthropic: {
      baseUrl: "http://anthropic.test",
      apiKey: "stub",
      model: "test-model",
      timeoutMs: 1000,
      fetch: (_url, init) => {
        prompts.push(JSON.parse(String(init?.body)));
        return Promise.resolve(Response.json({
          content: [{ type: "text", text: "Thank you \u2014 14 days in a row! Water me again in about 3 days." }],
          usage: { input_tokens: 50, output_tokens: 20 },
        }));
      },
    },
    now,
    log: () => {},
  };
  const handler = withErrorBoundary(createHandler(deps), "care_log", () => {});
  const request = (body: unknown, jwt = "mine", method = "POST") =>
    handler(
      new Request("http://care.test", {
        method,
        headers: jwt ? { Authorization: `Bearer ${jwt}` } : {},
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    );
  const post = async (body: unknown) => {
    const response = await request(body);
    assertEquals(response.status, 200);
    return response.json();
  };
  return { store, deps, prompts, counts, request, post };
}

async function expectError(response: Response, status: number, error: string) {
  assertEquals(response.status, status, error);
  assertEquals(await response.json(), { error });
  assertEquals(response.headers.get("Access-Control-Allow-Origin"), "*");
}

Deno.test("care-log: preflight, method, JSON and authentication gates match chat", async () => {
  const { request, store } = setup();
  const preflight = await request(undefined, "", "OPTIONS");
  assertEquals(preflight.status, 204);
  for (const [name, value] of Object.entries(CORS)) assertEquals(preflight.headers.get(name), value);
  await expectError(await request(undefined, "", "GET"), 405, "method_not_allowed");
  await expectError(await request("{"), 400, "invalid_json");
  await expectError(await request(LOG, ""), 401, "unauthorized");
  await expectError(await request(REMIND, "bad"), 401, "unauthorized");
  for (const body of [LOG, REMIND]) {
    await expectError(await request({ ...body, owner_id: OWNER }, "other"), 404, "plant_not_found");
    await expectError(await request({ ...body, plant_id: OWNER }), 404, "plant_not_found");
  }
  assertEquals([store.logs, store.reminders], [[], []]);
});

Deno.test("care-log: invalid fields do not reach the service role", async () => {
  const { request, store } = setup();
  const invalid: [unknown, string][] = [
    [{ ...LOG, plant_id: "x" }, "invalid_plant_id"],
    [{ ...REMIND, kinds: null }, "invalid_request"],
    [{ ...LOG, source: "elsewhere" }, "invalid_source"],
    [{ ...REMIND, kind: "trimmed" }, "invalid_kind"],
    [{ ...REMIND, source_message_id: undefined }, "invalid_source_message"],
    [{ ...REMIND, source_message_id: null }, "invalid_source_message"],
  ];
  for (const kinds of [undefined, "moved", [], [null], ["watered", "watered"], ["pruned"], Array(6).fill("misted")]) {
    invalid.push([{ ...LOG, kinds }, "invalid_kinds"]);
  }
  for (
    const occurred_at of [
      0,
      "2026-12-08",
      "2026-12-08T09:05:00",
      "2026-11-31T10:00:00Z",
      "2026-12-08T09:06:00.001Z",
      "2026-12-01T09:04:59.999Z",
    ]
  ) {
    invalid.push([{ ...LOG, occurred_at }, "invalid_occurred_at"]);
  }
  for (const note of [12, "🌱".repeat(201), "a\0b", "\ud800"]) invalid.push([{ ...LOG, note }, "invalid_note"]);
  for (const source_message_id of [0, -1, 2.5, "1", 2 ** 53]) {
    invalid.push([{ ...LOG, source_message_id }, "invalid_source_message"]);
  }
  for (const idempotency_key of [false, "1234567", "x".repeat(65)]) {
    invalid.push([{ ...LOG, idempotency_key }, "invalid_idempotency_key"]);
    invalid.push([{ ...REMIND, idempotency_key }, "invalid_idempotency_key"]);
  }
  for (const remind_at of [null, "", NOW, "2026-12-08T09:04:59Z", "2026-12-10T09:05:00.001Z"]) {
    invalid.push([{ ...REMIND, remind_at }, "invalid_remind_at"]);
  }
  for (const [body, error] of invalid) await expectError(await request(body), 400, error);
  assertEquals([store.logs, store.reminders], [[], []]);
});

Deno.test("care-log: multi-action quick log, local event and grounded thank-you", async () => {
  const { post, store, prompts, counts } = setup();
  const occurred_at = "2026-12-01T18:05:00+09:00";
  const result: CareLogResult = await post({
    ...LOG,
    kinds: ["moved", "watered"],
    occurred_at,
    owner_id: "spoof",
    note: "  By the window   ",
  });
  assertEquals(store.logs[0].ownerId, OWNER);
  assertEquals(result.replayed, false);
  assertEquals(result.events.map((e) => [e.kind, e.note, e.source, e.occurred_at]), [
    ["watered", "By the window", "quick_action", occurred_at],
    ["moved", "By the window", "quick_action", occurred_at],
  ]);
  assertEquals(result.messages.map((m) => m.kind), ["event", "text"]);
  const [event, thanks] = result.messages;
  assertEquals(event.content, "Watered and moved, 18:05");
  assertEquals(thanks, store.replies[0]);
  assertEquals([thanks.trigger, thanks.role, thanks.based_on_reading_at], ["care_thanks", "plant", NOW]);
  assertEquals(thanks.payload, { care_event_ids: [41, 42] });
  assertEquals(thanks.content, "Thank you, 14 days in a row! Water me again in about 3 days.");
  assertEquals([thanks.model, thanks.tokens_in, thanks.tokens_out, thanks.error], ["test-model", 50, 20, null]);
  assertEquals(counts, [[PLANT, event.id, new Date("2026-12-07T09:05:00Z")]]);
  assertEquals(prompts.length, 1);
  assertStringIncludes(prompts[0].system, "You are Sparks");
  for (const fact of [event.content, "14 days", "In about 3 days"]) {
    assertStringIncludes(prompts[0].messages[0].content, fact);
  }
});

Deno.test("care-log: stores 280 code points unchanged and falls back at 281", async () => {
  const { post, deps, store } = setup();
  const limit = "a".repeat(276) + "🌱abc";
  for (const text of [limit, limit + "d"]) {
    deps.anthropic.fetch = () => Promise.resolve(Response.json({ content: [{ type: "text", text }] }));
    await post(LOG);
  }
  assertEquals(store.replies.map(({ content, error }) => [content, error]), [
    [limit, null],
    ["Thank you for the water! That is 14 days in a row. I will need water again in about 3 days.", "reply too long"],
  ]);
});

Deno.test("care-log: card answer and replay include the same three rows, one Claude call", async () => {
  const { post, store, prompts, counts } = setup();
  const body = { ...LOG, source_message_id: 118, idempotency_key: KEY, note: "  " };
  const first: CareLogResult = await post(body);
  assertEquals(first.events[0].source, "chat");
  assertEquals(first.events[0].note, null);
  assertEquals(first.messages.map((m) => m.kind), ["event", "care_logged", "text"]);
  assertEquals(first.messages[0].content, "Watered, 18:05");
  assertEquals(first.messages[1].payload, {
    kinds: ["watered"],
    occurred_at: NOW,
    event_ids: [41],
    source_message_id: 118,
  });
  assertEquals(await post({ ...body, kinds: ["misted"] }), { ...first, replayed: true });
  assertEquals([store.contextLoads, store.replies.length, prompts.length, counts.length], [1, 1, 1, 1]);
});

Deno.test("care-log: notification source, five distinct actions and a 200-character note", async () => {
  const { post } = setup();
  const note = "🌱".repeat(200);
  const result: CareLogResult = await post({
    ...LOG,
    source: "notification",
    source_message_id: 118,
    note: `  ${note} `,
    occurred_at: NOW,
    kinds: ["repotted", "moved", "watered", "misted", "fertilised"],
  });
  assertEquals(result.events.map((e) => e.kind), ["watered", "misted", "fertilised", "repotted", "moved"]);
  assert(result.events.every((e) => e.note === note && e.source === "notification" && e.source_message_id === 118));
});

Deno.test("care-log: reminder_set receives the caller, card and optional override, never generates a reply", async () => {
  const { post, store, prompts } = setup();
  const { reminder } = await post({ ...REMIND, owner_id: "spoof" });
  assertEquals(store.reminders[0], {
    ownerId: OWNER,
    plantId: PLANT,
    sourceMessageId: 118,
    dueAt: REMIND.remind_at,
    kind: undefined,
    idempotencyKey: undefined,
  });
  assertEquals(reminder.due_at, REMIND.remind_at);
  assertEquals(reminder.kind, "watered");
  const second = await post({ ...REMIND, kind: "misted", remind_at: "2026-12-08T09:06:00Z" });
  assertEquals(second.reminder.kind, "misted");
  assertEquals([store.logs.length, store.contextLoads, prompts.length, store.replies.length], [0, 0, 0, 0]);
});

Deno.test("care-log: a retry passes the original reminder key to SQL even after the due time", async () => {
  let now = new Date(NOW);
  const { post, request, store } = setup(() => now);
  const body = { ...REMIND, idempotency_key: KEY };
  const first = await post(body);
  const schedule = store.reminderSet.bind(store);
  store.reminderSet = async (args) => {
    await schedule(args);
    return { ...first.reminder, cancelled_at: NOW };
  };
  assertEquals(await post(body), { reminder: { ...first.reminder, cancelled_at: NOW } });
  assertEquals(store.reminders.map((r) => r.idempotencyKey), [KEY, KEY]);
  now = new Date(Date.parse(body.remind_at) + 1000);
  assertEquals(await post(body), { reminder: { ...first.reminder, cancelled_at: NOW } });
  assertEquals(store.reminders[2].idempotencyKey, KEY);
  store.failure = new StoreError("rpc", "22023", "invalid_remind_at");
  await expectError(await request({ ...body, idempotency_key: "fresh-key" }), 400, "invalid_remind_at");
});

Deno.test("care-log: RPC ownership race, wrong source card, clock drift and unexpected error mapping", async () => {
  const { store, request } = setup();
  for (const body of [LOG, REMIND]) {
    store.failure = new StoreError("rpc", "P0002", "plant_not_found");
    await expectError(await request(body), 404, "plant_not_found");
    store.failure = new StoreError("rpc", "22023", "invalid_source_message");
    await expectError(await request({ ...body, source_message_id: 999 }), 400, "invalid_source_message");
    store.failure = new StoreError("rpc", "22023", "private database details");
    await expectError(await request(body), 500, "internal");
  }
  store.failure = new StoreError("rpc", "22023", "invalid_remind_at");
  await expectError(await request(REMIND), 400, "invalid_remind_at");
  assertEquals(store.replies, []);
});

Deno.test("care-log: missing key, API failure or 20 prior admissions use replayable deterministic thanks", async () => {
  for (const error of ["ANTHROPIC_API_KEY is not set", "http 503", "claude_daily_cap"]) {
    const { post, deps, store } = setup();
    let calls = 0;
    deps.anthropic.fetch = () => {
      calls++;
      return Promise.resolve(new Response(null, { status: 503 }));
    };
    if (error === "claude_daily_cap") deps.priorLogs = () => Promise.resolve(20);
    if (error.startsWith("ANTHROPIC")) deps.anthropic.apiKey = "";
    const body = { ...LOG, idempotency_key: KEY };
    const first: CareLogResult = await post(body);
    assertEquals(await post(body), { ...first, replayed: true });
    const thanks = first.messages[1];
    assertEquals(
      thanks.content,
      "Thank you for the water! That is 14 days in a row. I will need water again in about 3 days.",
    );
    assertEquals([thanks.model, thanks.tokens_in, thanks.error, thanks.based_on_reading_at], [null, null, error, null]);
    assertEquals([calls, store.replies.length], [error === "http 503" ? 1 : 0, 1]);
  }
});

Deno.test("care-log: a failed context lookup after commit still thanks without inventing a forecast", async () => {
  const { post, deps, prompts } = setup();
  deps.store.loadPlantContext = () => Promise.reject(new Error("context unavailable"));
  deps.store.getCareOverview = () => Promise.resolve(null);
  const { messages } = await post(LOG);
  assertEquals(messages[1].content, "Thank you for the water!");
  assertEquals(messages[1].error, "context_unavailable");
  assertEquals(prompts.length, 0);
});

Deno.test("care-log: retry between event commit and reply attachment reuses the first thank-you", async () => {
  const { post, deps, store, prompts } = setup();
  const body = { ...LOG, idempotency_key: KEY };
  const inserted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const append = store.appendCareLogMessage.bind(store);
  store.appendCareLogMessage = async (...args) => {
    inserted.resolve();
    await release.promise;
    return append(...args);
  };
  deps.findThanks = (plantId, ids) => {
    assertEquals([plantId, ids], [PLANT, [41]]);
    return Promise.resolve(store.replies[0]);
  };
  const first = post(body);
  await inserted.promise;
  const replay = await post(body);
  release.resolve();
  assertEquals(replay, { ...await first, replayed: true });
  assertEquals([prompts.length, store.replies.length], [1, 1]);
});

Deno.test("care-log: a keyed retry may cross the seven-day limit but a new stale entry is rejected by the RPC", async () => {
  const { post, request, store, deps } = setup();
  const body = { ...LOG, idempotency_key: KEY, occurred_at: "2026-12-01T09:05:00Z" };
  const first = await post(body);
  const later = createHandler({ ...deps, now: () => new Date("2026-12-09T09:05:00Z") });
  const replay = await later(
    new Request("http://care.test", {
      method: "POST",
      headers: { Authorization: "Bearer mine" },
      body: JSON.stringify(body),
    }),
  );
  assertEquals(await replay.json(), { ...first, replayed: true });
  store.failure = new StoreError("care_log_apply", "22023", "invalid_occurred_at");
  await expectError(
    await request({ ...body, idempotency_key: "fresh-key", occurred_at: "2026-11-28T09:05:00Z" }),
    400,
    "invalid_occurred_at",
  );
});

Deno.test("care-log: up to one minute of device clock skew is clamped to server time", async () => {
  for (const offset of [1, 2000, 30000, 59000, 60000]) {
    const { post, store } = setup();
    const result = await post({ ...LOG, occurred_at: new Date(Date.parse(NOW) + offset).toISOString() });
    assertEquals(store.logs[0].occurredAt, NOW);
    assertEquals(result.events[0].occurred_at, NOW);
  }
});

Deno.test("care-log: concurrent retries after a failed insert restore one thanks without a second model call", async () => {
  const { post, request, deps, store, prompts } = setup();
  const body = { ...LOG, idempotency_key: KEY, source_message_id: 118 };
  const insert = store.insertPlantMessage.bind(store);
  let attempts = 0;
  store.insertPlantMessage = (message) => {
    if (++attempts === 1) return Promise.reject(new Error("write unavailable"));
    if (store.replies.length) return Promise.resolve(null);
    return insert(message);
  };
  deps.findThanks = (_, ids) => {
    assertEquals(ids, [41]);
    return Promise.resolve(store.replies[0] ?? null);
  };
  await expectError(await request(body), 500, "internal");
  const [first, second]: CareLogResult[] = await Promise.all([post(body), post(body)]);
  assertEquals(first, second);
  assertEquals(await post(body), first);
  assertEquals(first.replayed, true);
  assertEquals(first.events.map((e) => e.id), [41]);
  assertEquals(first.messages.map((m) => m.id), [121, 122, 123]);
  assertEquals(first.messages[2].trigger, "care_thanks");
  assertStringIncludes(first.messages[2].content, "Thank you for the water!");
  assertEquals([store.requests.size, store.replies.length, prompts.length], [1, 1, 1]);
});
