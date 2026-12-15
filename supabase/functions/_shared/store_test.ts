import { assert, assertEquals, assertRejects } from "@std/assert";
import { CONTEXT_ROWS_FILTER, type Db, StoreError, SupabaseAgentStore } from "./store.ts";
import type { NewPlantMessage } from "./types.ts";

interface Recorded {
  kind: "from" | "rpc";
  target: string;
  args?: Record<string, unknown>;
  calls: { name: string; args: unknown[] }[];
}
type Result = { data?: unknown; error?: { message: string; code?: string; details?: string } | null; count?: number };

function fakeDb(respond: (q: Recorded) => Result = () => ({ data: [] })) {
  const queries: Recorded[] = [];
  const chain = (rec: Recorded): unknown => {
    const proxy: unknown = new Proxy({}, {
      get(_t, prop) {
        if (prop === "then") {
          return (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) =>
            Promise.resolve().then(() => ({ data: null, error: null, ...respond(rec) })).then(ok, fail);
        }
        return (...args: unknown[]) => {
          rec.calls.push({ name: String(prop), args });
          return proxy;
        };
      },
    });
    return proxy;
  };
  const db: Db = {
    from(target) {
      const rec: Recorded = { kind: "from", target, calls: [] };
      queries.push(rec);
      return chain(rec);
    },
    rpc(target, args) {
      const rec: Recorded = { kind: "rpc", target, args, calls: [] };
      queries.push(rec);
      return chain(rec);
    },
  };
  return { db, queries };
}

const has = (q: Recorded, name: string, ...args: unknown[]) =>
  q.calls.some((c) => c.name === name && JSON.stringify(c.args) === JSON.stringify(args));

const PLANT = "00000000-0000-4000-8000-0000000000b1";

const MESSAGE: NewPlantMessage = {
  plant_id: PLANT,
  role: "plant",
  kind: "text",
  trigger: "check_in",
  content: "Good morning!",
  payload: { mood: "thriving" },
  dedupe_key: "check_in:2026-12-08:morning",
  based_on_reading_at: null,
  model: null,
  tokens_in: null,
  tokens_out: null,
  error: "ANTHROPIC_API_KEY is not set",
};

Deno.test("store: insertPlantMessage returns the row, or null for a duplicate dedupe_key", async () => {
  const ok = fakeDb(() => ({ data: { id: 130, ...MESSAGE } }));
  const row = await new SupabaseAgentStore(ok.db).insertPlantMessage(MESSAGE);
  assertEquals(row?.id, 130);
  const [q] = ok.queries;
  assertEquals([q.target, q.calls.map((c) => c.name)], ["chat_messages", ["insert", "select", "single"]]);
  assertEquals(q.calls[0].args[0], MESSAGE);

  const dup = fakeDb(() => ({ error: { message: "duplicate key", code: "23505" } }));
  assertEquals(await new SupabaseAgentStore(dup.db).insertPlantMessage(MESSAGE), null);
  assertEquals(
    await new SupabaseAgentStore(dup.db).insertPlantMessage({
      ...MESSAGE,
      trigger: "care_thanks",
      payload: { care_event_ids: [41] },
      dedupe_key: null,
    }),
    null,
  );

  const err = await assertRejects(
    () => new SupabaseAgentStore(dup.db).insertPlantMessage({ ...MESSAGE, dedupe_key: null }),
    StoreError,
  );
  assertEquals(err.code, "23505");
});

Deno.test("store: careLogApply sends every argument and surfaces the database error code", async () => {
  const { db, queries } = fakeDb(() => ({ data: { replayed: false, events: [], messages: [] } }));
  const res = await new SupabaseAgentStore(db).careLogApply({
    ownerId: "u1",
    plantId: PLANT,
    kinds: ["watered"],
    idempotencyKey: "6f1c2b7e-1d2a-4c55-9d1e-7b1f0c9b2a10",
  });
  assertEquals(res.replayed, false);
  assertEquals(queries[0].target, "care_log_apply");
  assertEquals(queries[0].args, {
    p_owner_id: "u1",
    p_plant_id: PLANT,
    p_kinds: ["watered"],
    p_occurred_at: null,
    p_note: null,
    p_source: null,
    p_source_message_id: null,
    p_idempotency_key: "6f1c2b7e-1d2a-4c55-9d1e-7b1f0c9b2a10",
  });

  const bad = fakeDb(() => ({ error: { message: "invalid_kinds", code: "22023" } }));
  const e = await assertRejects(
    () => new SupabaseAgentStore(bad.db).careLogApply({ ownerId: "u1", plantId: PLANT, kinds: [] }),
    StoreError,
  );
  assertEquals([e.code, e.dbMessage], ["22023", "invalid_kinds"]);
});

Deno.test("store: reminderSet maps its arguments and returns the row", async () => {
  const { db, queries } = fakeDb(() => ({ data: { id: 3, kind: "watered" } }));
  const r = await new SupabaseAgentStore(db).reminderSet({
    ownerId: "u1",
    plantId: PLANT,
    dueAt: "2026-12-08T09:00:00Z",
    sourceMessageId: 118,
    idempotencyKey: "reminder-118",
  });
  assertEquals(r.id, 3);
  assertEquals(queries[0].args, {
    p_owner_id: "u1",
    p_plant_id: PLANT,
    p_due_at: "2026-12-08T09:00:00Z",
    p_source_message_id: 118,
    p_kind: null,
    p_idempotency_key: "reminder-118",
  });
  assert(has(queries[0], "single"));
  await new SupabaseAgentStore(db).reminderSet({
    ownerId: "u1",
    plantId: PLANT,
    dueAt: "2026-12-08T09:00:00Z",
    sourceMessageId: 118,
  });
  assertEquals(queries[1].args, { ...queries[0].args, p_idempotency_key: null });
});

Deno.test("store: listContextMessages filters context rows before the id and returns them oldest first", async () => {
  const { db, queries } = fakeDb(() => ({ data: [{ id: 9 }, { id: 4 }] }));
  const rows = await new SupabaseAgentStore(db).listContextMessages(PLANT, 10, 12);
  assertEquals(rows.map((r) => r.id), [4, 9]);
  const q = queries[0];
  assert(has(q, "eq", "plant_id", PLANT));
  assert(has(q, "lt", "id", 10));
  assert(has(q, "or", CONTEXT_ROWS_FILTER));
  assert(has(q, "order", "id", { ascending: false }));
  assert(has(q, "limit", 12));
});

Deno.test("store: appendCareLogMessage appends once and leaves a missing record alone", async () => {
  const { db, queries } = fakeDb((q) => (q.calls[0].name === "select" ? { data: [{ message_ids: [121] }] } : {}));
  const store = new SupabaseAgentStore(db);
  await store.appendCareLogMessage(PLANT, "key-12345", 122);
  assertEquals(queries.length, 2);
  assert(has(queries[1], "update", { message_ids: [121, 122] }));
  assert(has(queries[1], "eq", "idempotency_key", "key-12345"));

  const again = fakeDb(() => ({ data: [{ message_ids: [121, 122] }] }));
  await new SupabaseAgentStore(again.db).appendCareLogMessage(PLANT, "key-12345", 122);
  assertEquals(again.queries.length, 1, "already appended: no update");

  const none = fakeDb(() => ({ data: [] }));
  await new SupabaseAgentStore(none.db).appendCareLogMessage(PLANT, "key-12345", 122);
  assertEquals(none.queries.length, 1);
});

Deno.test("store: markReminderSent only updates a pending reminder", async () => {
  const sent = fakeDb(() => ({ data: [{ id: 5 }] }));
  assert(await new SupabaseAgentStore(sent.db).markReminderSent(5, 140, new Date("2026-12-08T09:00:00Z")));
  const q = sent.queries[0];
  assert(has(q, "update", { sent_at: "2026-12-08T09:00:00.000Z", sent_message_id: 140 }));
  assert(has(q, "is", "sent_at", null) && has(q, "is", "cancelled_at", null));
  const gone = fakeDb(() => ({ data: [] }));
  assertEquals(await new SupabaseAgentStore(gone.db).markReminderSent(5, 140, new Date()), false);
});

Deno.test("store: countModelMessages counts Claude-written rows of a trigger since a time", async () => {
  const { db, queries } = fakeDb(() => ({ count: 4 }));
  assertEquals(
    await new SupabaseAgentStore(db).countModelMessages(PLANT, "care_thanks", new Date("2026-12-07T09:00:00Z")),
    4,
  );
  const q = queries[0];
  assert(has(q, "select", "id", { count: "exact", head: true }));
  assert(has(q, "eq", "trigger", "care_thanks"));
  assert(has(q, "not", "model", "is", null));
  assert(has(q, "gte", "created_at", "2026-12-07T09:00:00.000Z"));
});

const PLANT_ROW = {
  id: PLANT,
  owner_id: "u1",
  nickname: "Sparks",
  location: "Living room",
  timezone: "Asia/Seoul",
  created_at: "2026-11-01T00:00:00Z",
  chat_last_read_id: 5,
  profile: { common_name: "Peace lily", scientific_name: "Spathiphyllum wallisii", care_notes: "Keep moist." },
};

Deno.test("store: getPlant flattens the profile; null when not found", async () => {
  const { db } = fakeDb(() => ({ data: [PLANT_ROW] }));
  const p = await new SupabaseAgentStore(db).getPlant(PLANT);
  assertEquals(p, {
    id: PLANT,
    owner_id: "u1",
    nickname: "Sparks",
    location: "Living room",
    timezone: "Asia/Seoul",
    created_at: "2026-11-01T00:00:00Z",
    chat_last_read_id: 5,
    commonName: "Peace lily",
    scientificName: "Spathiphyllum wallisii",
    careNotes: "Keep moist.",
  });
  assertEquals(await new SupabaseAgentStore(fakeDb(() => ({ data: [] })).db).getPlant(PLANT), null);
});

Deno.test("store: loadPlantContext without a device; a missing mood view or care_overview is logged, not fatal", async () => {
  const logs: Record<string, unknown>[] = [];
  const { db, queries } = fakeDb((q) => {
    if (q.target === "plants") return { data: [PLANT_ROW] };
    if (q.target === "effective_thresholds") return { data: { soil_pct: { low: 35 } } };
    if (q.target === "plant_mood_v") {
      return { error: { message: 'relation "plant_mood_v" does not exist', code: "42P01" } };
    }
    if (q.target === "care_overview") return { error: { message: "function does not exist", code: "PGRST202" } };
    if (q.target === "care_events") return { data: [{ id: 1, kind: "watered" }] };
    return { data: [] };
  });
  const ctx = await new SupabaseAgentStore(db, (e) => logs.push(e)).loadPlantContext(
    PLANT,
    new Date("2026-12-08T09:05:00Z"),
  );
  assertEquals([ctx.nickname, ctx.commonName, ctx.timezone], ["Sparks", "Peace lily", "Asia/Seoul"]);
  assertEquals([ctx.mood, ctx.care, ctx.status, ctx.latest], [null, null, null, null]);
  assertEquals(ctx.recentCare?.length, 1);
  assertEquals(ctx.thresholds, { soil_pct: { low: 35 } });
  assertEquals(logs.map((l) => l.part).sort(), ["care_overview", "mood"]);
  assert(!queries.some((q) => q.target === "readings_v"), "no reading queries without a device");
  const care = queries.find((q) => q.target === "care_events")!;
  assert(has(care, "gte", "occurred_at", "2026-11-24T09:05:00.000Z"), "recent care covers 14 days");
});

Deno.test("store: loadPlantContext with a device reads the latest trusted reading and the summaries", async () => {
  const { db, queries } = fakeDb((q) => {
    if (q.target === "plants") return { data: [PLANT_ROW] };
    if (q.target === "devices") return { data: [{ id: "dev-1" }] };
    if (q.target === "readings_v") return { data: [{ recorded_at: "2026-12-08T09:04:00Z", soil_pct: 41 }] };
    if (q.target === "plant_mood_v") return { data: [{ mood: "thriving" }] };
    if (q.target === "care_overview") return { data: { streak_days: 3 } };
    return { data: [] };
  });
  const ctx = await new SupabaseAgentStore(db).loadPlantContext(PLANT, new Date("2026-12-08T09:05:00Z"));
  assertEquals(ctx.latest?.soil_pct, 41);
  assertEquals(ctx.mood?.mood, "thriving");
  assertEquals(ctx.care?.streak_days, 3);
  const latest = queries.find((q) => q.target === "readings_v")!;
  assert(has(latest, "eq", "device_id", "dev-1"));
  assert(has(latest, "in", "clock_source", ["ntp", "backfilled"]));
  const daily = queries.find((q) => q.target === "readings_daily_v")!;
  assert(has(daily, "gte", "bucket", "2026-12-02") && has(daily, "lte", "bucket", "2026-12-08"));
});

Deno.test("store: loadPlantContext for an unknown plant throws P0002", async () => {
  const e = await assertRejects(
    () => new SupabaseAgentStore(fakeDb(() => ({ data: [] })).db).loadPlantContext(PLANT, new Date()),
    StoreError,
  );
  assertEquals(e.code, "P0002");
});

Deno.test("store: insertInsight is null on the one-per-week conflict; saveAgentState upserts by plant", async () => {
  const dup = fakeDb(() => ({ error: { message: "duplicate", code: "23505" } }));
  assertEquals(
    await new SupabaseAgentStore(dup.db).insertInsight({
      plant_id: PLANT,
      kind: "light",
      title: "Short days",
      body: "Days are short.",
      period_start: "2026-12-07",
      period_end: "2026-12-13",
    }),
    null,
  );
  const { db, queries } = fakeDb(() => ({}));
  await new SupabaseAgentStore(db).saveAgentState({
    plant_id: PLANT,
    last_mood: "thirsty",
    last_mood_since: "2026-12-08T06:00:00Z",
    held_needs: [],
    last_tick_at: "2026-12-08T09:05:00Z",
  });
  const call = queries[0].calls[0];
  assertEquals(call.name, "upsert");
  assertEquals((call.args[0] as Record<string, unknown>).last_mood, "thirsty");
  assertEquals(call.args[1], { onConflict: "plant_id" });
});

Deno.test("store: push subscriptions are listed active only and disabled once", async () => {
  const { db, queries } = fakeDb(() => ({ data: [] }));
  const store = new SupabaseAgentStore(db);
  await store.listPushSubscriptions("u1");
  await store.disablePushSubscription(9, new Date("2026-12-08T09:05:00Z"));
  assert(has(queries[0], "eq", "owner_id", "u1") && has(queries[0], "is", "disabled_at", null));
  assert(has(queries[1], "update", { disabled_at: "2026-12-08T09:05:00.000Z" }));
  assert(has(queries[1], "is", "disabled_at", null));
});
