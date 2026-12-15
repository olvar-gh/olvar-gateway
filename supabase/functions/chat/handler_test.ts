import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import type { ChatTurn } from "../_shared/anthropic.ts";
import type { PlantContext } from "../_shared/context.ts";
import type { ChatRow, MoodRow } from "../_shared/types.ts";
import { anchoredHistory } from "./history.ts";
import { AdmitError, createHandler, type NewReply, type Store, withErrorBoundary } from "./handler.ts";

const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const PLANT = "aaaaaaaa-0000-4000-8000-000000000001";
const READING_AT = "2026-11-16T05:04:00.000Z";

class MemoryStore implements Store {
  rows: ChatRow[] = [];
  private nextId = 1;
  limitedFor: number | null = null;

  canSeePlant(jwt: string, plantId: string) {
    return Promise.resolve(jwt === `jwt-${OWNER}` && plantId === PLANT);
  }

  admit(ownerId: string, plantId: string, content: string) {
    if (ownerId !== OWNER || plantId !== PLANT) return Promise.reject(new AdmitError("not_found"));
    if (this.limitedFor !== null) return Promise.reject(new AdmitError("rate_limited", this.limitedFor));
    const row = this.make({ plant_id: plantId, role: "user", content, reply_to: null });
    return Promise.resolve(row);
  }

  timezone = "UTC";
  mood: MoodRow | null = null;

  seed(r: Partial<ChatRow> & Pick<ChatRow, "role" | "content">): ChatRow {
    return this.make({ plant_id: PLANT, reply_to: null, created_at: "2026-11-16T05:04:30Z", ...r });
  }

  loadContext(): Promise<Omit<PlantContext, "now">> {
    return Promise.resolve({
      nickname: "Lily",
      location: null,
      timezone: this.timezone,
      commonName: "Peace lily",
      scientificName: "Spathiphyllum wallisii",
      careNotes: "Keep moist.",
      thresholds: {},
      status: {
        overall: "great",
        overall_label: "Feeling great",
        summary: "All good, I'm feeling great",
        temperature_status: "ok",
        temperature_label: "Just right",
        humidity_status: "ok",
        humidity_label: "Just right",
        light_status: "ok",
        light_label: "Just right",
        soil_status: "ok",
        soil_label: "Just right",
        soil_calibrated: true,
        device_status: "online",
        latest_reading_at: READING_AT,
        issues: [],
      },
      latest: { recorded_at: READING_AT, temperature_c: 23, humidity_pct: 50, lux: 1500, soil_pct: 60 },
      hourly: [],
      daily: [],
      mood: this.mood,
    });
  }

  loadHistory(plantId: string) {
    return Promise.resolve(this.rows.filter((r) => r.plant_id === plantId).map((r) => ({ ...r })));
  }

  insertReply(r: NewReply) {
    if (this.rows.some((x) => x.reply_to === r.reply_to)) throw new Error("reply_to must be unique");
    return Promise.resolve(this.make(r));
  }

  private make(r: Partial<ChatRow> & Pick<ChatRow, "plant_id" | "role" | "content" | "reply_to">): ChatRow {
    const row: ChatRow = {
      kind: "text",
      payload: {},
      trigger: null,
      dedupe_key: null,
      based_on_reading_at: null,
      model: null,
      tokens_in: null,
      tokens_out: null,
      error: null,
      ...r,
      id: this.nextId++,
      created_at: r.created_at ?? new Date().toISOString(),
    };
    this.rows.push(row);
    return { ...row };
  }
}

type StubReply = (body: { system: string; messages: ChatTurn[] }) => Response | Promise<Response>;

async function withStub(
  fn: (s: { url: string; bodies: Record<string, unknown>[]; replies: StubReply[] }) => Promise<void>,
) {
  const bodies: Record<string, unknown>[] = [];
  const replies: StubReply[] = [];
  const ac = new AbortController();
  const server = Deno.serve({ port: 0, hostname: "127.0.0.1", signal: ac.signal, onListen: () => {} }, async (req) => {
    const body = await req.json();
    bodies.push(body);
    const next = replies.shift();
    return next ? await next(body) : new Response("no stub reply queued", { status: 500 });
  });
  try {
    await fn({ url: `http://127.0.0.1:${server.addr.port}`, bodies, replies });
  } finally {
    ac.abort();
    await server.finished;
  }
}

const answer = (content: string): StubReply => () =>
  Response.json({
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5-5",
    content: [{ type: "text", text: content }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1200, output_tokens: 42 },
  });

function setup(baseUrl: string, timeoutMs = 2000) {
  const store = new MemoryStore();
  const logs: Record<string, unknown>[] = [];
  const handler = withErrorBoundary(createHandler({
    store,
    verifyUser: (jwt) => Promise.resolve(jwt.startsWith("jwt-") ? jwt.slice(4) : null),
    anthropic: { baseUrl, apiKey: "test-key", model: "claude-sonnet-5-5", timeoutMs },
    now: () => new Date("2026-11-16T05:05:00Z"),
    log: (e) => logs.push(e),
  }));
  const post = (body: unknown, user = OWNER) =>
    handler(
      new Request("http://localhost/functions/v1/chat", {
        method: "POST",
        headers: { Authorization: `Bearer jwt-${user}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  return { store, handler, post, logs };
}

function assertAlternatingPrompt(turns: ChatTurn[]) {
  turns.forEach((t, i) => assertEquals(t.role, i % 2 === 0 ? "user" : "assistant"));
  assertEquals(turns.at(-1)!.role, "user");
}

Deno.test("success: stores both rows and returns the plant reply", async () => {
  await withStub(async (s) => {
    s.replies.push(answer("I'm feeling lovely today!"));
    const { store, post } = setup(s.url);
    const res = await post({ plant_id: PLANT, message: "  How are you?  " });
    assertEquals(res.status, 200);
    const { reply } = await res.json();
    assertEquals(store.rows.length, 2);
    const [q] = store.rows;
    assertEquals([q.role, q.content], ["user", "How are you?"]);
    assertEquals(reply.role, "plant");
    assertEquals(reply.content, "I'm feeling lovely today!");
    assertEquals(reply.reply_to, q.id);
    assertEquals(reply.based_on_reading_at, READING_AT);
    assertEquals([reply.model, reply.tokens_in, reply.tokens_out, reply.error], ["claude-sonnet-5-5", 1200, 42, null]);

    const body = s.bodies[0] as { model: string; thinking: { type: string }; system: string; messages: ChatTurn[] };
    assertEquals(body.model, "claude-sonnet-5-5");
    assertEquals(body.thinking, { type: "adaptive" });
    assertStringIncludes(body.system, "You are Lily, a peace lily");
    assertStringIncludes(body.system, "Never use em dashes");
    assert(!body.system.includes("\u2014"), "the prompt itself contains no em dash");
    assertStringIncludes(body.system, "same language as the person's latest message");
    assertStringIncludes(body.system, "LOCAL TIME:");
    assert(body.messages.every((m) => m.role === "user" || m.role === "assistant"), "no system turns in messages");
    assertEquals(body.messages, [{ role: "user", content: "How are you?" }]);
  });
});

Deno.test("success: em dashes in the model's reply are replaced before storing", async () => {
  await withStub(async (s) => {
    s.replies.push(answer("A little thirsty \u2014 water me soon. Mid\u2014day sun is too much."));
    const { store, post } = setup(s.url);
    const res = await post({ plant_id: PLANT, message: "How are you?" });
    const { reply } = await res.json();
    assertEquals(reply.content, "A little thirsty, water me soon. Mid-day sun is too much.");
    assertEquals(store.rows[1].content, reply.content);
  });
});

const failures: [string, StubReply[], string, number?][] = [
  ["empty reply twice", [answer(""), answer("")], "empty reply"],
  ["429 twice", [() => new Response("busy", { status: 429 }), () => new Response("busy", { status: 429 })], "http 429"],
  ["5xx twice", [() => new Response("oops", { status: 502 }), () => new Response("oops", { status: 502 })], "http 502"],
  ["timeout", [() => new Promise((r) => setTimeout(() => r(new Response("late")), 300))], "timeout", 50],
];

for (const [name, replies, error, timeoutMs] of failures) {
  Deno.test(`fallback: ${name} stores a deterministic plant row with error set`, async () => {
    await withStub(async (s) => {
      s.replies.push(...replies);
      const { store, post, logs } = setup(s.url, timeoutMs);
      const res = await post({ plant_id: PLANT, message: "hi" });
      assertEquals(res.status, 200);
      const { reply } = await res.json();
      assertEquals(store.rows.length, 2);
      assertEquals(reply.error, error);
      assertEquals(reply.reply_to, store.rows[0].id);
      assertEquals(reply.based_on_reading_at, READING_AT);
      assertEquals(reply.model, null);
      assertStringIncludes(reply.content, "All good, I'm feeling great");
      assertEquals(s.bodies.length, replies.length);
      assertEquals(logs[0].event, "anthropic_failed");
    });
  });
}

Deno.test("retry: a 429 with Retry-After is retried once after the delay and the answer is stored", async () => {
  await withStub(async (s) => {
    s.replies.push(
      () => new Response("slow down", { status: 429, headers: { "retry-after": "0" } }),
      answer("Hi again."),
    );
    const { post } = setup(s.url);
    const { reply } = await (await post({ plant_id: PLANT, message: "hi" })).json();
    assertEquals([reply.content, reply.error], ["Hi again.", null]);
    assertEquals(s.bodies.length, 2);
  });
});

Deno.test("retry: a 429 whose Retry-After exceeds the budget stores the fallback after one call", async () => {
  await withStub(async (s) => {
    s.replies.push(() => new Response("slow down", { status: 429, headers: { "retry-after": "3600" } }));
    const { post } = setup(s.url);
    const res = await post({ plant_id: PLANT, message: "hi" });
    assertEquals(res.status, 200);
    const { reply } = await res.json();
    assertEquals([reply.error, reply.model, s.bodies.length], ["http 429", null, 1]);
  });
});

Deno.test("retry: one empty reply then success stores the second answer", async () => {
  await withStub(async (s) => {
    s.replies.push(answer(""), answer("Better now."));
    const { post } = setup(s.url);
    const { reply } = await (await post({ plant_id: PLANT, message: "hi" })).json();
    assertEquals([reply.content, reply.error], ["Better now.", null]);
    assertEquals(s.bodies.length, 2);
  });
});

Deno.test("overlapping requests: each prompt is anchored to its own admitted message", async () => {
  await withStub(async (s) => {
    const { store, post } = setup(s.url);

    s.replies.push(answer("Hello there!"));
    await post({ plant_id: PLANT, message: "hello" });

    let releaseA!: () => void;
    const aWaiting = new Promise<void>((r) => (releaseA = r));
    let aArrived!: () => void;
    const aCalled = new Promise<void>((r) => (aArrived = r));
    s.replies.push(async () => {
      aArrived();
      await aWaiting;
      return answer("I'm great, thanks!")({ system: "", messages: [] });
    });
    s.replies.push(answer("아직 괜찮아요!"));

    const resA = post({ plant_id: PLANT, message: "How are you?" });
    await aCalled;
    const resB = await post({ plant_id: PLANT, message: "물 줘야 해?" });
    releaseA();
    const replyA = (await (await resA).json()).reply;
    const replyB = (await resB.json()).reply;

    const [, promptA, promptB] = s.bodies.map((b) => (b as { messages: ChatTurn[] }).messages);
    assertEquals(promptA.map((m) => m.content), ["hello", "Hello there!", "How are you?"]);
    assertEquals(promptB.map((m) => m.content), ["hello", "Hello there!", "물 줘야 해?"]);
    assert(!promptB.some((m) => m.content === "How are you?"), "B excludes A's unanswered question");
    assertAlternatingPrompt(promptA);
    assertAlternatingPrompt(promptB);

    const q = (content: string) => store.rows.find((r) => r.role === "user" && r.content === content)!;
    assertEquals(replyA.reply_to, q("How are you?").id);
    assertEquals(replyB.reply_to, q("물 줘야 해?").id);
    assertEquals(replyB.content, "아직 괜찮아요!");

    s.replies.push(answer("Sure."));
    await post({ plant_id: PLANT, message: "next" });
    const promptC = (s.bodies[3] as { messages: ChatTurn[] }).messages;
    assertEquals(
      promptC.map((m) => m.content),
      ["hello", "Hello there!", "How are you?", "I'm great, thanks!", "물 줘야 해?", "아직 괜찮아요!", "next"],
    );
    assertAlternatingPrompt(promptC);
    assertEquals(promptC, anchoredHistory(store.rows, store.rows.find((r) => r.content === "next")!));
  });
});

Deno.test("ownership: a non-owner gets 404 and nothing is stored or sent", async () => {
  await withStub(async (s) => {
    const { store, post } = setup(s.url);
    const res = await post({ plant_id: PLANT, message: "hi" }, OTHER);
    assertEquals(res.status, 404);
    assertEquals((await res.json()).error, "plant_not_found");
    assertEquals([store.rows.length, s.bodies.length], [0, 0]);
  });
});

Deno.test("rate limit: 429 with retry_after and no Anthropic API call", async () => {
  await withStub(async (s) => {
    const { store, post } = setup(s.url);
    store.limitedFor = 37;
    const res = await post({ plant_id: PLANT, message: "hi" });
    assertEquals(res.status, 429);
    assertEquals(res.headers.get("retry-after"), "37");
    assertEquals(await res.json(), { error: "rate_limited", retry_after: 37 });
    assertEquals(s.bodies.length, 0);
  });
});

Deno.test("input validation and auth", async () => {
  await withStub(async (s) => {
    const { store, post, handler } = setup(s.url);
    assertEquals((await post({ plant_id: PLANT, message: "   " })).status, 400);
    assertEquals((await post({ plant_id: PLANT, message: "x".repeat(1001) })).status, 400);
    assertEquals((await post({ plant_id: PLANT, message: 5 })).status, 400);
    assertEquals((await post({ plant_id: "not-a-uuid", message: "hi" })).status, 400);
    assertEquals((await post({ message: "hi" })).status, 400);
    const raw = (init: RequestInit) => handler(new Request("http://localhost/functions/v1/chat", init));
    assertEquals((await raw({ method: "POST", body: "{}" })).status, 401);
    assertEquals((await raw({ method: "POST", headers: { Authorization: "Bearer bad" }, body: "{}" })).status, 401);
    assertEquals(
      (await raw({ method: "POST", headers: { Authorization: `Bearer jwt-${OWNER}` }, body: "{not json" })).status,
      400,
    );
    assertEquals((await raw({ method: "GET", headers: { Authorization: `Bearer jwt-${OWNER}` } })).status, 405);
    assertEquals((await raw({ method: "OPTIONS" })).status, 204);
    assertEquals(store.rows.length, 0);

    s.replies.push(answer("ok"));
    assertEquals((await post({ plant_id: PLANT, message: "x".repeat(1000) })).status, 200);
  });
});

Deno.test("store failure: unexpected errors become a 500 without leaking details", async () => {
  await withStub(async (s) => {
    const { store, post } = setup(s.url);
    store.loadContext = () => Promise.reject(new Error("db down"));
    const res = await post({ plant_id: PLANT, message: "hi" });
    assertEquals([res.status, await res.json()], [500, { error: "internal" }]);
  });
});

Deno.test("timezone: a database-valid posix/ zone still gets a reply instead of a 500 after admission", async () => {
  await withStub(async (s) => {
    s.replies.push(answer("Annyeong!"));
    const { store, post } = setup(s.url);
    store.timezone = "posix/Asia/Seoul";
    const res = await post({ plant_id: PLANT, message: "hi" });
    assertEquals(res.status, 200);
    assertEquals((await res.json()).reply.content, "Annyeong!");
    assertEquals(store.rows.map((r) => r.role), ["user", "plant"]);
    assertStringIncludes((s.bodies[0] as { system: string }).system, "(Asia/Seoul)");
  });
});

const THIRSTY: MoodRow = {
  plant_id: PLANT,
  mood: "thirsty",
  headline: "A little thirsty",
  detail: "Soil is drying out, light and air are fine",
  metric: "soil",
  since: "2026-11-16T02:00:00Z",
  based_on_reading_at: READING_AT,
  in_quiet_hours: false,
  computed_at: "2026-11-16T05:05:00Z",
};

Deno.test("reply row: kind text, trigger reply, payload with the mood and suggestions; response shape unchanged", async () => {
  await withStub(async (s) => {
    s.replies.push(answer("A sip would be lovely."));
    const { store, post } = setup(s.url);
    store.mood = THIRSTY;
    const res = await post({ plant_id: PLANT, message: "How are you?" });
    const body = await res.json();
    assertEquals(Object.keys(body), ["reply"]);
    const { reply } = body;
    assertEquals([reply.role, reply.kind, reply.trigger, reply.reply_to], ["plant", "text", "reply", store.rows[0].id]);
    assertEquals(reply.payload, {
      mood: "thirsty",
      suggestions: [
        { label: "When do I need water?", action: "send" },
        { label: "Log watering", action: "open_log_care" },
      ],
    });
    assertEquals(store.rows[1].payload, reply.payload);
    const system = (s.bodies[0] as { system: string }).system;
    assertStringIncludes(system, "MOOD: A little thirsty (thirsty, since");
    assertStringIncludes(system, "Tone right now: You are a little thirsty");
  });
});

Deno.test("suggestions: a care question gets the care history first; at most 2, labels up to 28 chars", async () => {
  await withStub(async (s) => {
    s.replies.push(answer("Tomorrow morning would be perfect."));
    const { post } = setup(s.url);
    const { reply } = await (await post({ plant_id: PLANT, message: "When should I water you?" })).json();
    assertEquals(reply.payload.suggestions, [
      { label: "Show my care history", action: "open_care" },
      { label: "When do I need water?", action: "send" },
    ]);
    assert(!("mood" in reply.payload), "no mood key when the mood is unknown");
    for (const sug of reply.payload.suggestions) assert(sug.label.length <= 28);
  });
});

Deno.test("fallback: without an API key the stored fallback still carries suggestions and no Claude call is made", async () => {
  await withStub(async (s) => {
    const { store, post, logs } = setup(s.url);
    const handler = withErrorBoundary(createHandler({
      store,
      verifyUser: (jwt) => Promise.resolve(jwt.slice(4)),
      anthropic: { baseUrl: s.url, apiKey: "", model: "claude-sonnet-5-5", timeoutMs: 1000 },
      now: () => new Date("2026-11-16T05:05:00Z"),
      log: (e) => logs.push(e),
    }));
    void post;
    store.mood = { ...THIRSTY, mood: "offline", headline: "Can't feel my sensor", detail: "No readings since 14:00" };
    const res = await handler(
      new Request("http://localhost/functions/v1/chat", {
        method: "POST",
        headers: { Authorization: `Bearer jwt-${OWNER}` },
        body: JSON.stringify({ plant_id: PLANT, message: "hi" }),
      }),
    );
    const { reply } = await res.json();
    assertEquals([reply.error, reply.model, reply.trigger, reply.kind], [
      "ANTHROPIC_API_KEY is not set",
      null,
      "reply",
      "text",
    ]);
    assertStringIncludes(reply.content, "I can't find my words right now.");
    assertEquals(reply.payload.suggestions[0], { label: "How do I check the sensor?", action: "send" });
    assertEquals(s.bodies.length, 0);
    assertEquals(logs[0], {
      event: "anthropic_failed",
      plant_id: PLANT,
      message_id: store.rows[0].id,
      error: "ANTHROPIC_API_KEY is not set",
    });
  });
});

Deno.test("history: proactive messages, events and care_logged cards reach the prompt as context lines, not turns", async () => {
  await withStub(async (s) => {
    const { store, post } = setup(s.url);
    store.seed({ role: "plant", trigger: "welcome", content: "Hi, I'm Lily! Ask me anything." });
    s.replies.push(answer("Hello there!"));
    await post({ plant_id: PLANT, message: "hello" });
    store.seed({
      role: "plant",
      kind: "care_prompt",
      trigger: "mood_change",
      content: "I'm a little thirsty.",
      payload: { care_kind: "watered", title: "Water me today?", body: "About one glass.", actions: [] },
    });
    store.seed({
      role: "event",
      kind: "event",
      content: "Watered, 05:04",
      payload: { label: "Watered, 05:04", kinds: ["watered"], occurred_at: READING_AT },
    });
    store.seed({ role: "user", kind: "care_logged", content: "Logged: watered" });
    store.seed({ role: "plant", trigger: "care_thanks", content: "Thank you for the water!" });

    s.replies.push(answer("Much better now."));
    const res = await post({ plant_id: PLANT, message: "Feeling better?" });
    assertEquals(res.status, 200);
    const body = s.bodies[1] as { system: string; messages: ChatTurn[] };
    assertEquals(body.messages.map((m) => m.content), ["hello", "Hello there!", "Feeling better?"]);
    assertAlternatingPrompt(body.messages);
    assertStringIncludes(body.system, "RECENT CHAT EVENTS (oldest first;");
    for (
      const line of [
        "] Hi, I'm Lily! Ask me anything.",
        "] I'm a little thirsty. (card: Water me today?)",
        "] Watered\n",
        "[care_logged ",
        "] Thank you for the water!",
      ]
    ) {
      assertStringIncludes(body.system + "\n", line);
    }
    assert(body.system.indexOf("RECENT CHAT EVENTS") > body.system.indexOf("CARE NOTES"), "lines follow the context");
    const { reply } = await res.json();
    assertEquals(reply.payload.suggestions[0], { label: "Show my care history", action: "open_care" });
  });
});
