import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  buildContextBlock,
  condenseHourly,
  contextLine,
  contextLines,
  contextLinesBlock,
  hourlyWindowStart,
  type PlantContext,
  type StatusRow,
  type SummaryRow,
} from "./context.ts";
import { fallbackReply } from "./fallbacks.ts";
import { intlTimeZone, localDateWindow } from "./time.ts";

const STATUS: StatusRow = {
  overall: "needs_attention",
  overall_label: "Needs attention",
  summary: "Soil is getting dry, water soon",
  temperature_status: "ok",
  temperature_label: "Just right",
  humidity_status: "ok",
  humidity_label: "Just right",
  light_status: "ok",
  light_label: "Just right",
  soil_status: "low",
  soil_label: "Getting dry",
  soil_calibrated: true,
  device_status: "online",
  latest_reading_at: "2026-11-16T05:04:00Z",
  issues: ["soil"],
};

function summary(bucket: string, temp: number | null, n = 60): SummaryRow {
  return {
    bucket,
    temperature_c_n: temp === null ? 0 : n,
    temperature_c_avg: temp,
    temperature_c_min: temp === null ? null : temp - 1,
    temperature_c_max: temp === null ? null : temp + 1,
    humidity_pct_n: n,
    humidity_pct_avg: 50,
    humidity_pct_min: 45,
    humidity_pct_max: 55,
    lux_n: n,
    lux_avg: 1000,
    lux_min: 0,
    lux_max: 3000,
    soil_raw_n: n,
    soil_pct_avg: 40,
    soil_pct_min: 35,
    soil_pct_max: 45,
  };
}

const NOW = new Date("2026-11-16T05:05:00Z");

function ctx(overrides: Partial<PlantContext> = {}): PlantContext {
  return {
    nickname: "Lily",
    location: "Living room",
    timezone: "Asia/Seoul",
    commonName: "Peace lily",
    scientificName: "Spathiphyllum wallisii",
    careNotes: "Keep moist, not soggy.",
    thresholds: { soil_pct: { low: 35 } },
    status: STATUS,
    latest: {
      recorded_at: "2026-11-16T05:04:00Z",
      temperature_c: 23.44,
      humidity_pct: 48.2,
      lux: 1520,
      soil_pct: null,
    },
    hourly: [summary("2026-11-16T04:00:00Z", 22), summary("2026-11-16T03:00:00Z", 24)],
    daily: [summary("2026-11-15", 21), summary("2026-11-14", 20)],
    now: NOW,
    ...overrides,
  };
}

Deno.test("context block: local time, status, measurements, summaries, thresholds, care notes", () => {
  const block = buildContextBlock(ctx());
  assertStringIncludes(block, "LOCAL TIME: Monday 2026-11-16 14:05 (Asia/Seoul)");
  assertStringIncludes(block, "PLANT: Lily, Peace lily (Spathiphyllum wallisii), location: Living room");
  assertStringIncludes(block, "STATUS: Needs attention (needs_attention). Soil is getting dry, water soon");
  assertStringIncludes(block, "soil: Getting dry (low)");
  assertStringIncludes(block, "1 min ago");
  assertStringIncludes(block, "temperature 23.4 °C");
  assertStringIncludes(block, "soil moisture unknown");
  assertStringIncludes(block, '"soil_pct":{"low":35}');
  assertStringIncludes(block, "CARE NOTES: Keep moist, not soggy.");
  const days = block.split("\n").filter((l) => /^ {2}2026-11-1\d:/.test(l));
  assertEquals(days.map((l) => l.slice(2, 12)), ["2026-11-14", "2026-11-15"]);
});

Deno.test("context block: is a pure function of its input", () => {
  assertEquals(buildContextBlock(ctx()), buildContextBlock(ctx()));
});

Deno.test("context block: no device and no readings", () => {
  const block = buildContextBlock(ctx({ status: null, latest: null, hourly: [], daily: [] }));
  assertStringIncludes(block, "STATUS: unknown");
  assertStringIncludes(block, "MEASUREMENTS: none yet");
  assertEquals(block.match(/no data/g)?.length, 5);
});

Deno.test("context block: flags an uncalibrated soil probe", () => {
  const block = buildContextBlock(ctx({ status: { ...STATUS, soil_calibrated: false, soil_status: "unknown" } }));
  assertStringIncludes(block, "not calibrated");
});

Deno.test("condenseHourly: four 6 h blocks with n-weighted averages and overall min/max", () => {
  const rows = [
    summary("2026-11-16T04:00:00Z", 20, 60),
    summary("2026-11-16T03:00:00Z", 26, 20),
    summary("2026-11-16T00:00:00Z", null),
    summary("2026-11-15T10:00:00Z", 18),
  ];
  const blocks = condenseHourly(rows, NOW, "UTC");
  assertEquals(blocks.length, 4);
  assertStringIncludes(blocks[3], "23:00–05:05");
  assertStringIncludes(blocks[3], "temperature 19 °C / 21.5 °C / 27 °C");
  assertStringIncludes(blocks[0], "temperature 17 °C / 18 °C / 19 °C");
  assertStringIncludes(blocks[1], "no data");
});

Deno.test("fallbackReply: deterministic and built from the status summary", () => {
  assertEquals(fallbackReply(STATUS), fallbackReply(STATUS));
  assertStringIncludes(fallbackReply(STATUS), "Soil is getting dry, water soon");
  assert(fallbackReply(null).length > 0);
});

Deno.test("intlTimeZone: maps PostgreSQL-only zone names to ones Intl accepts", () => {
  assertEquals(intlTimeZone("Asia/Seoul"), "Asia/Seoul");
  assertEquals(intlTimeZone("posix/Asia/Seoul"), "Asia/Seoul");
  assertEquals(intlTimeZone("right/Europe/Berlin"), "Europe/Berlin");
  assertEquals(intlTimeZone("not/a-zone"), "UTC");
});

Deno.test("context block: a posix/ timezone from the database renders in that zone", () => {
  const block = buildContextBlock(ctx({ timezone: "posix/Asia/Seoul" }));
  assertStringIncludes(block, "LOCAL TIME: Monday 2026-11-16 14:05 (Asia/Seoul)");
});

Deno.test("localDateWindow: seven local days ending today in the plant timezone", () => {
  assertEquals(localDateWindow(NOW, "Asia/Seoul", 7), { from: "2026-11-10", to: "2026-11-16" });
  assertEquals(localDateWindow(new Date("2026-11-16T02:00:00Z"), "America/Los_Angeles", 7), {
    from: "2026-11-09",
    to: "2026-11-15",
  });
  assertEquals(localDateWindow(new Date("2026-03-03T12:00:00Z"), "UTC", 7), { from: "2026-02-25", to: "2026-03-03" });
});

Deno.test("context block: LAST 7 DAYS keeps only days inside the window, never older or future buckets", () => {
  const block = buildContextBlock(ctx({
    daily: [
      summary("2026-10-01", 15),
      summary("2026-11-09", 16),
      summary("2026-11-10", 17),
      summary("2026-11-16", 18),
      summary("2026-11-17", 19),
    ],
  }));
  const days = block.split("\n").filter((l) => /^ {2}\d{4}-\d{2}-\d{2}:/.test(l)).map((l) => l.slice(2, 12));
  assertEquals(days, ["2026-11-10", "2026-11-16"]);
});

Deno.test("context block: an outage longer than a week shows no daily data instead of stale days", () => {
  const block = buildContextBlock(ctx({ daily: [summary("2026-10-01", 15), summary("2026-10-02", 16)] }));
  assertStringIncludes(block, "LAST 7 DAYS (daily min / avg / max):\n  no data");
});

Deno.test("condenseHourly: block edges sit on hourly bucket starts and cover every reading of the last 24 h", () => {
  const blocks = condenseHourly(
    [
      summary("2026-11-15T04:00:00Z", 10),
      summary("2026-11-15T05:00:00Z", 31),
      summary("2026-11-15T10:00:00Z", 32),
      summary("2026-11-15T11:00:00Z", 33),
      summary("2026-11-15T22:00:00Z", 34),
      summary("2026-11-15T23:00:00Z", 35),
      summary("2026-11-16T05:00:00Z", 36),
    ],
    NOW,
    "UTC",
  );
  assertEquals(blocks.map((b) => b.slice(2, 13)), ["05:00–11:00", "11:00–17:00", "17:00–23:00", "23:00–05:05"]);
  assert(
    !blocks.some((b) => b.includes(" 9 °C") || b.includes("11 °C")),
    "a bucket that ended more than 24 h ago is left out",
  );
  assertStringIncludes(blocks[0], "temperature 30 °C / 31.5 °C / 33 °C");
  assertStringIncludes(blocks[1], "temperature 32 °C / 33 °C / 34 °C");
  assertStringIncludes(blocks[2], "temperature 33 °C / 34 °C / 35 °C");
  assertStringIncludes(blocks[3], "temperature 34 °C / 35.5 °C / 37 °C");
});

Deno.test("condenseHourly: the bucket holding a reading from 23h35m ago and one from 5h35m ago are kept and placed", () => {
  const blocks = condenseHourly([summary("2026-11-15T05:00:00Z", 37), summary("2026-11-15T23:00:00Z", 40)], NOW, "UTC");
  assertStringIncludes(blocks[0], "37 °C");
  assertStringIncludes(blocks[3], "40 °C");
});

Deno.test("hourlyWindowStart: the hourly query starts at the bucket containing now - 24 h", () => {
  assertEquals(hourlyWindowStart(NOW).toISOString(), "2026-11-15T05:00:00.000Z");
  assertEquals(hourlyWindowStart(new Date("2026-11-16T05:00:00Z")).toISOString(), "2026-11-15T05:00:00.000Z");
});

const MOOD = {
  plant_id: "00000000-0000-4000-8000-0000000000b1",
  mood: "thirsty" as const,
  headline: "A little thirsty",
  detail: "Soil is drying out, light and air are fine",
  metric: "soil" as const,
  since: "2026-11-16T02:00:00Z",
  based_on_reading_at: "2026-11-16T05:04:00Z",
  in_quiet_hours: false,
  computed_at: "2026-11-16T05:05:00Z",
};

const CARE = {
  plant_id: MOOD.plant_id,
  timezone: "Asia/Seoul",
  today: "2026-11-16",
  streak_days: 13,
  streak_since: "2026-11-04",
  week: [],
  last_event: null,
  next_water_at: "2026-11-18T00:00:00Z",
  next_water_hint: "In about 2 days",
  upcoming: [
    {
      kind: "watered" as const,
      title: "Water",
      due_at: "2026-11-18T00:00:00Z",
      hint: "In about 2 days",
      reason: "soil_drying" as const,
    },
  ],
  counts_30d: { watered: 9, misted: 3, fertilised: 1, repotted: 0, moved: 1 },
  last_by_kind: { watered: null, misted: null, fertilised: null, repotted: null, moved: null },
};

Deno.test("context block: mood, streak, recent care and upcoming care when given", () => {
  const block = buildContextBlock(ctx({
    mood: MOOD,
    care: CARE,
    recentCare: [{
      id: 41,
      plant_id: MOOD.plant_id,
      kind: "watered",
      note: "By the window",
      occurred_at: "2026-11-15T09:05:00Z",
      source: "chat",
      source_message_id: 7,
      created_at: "2026-11-15T09:05:00Z",
    }],
  }));
  assertStringIncludes(
    block,
    "MOOD: A little thirsty (thirsty, since Monday 2026-11-16 11:00). Soil is drying out, light and air are fine",
  );
  assertStringIncludes(block, "CARE STREAK: 13 days, since 2026-11-04");
  assertStringIncludes(
    block,
    "RECENT CARE (newest first):\n  Sunday 2026-11-15 18:05 watered (20 h ago, logged from the chat), note: By the window",
  );
  assertStringIncludes(block, "UPCOMING CARE:\n  Water: In about 2 days (due Wednesday 2026-11-18 09:00)");
  assert(block.indexOf("MOOD:") < block.indexOf("STATUS:"), "mood comes before the status");
  assert(block.indexOf("UPCOMING CARE") < block.indexOf("THRESHOLDS"), "care comes before the thresholds");
});

Deno.test("context block: quiet hours, no recent care and nothing upcoming", () => {
  const block = buildContextBlock(ctx({
    mood: {
      ...MOOD,
      mood: "resting",
      headline: "Resting",
      detail: "Quiet hours, everything is fine",
      in_quiet_hours: true,
      since: null,
    },
    care: { ...CARE, streak_days: 1, streak_since: "2026-11-16", upcoming: [], next_water_hint: "Check my soil" },
    recentCare: [],
  }));
  assertStringIncludes(block, "MOOD: Resting (resting, quiet hours now). Quiet hours, everything is fine");
  assertStringIncludes(block, "CARE STREAK: 1 day, since 2026-11-16");
  assertStringIncludes(block, "RECENT CARE: none logged in the last 14 days");
  assertStringIncludes(block, "UPCOMING CARE: nothing due. Next watering: Check my soil");
});

Deno.test("context block: without the agent parts it is the v0.1.0 block", () => {
  const block = buildContextBlock(ctx());
  for (const part of ["MOOD:", "CARE STREAK", "RECENT CARE", "UPCOMING CARE"]) assert(!block.includes(part), part);
});

type Row = Parameters<typeof contextLine>[0];
function chatRow(over: Partial<Row> & Pick<Row, "id" | "role">): Row {
  return {
    plant_id: MOOD.plant_id,
    kind: "text",
    payload: {},
    trigger: null,
    dedupe_key: null,
    content: "x",
    created_at: "2026-12-08T09:05:00Z",
    based_on_reading_at: null,
    reply_to: null,
    model: null,
    tokens_in: null,
    tokens_out: null,
    error: null,
    ...over,
  };
}

Deno.test("contextLine: events, care_logged cards and proactive plant messages; turns give null", () => {
  const tz = "Asia/Seoul";
  assertEquals(
    contextLine(chatRow({ id: 1, role: "event", kind: "event", content: "Watered and moved, 18:05" }), tz),
    "[event Tue Dec 8 18:05] Watered and moved",
  );
  assertEquals(
    contextLine(chatRow({ id: 2, role: "user", kind: "care_logged", content: "Logged: watered" }), tz),
    "[care_logged Tue Dec 8 18:05] Logged: watered",
  );
  assertEquals(
    contextLine(
      chatRow({
        id: 3,
        role: "plant",
        kind: "care_prompt",
        trigger: "mood_change",
        content: "I'm a little thirsty.\nMy soil is drying out.",
        payload: { title: "Water me today?" },
      }),
      tz,
    ),
    "[you, mood_change Tue Dec 8 18:05] I'm a little thirsty. My soil is drying out. (card: Water me today?)",
  );
  assertEquals(contextLine(chatRow({ id: 4, role: "user", content: "hi" }), tz), null);
  assertEquals(contextLine(chatRow({ id: 5, role: "plant", trigger: "reply", reply_to: 4 }), tz), null);
  const long = contextLine(chatRow({ id: 6, role: "plant", trigger: "check_in", content: "a".repeat(500) }), tz)!;
  assert(long.endsWith("...") && long.length < 260);
});

Deno.test("contextLines: id order, newest max, only context rows; block header only when there are lines", () => {
  const rows = [
    chatRow({ id: 9, role: "event", kind: "event", content: "Misted, 18:05" }),
    chatRow({ id: 2, role: "plant", trigger: "welcome", content: "Hi, I'm Sparks!" }),
    chatRow({ id: 5, role: "user", content: "typed" }),
    chatRow({ id: 7, role: "plant", trigger: "check_in", content: "Good evening!" }),
  ];
  const lines = contextLines(rows, "UTC", 2);
  assertEquals(lines, ["[you, check_in Tue Dec 8 09:05] Good evening!", "[event Tue Dec 8 09:05] Misted"]);
  assertEquals(contextLinesBlock([]), "");
  assertStringIncludes(contextLinesBlock(lines), "RECENT CHAT EVENTS (oldest first;");
  assertStringIncludes(contextLinesBlock(lines), "\n  [event Tue Dec 8 09:05] Misted");
});

Deno.test("contextLine: backdated care events and cards use the local time of care", () => {
  const common = { id: 8, created_at: "2026-12-09T09:00:00Z", payload: { occurred_at: "2026-12-07T00:00:00Z" } };
  const event = chatRow({ ...common, role: "event", kind: "event", content: "Watered, 09:00" });
  const card = chatRow({ ...common, role: "user", kind: "care_logged", content: "Logged: watered" });
  assertEquals(contextLine(event, "Asia/Seoul"), "[event Mon Dec 7 09:00] Watered");
  assertEquals(contextLine(card, "Asia/Seoul"), "[care_logged Mon Dec 7 09:00] Logged: watered");
  event.payload = { occurred_at: "invalid" };
  assertEquals(contextLine(event, "Asia/Seoul"), "[event Wed Dec 9 18:00] Watered");
});
