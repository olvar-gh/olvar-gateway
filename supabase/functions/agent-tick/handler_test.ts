import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import type { AnthropicConfig, Prompt } from "../_shared/anthropic.ts";
import type { PlantContext, SummaryRow } from "../_shared/context.ts";
import { fallbackText } from "../_shared/fallbacks.ts";
import { type PlantInfo, StoreError } from "../_shared/store.ts";
import type {
  AgentState,
  CareEvent,
  CarePromptPayload,
  ChatRow,
  DuePlant,
  Insight,
  NewInsight,
  NewPlantMessage,
  Reminder,
} from "../_shared/types.ts";
import { createHandler, type Deps, LEASE_SECONDS, runTick, SECRET_HEADER, type TickResult } from "./handler.ts";
import { HELD_FOR_QUIET, type NotifyInput } from "./notify.ts";
import type { TickStore } from "./store.ts";
import { duePlant, duePlantAt, PLANT_ID, reminder, seoul, seoulWeek } from "./testing.ts";

const SECRET = "test-tick-secret-0123456789";
const OTHER_ID = "00000000-0000-4000-8000-0000000000b2";

class FakeStore implements TickStore {
  messages: ChatRow[] = [];
  reminders: Reminder[] = [];
  insights: Insight[] = [];
  states = new Map<string, AgentState>();
  leases = new Set<string>();
  released: string[] = [];
  hourly: SummaryRow[] = [];
  care: CareEvent[] = [];
  failContext = new Set<string>();
  hiddenKeys = new Set<string>();
  private nextId = 100;

  constructor(public plants: DuePlant[]) {}

  agentDuePlants(now: Date) {
    return Promise.resolve(structuredClone(this.plants).map((plant) => duePlantAt(plant, now)));
  }
  quietAt(plantId: string, at: Date) {
    return Promise.resolve(duePlantAt(this.plants.find((p) => p.plant_id === plantId)!, at).in_quiet_hours);
  }
  claimPlant(plantId: string, seconds: number) {
    assertEquals(seconds, LEASE_SECONDS);
    if (this.leases.has(plantId)) return Promise.resolve(false);
    this.leases.add(plantId);
    return Promise.resolve(true);
  }
  releasePlant(plantId: string) {
    this.leases.delete(plantId);
    this.released.push(plantId);
    return Promise.resolve();
  }
  existingDedupeKeys(plantId: string, keys: readonly string[]) {
    return Promise.resolve(
      this.messages.filter((m) =>
        m.plant_id === plantId && m.dedupe_key && keys.includes(m.dedupe_key) && !this.hiddenKeys.has(m.dedupe_key)
      ).map((m) => m.dedupe_key as string),
    );
  }
  loadPlantContext(plantId: string, _now: Date): Promise<Omit<PlantContext, "now">> {
    if (this.failContext.has(plantId)) return Promise.reject(new Error("context unavailable"));
    return Promise.resolve({
      nickname: plantId === PLANT_ID ? "Sparks" : "Fern",
      location: "living room",
      timezone: "Asia/Seoul",
      commonName: "Peace lily",
      scientificName: "Spathiphyllum wallisii",
      careNotes: "Keep the soil lightly moist.",
      thresholds: { temperature_c: { ok_low: 18 } },
      status: null,
      latest: {
        recorded_at: "2026-12-08T00:04:00Z",
        temperature_c: 21,
        humidity_pct: 50,
        lux: 900,
        soil_pct: 28.4,
      },
      hourly: [],
      daily: [],
      mood: null,
      care: null,
      recentCare: [],
    });
  }
  lastUserText(_plantId: string) {
    return Promise.resolve("How are you today?");
  }
  insertPlantMessage(row: NewPlantMessage): Promise<ChatRow | null> {
    if (this.messages.some((m) => m.plant_id === row.plant_id && m.dedupe_key && m.dedupe_key === row.dedupe_key)) {
      return Promise.resolve(null);
    }
    const stored: ChatRow = {
      id: this.nextId++,
      created_at: "2026-12-08T00:05:01Z",
      reply_to: null,
      dedupe_key: null,
      ...row,
      payload: row.payload as Record<string, unknown>,
    };
    if (row.trigger === "reminder" && row.payload.reminder_id) {
      const reminder = this.reminders.find((r) => r.id === row.payload.reminder_id && !r.sent_at && !r.cancelled_at);
      if (!reminder) return Promise.reject(new StoreError("insert message", "P0R01", "reminder_not_pending"));
      reminder.sent_at = stored.created_at;
      reminder.sent_message_id = stored.id;
    }
    if (row.trigger === "insight") this.insights.find((i) => i.id === row.payload.insight_id)!.message_id = stored.id;
    this.messages.push(stored);
    return Promise.resolve(stored);
  }
  listReminders(ids: number[]) {
    return Promise.resolve(this.reminders.filter((r) => ids.includes(r.id)));
  }
  markReminderSent(reminderId: number, messageId: number, at: Date) {
    const r = this.reminders.find((x) => x.id === reminderId && !x.sent_at && !x.cancelled_at);
    if (!r) return Promise.resolve(false);
    r.sent_at = at.toISOString();
    r.sent_message_id = messageId;
    return Promise.resolve(true);
  }
  saveAgentState(s: AgentState) {
    this.states.set(s.plant_id, s);
    return Promise.resolve();
  }
  insertInsight(row: NewInsight) {
    if (this.insights.some((i) => i.plant_id === row.plant_id && i.period_start === row.period_start)) {
      return Promise.resolve(null);
    }
    const ins: Insight = { ...row, id: this.insights.length + 1, message_id: null, created_at: "now", read_at: null };
    this.insights.push(ins);
    return Promise.resolve(ins);
  }
  getInsight(plantId: string, periodStart: string) {
    return Promise.resolve(this.insights.find((i) => i.plant_id === plantId && i.period_start === periodStart) ?? null);
  }
  listReadingSummaries(_plantId: string, grain: "hourly" | "daily") {
    return Promise.resolve(grain === "hourly" ? this.hourly : []);
  }
  listCareEvents() {
    return Promise.resolve(this.care);
  }
  listMessages(plantId: string) {
    return Promise.resolve(this.messages.filter((m) => m.plant_id === plantId));
  }
  getPlant(): Promise<PlantInfo | null> {
    throw new Error("not used");
  }
  getMood(): never {
    throw new Error("not used");
  }
  getCareOverview(): never {
    throw new Error("not used");
  }
  getAgentSettings(): never {
    throw new Error("not used");
  }
  listContextMessages(): never {
    throw new Error("not used");
  }
  countModelMessages(): never {
    throw new Error("not used");
  }
  careLogApply(): never {
    throw new Error("not used");
  }
  appendCareLogMessage(): never {
    throw new Error("not used");
  }
  reminderSet(): never {
    throw new Error("not used");
  }
  getAgentState(): never {
    throw new Error("not used");
  }
  listPushSubscriptions(): never {
    throw new Error("not used");
  }
  disablePushSubscription(): never {
    throw new Error("not used");
  }
  touchPushSubscription(): never {
    throw new Error("not used");
  }
}

type Reply = string | number;

function anthropic(replies: Reply[], apiKey = "test-key"): AnthropicConfig & { prompts: Prompt[] } {
  const prompts: Prompt[] = [];
  return {
    baseUrl: "http://anthropic.test",
    apiKey,
    model: "claude-sonnet-5-5",
    timeoutMs: 1000,
    budgetMs: 5000,
    sleep: () => Promise.resolve(),
    prompts,
    fetch: (_url, init) => {
      const body = JSON.parse(String(init?.body));
      prompts.push({ system: body.system, messages: body.messages });
      const next = replies.shift() ?? 500;
      if (typeof next === "number") return Promise.resolve(new Response("fail", { status: next }));
      return Promise.resolve(Response.json({
        model: "claude-sonnet-5-5",
        content: [{ type: "text", text: next }],
        stop_reason: "end_turn",
        usage: { input_tokens: 900, output_tokens: 30 },
      }));
    },
  };
}

interface Setup {
  store: FakeStore;
  deps: Deps;
  notified: NotifyInput[];
  logs: Record<string, unknown>[];
  claude: ReturnType<typeof anthropic>;
}

function setup(plants: DuePlant[], replies: Reply[] = [], o: Partial<Deps> = {}, pushed = 1): Setup {
  const store = new FakeStore(plants);
  const notified: NotifyInput[] = [];
  const logs: Record<string, unknown>[] = [];
  const claude = anthropic(replies);
  const deps: Deps = {
    store,
    secret: SECRET,
    allowNow: false,
    anthropic: claude,
    makeNotifier: () => (input) => {
      notified.push(input);
      return Promise.resolve(pushed);
    },
    log: (e) => logs.push(e),
    ...o,
  };
  return { store, deps, notified, logs, claude };
}

function post(body: unknown, headers: Record<string, string> = { [SECRET_HEADER]: SECRET }): Request {
  return new Request("http://localhost/agent-tick", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const THIRSTY = { mood: "thirsty", mood_metric: "soil", mood_since: seoul("2026-12-08T08:40").toISOString() } as const;

Deno.test("agent-tick: the shared secret is required and compared exactly", async () => {
  const { deps } = setup([]);
  const h = createHandler(deps);
  assertEquals((await h(post({}, {}))).status, 401);
  assertEquals((await h(post({}, { [SECRET_HEADER]: "wrong" }))).status, 401);
  assertEquals((await h(post({}, { [SECRET_HEADER]: `${SECRET}x` }))).status, 401);
  assertEquals(await (await h(post({}, { [SECRET_HEADER]: "" }))).json(), { error: "unauthorized" });
  assertEquals((await h(post({}))).status, 200);
  const open = createHandler({ ...deps, secret: undefined });
  assertEquals((await open(post({}, { [SECRET_HEADER]: "" }))).status, 401);
  assertEquals((await createHandler({ ...deps, secret: "" })(post({}, { [SECRET_HEADER]: "" }))).status, 401);
});

Deno.test("agent-tick: method gate and body validation", async () => {
  const { deps } = setup([]);
  const h = createHandler(deps);
  assertEquals((await h(new Request("http://localhost/agent-tick", { method: "OPTIONS" }))).status, 204);
  assertEquals((await h(new Request("http://localhost/agent-tick", { method: "GET" }))).status, 405);
  assertEquals(await (await h(post("{nope"))).json(), { error: "invalid_json" });
  assertEquals(await (await h(post({ plant_id: "x" }))).json(), { error: "invalid_plant_id" });
  assertEquals(await (await h(post({ now: "2026-12-08T00:00:00Z" }))).json(), { error: "now_not_allowed" });
  const allow = createHandler({ ...deps, allowNow: true });
  assertEquals(await (await allow(post({ now: "yesterday" }))).json(), { error: "invalid_now" });
  const res = await allow(post({ now: "2026-12-08T00:05:00Z" }));
  assertEquals(await res.json(), { now: "2026-12-08T00:05:00.000Z", plants: 0, sent: [], skipped: [], errors: [] });
});

Deno.test("agent-tick: entering thirsty writes Claude's care card, pushes it and saves the state", async () => {
  const s = setup([duePlant(THIRSTY)], ["I'm a little thirsty \u2014 my soil is at 28%."]);
  const res = await createHandler({ ...s.deps, allowNow: true })(
    post({ now: seoul("2026-12-08T09:05").toISOString() }),
  );
  const out = await res.json() as TickResult;
  assertEquals(out.sent, [{ plant_id: PLANT_ID, message_id: 100, trigger: "mood_change", pushed: 1 }]);
  assertEquals(out.errors, []);

  const m = s.store.messages[0];
  assertEquals(m.content, "I'm a little thirsty, my soil is at 28%.");
  assertEquals([m.role, m.kind, m.trigger, m.reply_to], ["plant", "care_prompt", "mood_change", null]);
  assertEquals(m.dedupe_key, "mood_change:thirsty:2026-12-08:am");
  assertEquals([m.model, m.tokens_in, m.tokens_out, m.error], ["claude-sonnet-5-5", 900, 30, null]);
  assertEquals(m.based_on_reading_at, "2026-12-08T09:04:00+00:00");
  const p = m.payload as CarePromptPayload;
  assertEquals(p.care_kind, "watered");
  assertEquals(p.title, "Water me today?");
  assertEquals(p.body, "About one glass is enough. My soil is at 28%.");
  assertEquals(p.actions, [
    { id: "log_care", label: "I watered you" },
    { id: "remind", label: "Remind me at 12:00", remind_at: seoul("2026-12-08T12:00").toISOString() },
  ]);
  assertEquals(p.mood, "thirsty");
  assert(p.suggestions!.length <= 2);

  assertEquals(s.notified.length, 1);
  assertEquals(s.notified[0].message.id, 100);
  assertEquals(s.notified[0].plant.owner_id, duePlant().owner_id);
  assertEquals(s.store.states.get(PLANT_ID)?.last_mood, "thirsty");
  assertEquals(s.store.released, [PLANT_ID]);

  const prompt = s.claude.prompts[0];
  assertStringIncludes(prompt.system, "You are Sparks");
  assertStringIncludes(prompt.messages[0].content, "Your mood has just changed");
  assertStringIncludes(prompt.messages[0].content, "How you feel now: Feeling great");
  assertStringIncludes(prompt.messages[0].content, '"How are you today?"');
});

Deno.test("agent-tick: Claude failures and a missing key fall back to the deterministic text", async () => {
  const failing = setup([duePlant(THIRSTY)], [500, 500]);
  await runTick(failing.deps, seoul("2026-12-08T09:05"));
  const m = failing.store.messages[0];
  assertEquals(
    m.content,
    fallbackText("mood_change", { mood: "thirsty", detail: "Moist soil, bright light, cozy air" }),
  );
  assertEquals(m.model, null);
  assert(m.error);
  assertEquals(m.kind, "care_prompt", "the card does not depend on Claude");

  const noKey = setup([duePlant({ has_messages: false })], [], {});
  noKey.deps.anthropic = { ...noKey.claude, apiKey: "" };
  await runTick(noKey.deps, seoul("2026-12-08T18:05"));
  assertEquals(noKey.store.messages[0].content, fallbackText("welcome", { nickname: "Sparks" }));
  assertEquals(noKey.store.messages[0].error, "ANTHROPIC_API_KEY is not set");
  assertEquals(noKey.claude.prompts.length, 0);
});

Deno.test("agent-tick: past the tick budget every text is the fallback", async () => {
  let t = 0;
  const s = setup([duePlant({ has_messages: false })], ["Hello!"], { clock: () => (t += 2000), tickBudgetMs: 1000 });
  await runTick(s.deps, seoul("2026-12-08T18:05"));
  assertEquals(s.store.messages[0].error, "tick_budget");
  assertEquals(s.claude.prompts.length, 0);
});

Deno.test("agent-tick: re-running the same tick writes nothing twice and does not call Claude again", async () => {
  const s = setup([duePlant(THIRSTY)], ["Water please!", "Water please again!"]);
  const now = seoul("2026-12-08T10:05");
  await runTick(s.deps, now);
  const second = await runTick(s.deps, now);
  assertEquals(s.store.messages.length, 1);
  assertEquals(s.claude.prompts.length, 1);
  assertEquals(s.notified.length, 1);
  assertEquals(second.sent, []);
  assertEquals(second.skipped, [{
    plant_id: PLANT_ID,
    trigger: "mood_change",
    reason: "already_sent",
    detail: "mood_change:thirsty:2026-12-08:am",
  }]);
});

Deno.test("agent-tick: an overlapping tick skips a plant another tick holds", async () => {
  const s = setup([duePlant(THIRSTY)], ["Water please!"]);
  s.store.leases.add(PLANT_ID);
  const out = await runTick(s.deps, seoul("2026-12-08T10:05"));
  assertEquals(out.skipped, [{ plant_id: PLANT_ID, trigger: null, reason: "busy" }]);
  assertEquals(s.store.messages, []);
  assertEquals(s.store.states.size, 0);
  assert(s.store.leases.has(PLANT_ID), "the other tick's lease is left alone");
});

Deno.test("agent-tick: a concurrent insert of the same key is not pushed", async () => {
  const s = setup([duePlant(THIRSTY)], ["Water please!"]);
  await s.store.insertPlantMessage({
    plant_id: PLANT_ID,
    role: "plant",
    kind: "text",
    trigger: "mood_change",
    content: "earlier",
    payload: {},
    dedupe_key: "mood_change:thirsty:2026-12-08:am",
    based_on_reading_at: null,
    model: null,
    tokens_in: null,
    tokens_out: null,
    error: null,
  });
  s.store.hiddenKeys.add("mood_change:thirsty:2026-12-08:am");
  const out = await runTick(s.deps, seoul("2026-12-08T10:05"));
  assertEquals(out.sent, []);
  assertEquals(out.skipped.map((x) => x.reason), ["already_sent"]);
  assertEquals(s.notified, []);
  assertEquals(s.store.messages.length, 1);
});

Deno.test("agent-tick: a due reminder becomes a card with only log_care and is marked sent", async () => {
  const s = setup([duePlant({ due_reminder_ids: [7] })], ["Time for a drink?"]);
  s.store.reminders = [reminder({ id: 7, due_at: seoul("2026-12-08T18:00").toISOString() })];
  const now = seoul("2026-12-08T18:02");
  const out = await runTick(s.deps, now);
  assertEquals(out.sent.map((x) => x.trigger), ["reminder"]);
  const m = s.store.messages[0];
  assertEquals([m.kind, m.trigger, m.dedupe_key], ["care_prompt", "reminder", "reminder:7"]);
  const p = m.payload as CarePromptPayload;
  assertEquals(p.actions, [{ id: "log_care", label: "I watered you" }]);
  assertEquals([p.reminder_id, p.care_kind, p.title], [7, "watered", "Water me now?"]);
  assertEquals([s.store.reminders[0].sent_at, s.store.reminders[0].sent_message_id], [now.toISOString(), m.id]);
  await runTick(s.deps, seoul("2026-12-08T18:07"));
  assertEquals(s.store.messages.length, 1);
});

Deno.test("agent-tick: a reminder whose message exists but was not marked sent is closed", async () => {
  const s = setup([duePlant({ due_reminder_ids: [7] })]);
  s.store.reminders = [reminder({ id: 7, due_at: seoul("2026-12-08T18:00").toISOString() })];
  const msg = await s.store.insertPlantMessage({
    plant_id: PLANT_ID,
    role: "plant",
    kind: "care_prompt",
    trigger: "reminder",
    content: "Water me now?",
    payload: {},
    dedupe_key: "reminder:7",
    based_on_reading_at: null,
    model: null,
    tokens_in: null,
    tokens_out: null,
    error: null,
  });
  await runTick(s.deps, seoul("2026-12-08T18:05"));
  assertEquals(s.store.reminders[0].sent_message_id, msg!.id);
  assertEquals(s.claude.prompts.length, 0);
});

Deno.test("agent-tick: Sunday evening stores the weekly insight and announces it", async () => {
  const s = setup([duePlant({ check_in_mode: "changes_only" })], ["I noticed I get chilly at night!"]);
  s.store.hourly = seoulWeek("2026-12-07", 7, (d, h) => ({
    temp: d < 3 && h < 6 ? 15 : 22,
    hum: 50,
    lux: h >= 8 && h < 18 ? 2000 : 0,
    soil: 60,
  }));
  const out = await runTick(s.deps, seoul("2026-12-13T19:05"));
  assertEquals(out.sent.map((x) => x.trigger), ["insight"]);
  const ins = s.store.insights[0];
  assertEquals([ins.kind, ins.title, ins.period_start, ins.period_end], [
    "temperature",
    "I get chilly at night",
    "2026-12-07",
    "2026-12-13",
  ]);
  const m = s.store.messages[0];
  assertEquals([m.trigger, m.dedupe_key, m.payload.insight_id], ["insight", "insight:2026-12-07", ins.id]);
  assertEquals(ins.message_id, m.id);
  assertStringIncludes(s.claude.prompts[0].messages[0].content, "This week's finding: I get chilly at night.");
});

Deno.test("agent-tick: no insight without 3 days of readings", async () => {
  const s = setup([duePlant({ check_in_mode: "changes_only" })]);
  s.store.hourly = seoulWeek("2026-12-12", 2, () => ({ temp: 22 }));
  const out = await runTick(s.deps, seoul("2026-12-13T19:05"));
  assertEquals(out.skipped, [{ plant_id: PLANT_ID, trigger: "insight", reason: "not_enough_data" }]);
  assertEquals(s.store.insights, []);
  assertEquals(s.store.messages, []);
});

Deno.test("agent-tick: one plant's failure does not stop the others", async () => {
  const s = setup([duePlant({ ...THIRSTY, plant_id: OTHER_ID }), duePlant(THIRSTY)], ["Water please!"]);
  s.store.failContext.add(OTHER_ID);
  const out = await runTick(s.deps, seoul("2026-12-08T09:05"));
  assertEquals(out.plants, 2);
  assertEquals(out.errors, [{ plant_id: OTHER_ID, error: "context unavailable" }]);
  assertEquals(out.sent.map((x) => x.plant_id), [PLANT_ID]);
  assertEquals(s.store.released, [OTHER_ID, PLANT_ID], "both leases are given back");
  assertEquals(s.store.states.has(OTHER_ID), false, "the failed plant keeps its old state, so it is retried");
});

Deno.test("agent-tick: a failing push hook never fails the tick", async () => {
  const s = setup([duePlant(THIRSTY)], ["Water please!"], {
    makeNotifier: () => () => Promise.reject(new Error("apns down")),
  });
  const out = await runTick(s.deps, seoul("2026-12-08T09:05"));
  assertEquals(out.sent, [{ plant_id: PLANT_ID, message_id: 100, trigger: "mood_change", pushed: 0 }]);
  assert(s.logs.some((l) => l.event === "notify_failed" && l.error === "apns down"));
});

Deno.test("agent-tick: plant_id ticks one plant", async () => {
  const s = setup([duePlant({ ...THIRSTY, plant_id: OTHER_ID }), duePlant(THIRSTY)], ["Water please!"]);
  const out = await runTick(s.deps, seoul("2026-12-08T09:05"), PLANT_ID);
  assertEquals(out.plants, 1);
  assertEquals(s.store.messages.map((m) => m.plant_id), [PLANT_ID]);
});

Deno.test("agent-tick: during quiet hours nothing is written and the need is held", async () => {
  const s = setup([duePlant({ ...THIRSTY, has_messages: false })]);
  const out = await runTick(s.deps, seoul("2026-12-09T02:00"));
  assertEquals(out.sent, []);
  assertEquals(out.skipped.map((x) => `${x.trigger}:${x.reason}`), [
    "mood_change:held_for_summary",
    "welcome:quiet_hours",
  ]);
  assertEquals(s.store.states.get(PLANT_ID)?.held_needs, ["thirsty"]);
  assertEquals(s.claude.prompts.length, 0);
});

Deno.test("agent-tick: quiet hours starting during slow model calls stop later writes and hold the need", async () => {
  let t = 0;
  const s = setup(
    [duePlant({
      ...THIRSTY,
      mood_since: seoul("2026-12-08T20:50").toISOString(),
      has_messages: false,
      quiet_start: "21:01:00",
    })],
    ["Hello!", "I'm thirsty."],
    { clock: () => t },
  );
  const slow = s.claude.fetch!;
  s.deps.anthropic = {
    ...s.claude,
    budgetMs: 60_000,
    fetch: (url, init) => {
      t += 35_000;
      return slow(url, init);
    },
  };
  const out = await runTick(s.deps, seoul("2026-12-08T21:00"));
  assertEquals(out.sent.map((x) => x.trigger), ["welcome"]);
  assertEquals(s.store.messages.map((m) => m.trigger), ["welcome"]);
  assertEquals(s.notified.map((n) => n.message.trigger), ["welcome"]);
  assert(out.skipped.some((x) => x.trigger === "mood_change" && x.reason === "quiet_hours"));
  assertEquals(s.store.states.get(PLANT_ID)?.held_needs, ["thirsty"]);
  assertEquals(s.store.states.get(PLANT_ID)?.last_mood, "thirsty");
});

Deno.test("agent-tick: a tick that reaches quiet hours before generating skips the model call", async () => {
  let t = 0;
  const s = setup([duePlant({ has_messages: false, quiet_start: "18:06:00" })], ["Hello!"], {
    clock: () => (t += 61_000),
  });
  const out = await runTick(s.deps, seoul("2026-12-08T18:05"));
  assertEquals(out.sent, []);
  assertEquals(s.claude.prompts.length, 0);
  assert(out.skipped.some((x) => x.trigger === "welcome" && x.reason === "quiet_hours"));
});

Deno.test("agent-tick: the morning summary carries the held needs and a card while still thirsty", async () => {
  const s = setup([duePlant({ ...THIRSTY, last_mood: "thirsty", held_needs: ["thirsty"] })], ["Good morning!"]);
  await runTick(s.deps, seoul("2026-12-09T07:00"));
  const m = s.store.messages[0];
  assertEquals([m.trigger, m.kind, m.dedupe_key], ["summary", "care_prompt", "summary:2026-12-09"]);
  assertEquals(m.payload.held_needs, ["thirsty"]);
  assertEquals((m.payload as CarePromptPayload).actions.map((a) => a.id), ["log_care", "remind"]);
  assertEquals(s.store.states.get(PLANT_ID)?.held_needs, []);
});

Deno.test("agent-tick: check-ins, welcome and the recovery note are plain texts with suggestions", async () => {
  const s = setup([duePlant({ check_in_mode: "three_daily" })], ["Hello from my spot!"]);
  await runTick(s.deps, seoul("2026-12-08T12:31"));
  const m = s.store.messages[0];
  assertEquals([m.trigger, m.kind, m.dedupe_key, m.payload.mood], [
    "check_in",
    "text",
    "check_in:2026-12-08:midday",
    "thriving",
  ]);
  assert(Array.isArray(m.payload.suggestions));
  assertStringIncludes(s.claude.prompts[0].messages[0].content, "It is your midday check-in.");

  const r = setup([duePlant({
    last_mood: "thirsty",
    last_mood_since: seoul("2026-12-08T09:00").toISOString(),
    last_care_at: seoul("2026-12-08T13:00").toISOString(),
  })], [500, 500]);
  await runTick(r.deps, seoul("2026-12-08T14:00"));
  const rec = r.store.messages[0];
  assertEquals([rec.trigger, rec.kind, rec.payload.mood], ["mood_change", "text", "thriving"]);
  assertStringIncludes(rec.content, "Thank you, I feel great again!");
});

Deno.test("agent-tick: a lease failure leaves other plants running and releases only acquired leases", async () => {
  const s = setup([duePlant(), duePlant({ plant_id: OTHER_ID, has_messages: false })], ["Hello!"]);
  const claim = s.store.claimPlant.bind(s.store);
  s.store.claimPlant = (id, seconds) => {
    if (id === PLANT_ID) throw new Error("plant gone");
    return claim(id, seconds);
  };
  const result = await runTick(s.deps, seoul("2026-12-08T18:02"));
  assertEquals(result.errors, [{ plant_id: PLANT_ID, error: "plant gone" }]);
  assertEquals(result.sent.map((m) => m.plant_id), [OTHER_ID]);
  assertEquals(s.store.released, [OTHER_ID]);
});

Deno.test("agent-tick: watering during context loading cancels the reminder before insert and push", async () => {
  const s = setup([duePlant({ due_reminder_ids: [7] })], ["Drink?"]);
  s.store.reminders = [reminder()];
  const load = s.store.loadPlantContext.bind(s.store);
  s.store.loadPlantContext = (id, now) => {
    s.store.reminders[0].cancelled_at = now.toISOString();
    return load(id, now);
  };
  const result = await runTick(s.deps, seoul("2026-12-08T18:02"));
  assertEquals([result.sent, result.errors, s.store.messages, s.notified], [[], [], [], []]);
  assertEquals(result.skipped.map((s) => s.reason), ["not_pending"]);
  assertEquals(s.store.reminders[0].sent_message_id, null);
});

Deno.test("agent-tick: an unannounced insight is resumed exactly once after the message write fails", async () => {
  const s = setup([duePlant()], ["My readings", "My readings"]);
  s.store.hourly = seoulWeek("2026-12-07", 3, () => ({ temp: 21, hum: 50, lux: 1100 }));
  const insert = s.store.insertPlantMessage.bind(s.store);
  s.store.insertPlantMessage = () => Promise.reject(new Error("write failed"));
  const failed = await runTick(s.deps, seoul("2026-12-13T19:00"));
  assertEquals(failed.errors, [{ plant_id: PLANT_ID, error: "write failed" }]);
  assertEquals(s.store.insights[0].message_id, null);
  s.store.hourly = [];
  s.store.insertPlantMessage = insert;
  const retry = await runTick(s.deps, seoul("2026-12-13T19:05"));
  assertEquals(retry.sent.map((s) => s.trigger), ["insight"]);
  const repeat = await runTick(s.deps, seoul("2026-12-13T19:10"));
  assertEquals(repeat.sent, []);
  assertEquals([s.store.insights.length, s.store.messages.length, s.notified.length], [1, 1, 1]);
  assertEquals(s.store.insights[0].message_id, s.store.messages[0].id);
  assertEquals(s.store.messages[0].payload.insight_id, s.store.insights[0].id);
});

Deno.test("agent-tick: the database's Havana quiet hours hold a need without generating or pushing", async () => {
  const s = setup([]);
  s.store.agentDuePlants = () =>
    Promise.resolve([duePlant({
      ...THIRSTY,
      timezone: "America/Havana",
      local_now: "2026-12-14T22:05:00",
      in_quiet_hours: true,
      mood_since: "2026-12-15T02:02:00Z",
    })]);
  const out = await runTick(s.deps, new Date("2026-12-15T02:05:00Z"));
  assertEquals([out.errors, out.sent, s.store.messages, s.claude.prompts, s.notified], [[], [], [], [], []]);
  assertEquals(s.store.states.get(PLANT_ID)?.held_needs, ["thirsty"]);
  assert(out.skipped.some((x) => x.reason === "held_for_summary"));
});

Deno.test("agent-tick: a database minute change during generation rechecks quiet hours before insert", async () => {
  let elapsed = 0;
  const s = setup([], ["I need a drink."], { clock: () => elapsed });
  s.store.agentDuePlants = () =>
    Promise.resolve([duePlant({
      ...THIRSTY,
      timezone: "UTC",
      local_now: "2026-12-14T21:59:59.500000",
      mood_since: "2026-12-15T01:57:00Z",
    })]);
  const fetch = s.claude.fetch!;
  s.claude.fetch = (...args) => {
    elapsed = 500;
    return fetch(...args);
  };
  s.store.quietAt = (id, at) => {
    assertEquals([id, at.toISOString()], [PLANT_ID, "2026-12-15T02:00:00.000Z"]);
    return Promise.resolve(true);
  };
  const out = await runTick(s.deps, new Date("2026-12-15T01:59:59.500Z"));
  assertEquals(s.claude.prompts.length, 1);
  assertStringIncludes(s.claude.prompts[0].system, "2026-12-14 21:59");
  assertEquals([out.errors, out.sent, s.store.messages, s.notified], [[], [], [], []]);
  assertEquals(s.store.states.get(PLANT_ID)?.held_needs, ["thirsty"]);
});

Deno.test("agent-tick: daytime quiet hours use time-neutral language in the prompt and fallback", async () => {
  const s = setup([duePlant({
    ...THIRSTY,
    quiet_start: "13:00",
    quiet_end: "15:00",
    mood_since: seoul("2026-12-08T14:20").toISOString(),
    last_mood: "thirsty",
    held_needs: ["thirsty"],
  })], [500, 500]);
  const out = await runTick(s.deps, seoul("2026-12-08T15:00"));
  assertEquals(out.sent.map((x) => x.trigger), ["summary"]);
  const prompt = s.claude.prompts[0].messages[0].content;
  const fallback = s.store.messages[0].content;
  assertStringIncludes(prompt, "during quiet hours");
  assertStringIncludes(fallback, "During quiet hours I was a little thirsty.");
  assert(!/morning|overnight/i.test(prompt + fallback));
});

Deno.test("agent-tick: quiet hours starting during the subscription lookup keep the message and hold the need", async () => {
  let elapsed = 0;
  const s = setup([], ["I need a drink."], {
    clock: () => elapsed,
    makeNotifier: () => async (input) => {
      s.notified.push(input);
      elapsed = 400;
      return await input.quietAtDelivery() ? HELD_FOR_QUIET : 1;
    },
  });
  s.store.agentDuePlants = () =>
    Promise.resolve([duePlant({
      ...THIRSTY,
      timezone: "UTC",
      local_now: "2026-12-14T21:59:59.800000",
      mood_since: "2026-12-14T21:58:00Z",
    })]);
  const asked: string[] = [];
  s.store.quietAt = (_id, at) => {
    asked.push(at.toISOString());
    return Promise.resolve(at.getTime() >= Date.parse("2026-12-14T22:00:00Z"));
  };
  const out = await runTick(s.deps, new Date("2026-12-14T21:59:59.800Z"));
  assertEquals(out.errors, []);
  assertEquals(s.store.messages.map((m) => m.trigger), ["mood_change"]);
  assertEquals(out.sent.map(({ trigger, pushed, held_for_quiet }) => ({ trigger, pushed, held_for_quiet })), [
    { trigger: "mood_change", pushed: 0, held_for_quiet: true },
  ]);
  assertEquals(asked, ["2026-12-14T22:00:00.200Z"]);
  assertEquals(s.store.states.get(PLANT_ID)?.held_needs, ["thirsty"]);
});

Deno.test("agent-tick: the delivery check sees quiet settings changed within the tick minute", async () => {
  const s = setup([duePlant(THIRSTY)], ["Water please!"], {
    clock: () => 0,
    makeNotifier: () => async (input) => {
      s.store.plants[0].quiet_start = "09:00:00";
      return await input.quietAtDelivery() ? HELD_FOR_QUIET : 1;
    },
  });
  const out = await runTick(s.deps, seoul("2026-12-08T09:05"));
  assertEquals(out.errors, []);
  assertEquals(s.store.messages.map((m) => m.trigger), ["mood_change"]);
  assertEquals(out.sent.map((item) => item.pushed), [0]);
  assertEquals(s.store.states.get(PLANT_ID)?.held_needs, ["thirsty"]);
});
