import { assert, assertEquals } from "@std/assert";
import type { CareEvent } from "../_shared/types.ts";
import { daysWithReadings, type Finding, type InsightInput, weeklyFinding } from "./insight.ts";
import { hourRow, PLANT_ID, seoul, seoulWeek } from "./testing.ts";

const THRESHOLDS = {
  temperature_c: { critical_low: 10, low: 16, ok_low: 18, ok_high: 29, high: 30, critical_high: 32 },
  humidity_pct: { critical_low: 25, low: 40, ok_low: 40, ok_high: 70, high: 85 },
  lux: { critical_low: 270, low: 800, ok_low: 800, ok_high: 5400, high: 10800, critical_high: 27000 },
  soil_pct: { critical_low: 20, low: 35, ok_low: 35, ok_high: 85, high: 90 },
};

const calm = (_d: number, h: number) => ({ temp: 22, hum: 50, lux: h >= 8 && h < 18 ? 2000 : 0, soil: 60 });

function input(o: Partial<InsightInput>): InsightInput {
  return {
    hourly: [],
    daily: [],
    care: [],
    thresholds: THRESHOLDS,
    timeZone: "Asia/Seoul",
    periodStart: "2026-12-07",
    periodEnd: "2026-12-13",
    ...o,
  };
}

function watered(local: string, id: number): CareEvent {
  return {
    id,
    plant_id: PLANT_ID,
    kind: "watered",
    note: null,
    occurred_at: seoul(local).toISOString(),
    source: "chat",
    source_message_id: null,
    created_at: seoul(local).toISOString(),
  };
}

function checkText(f: Finding) {
  assert(f.title.length >= 1 && f.title.length <= 80, f.title);
  assert(f.body.length >= 1 && f.body.length <= 600, f.body);
  assert(!/\u2014/.test(f.title + f.body), "no em dash");
}

Deno.test("insight: fewer than 3 days with readings gives no finding", () => {
  assertEquals(weeklyFinding(input({ hourly: seoulWeek("2026-12-07", 2, calm) })), null);
  assertEquals(weeklyFinding(input({ hourly: seoulWeek("2026-12-01", 6, calm) })), null);
});

Deno.test("insight: daily rollups count toward the days with readings", () => {
  const daily = [hourRow("2026-12-09", { temp: 22 }), hourRow("2026-12-10", { temp: 22 })];
  const i = input({ hourly: seoulWeek("2026-12-07", 1, calm), daily });
  assertEquals(daysWithReadings(i), ["2026-12-07", "2026-12-09", "2026-12-10"]);
  assert(weeklyFinding(i) !== null);
});

Deno.test("insight: cold nights near the window", () => {
  const hourly = seoulWeek("2026-12-07", 7, (d, h) => ({ ...calm(d, h), ...(d < 3 && h < 6 ? { temp: 15.4 } : {}) }));
  const f = weeklyFinding(input({ hourly }))!;
  assertEquals(f.kind, "temperature");
  assertEquals(f.title, "I get chilly at night");
  assert(f.body.startsWith("On 3 nights this week it dropped to 15.4°C here, below the 18°C I like"), f.body);
  checkText(f);
});

Deno.test("insight: cold days as well are not a night finding", () => {
  const hourly = seoulWeek("2026-12-07", 7, (d, h) => ({ ...calm(d, h), temp: 15 }));
  assert(weeklyFinding(input({ hourly }))?.kind !== "temperature");
});

Deno.test("insight: dry air", () => {
  const hourly = seoulWeek("2026-12-07", 7, (d, h) => ({ ...calm(d, h), ...(d >= 3 ? { hum: 33, humMin: 29 } : {}) }));
  const f = weeklyFinding(input({ hourly }))!;
  assertEquals(f.kind, "humidity");
  assert(f.body.startsWith("On 4 days the air around me averaged below 40% humidity, at its lowest 29%"), f.body);
  checkText(f);
});

Deno.test("insight: short bright hours", () => {
  const hourly = seoulWeek("2026-12-07", 5, (d, h) => ({ ...calm(d, h), lux: h >= 11 && h < 14 ? 1200 : 100 }));
  const f = weeklyFinding(input({ hourly }))!;
  assertEquals(f.kind, "light");
  assertEquals(f.title, "My bright hours are short");
  assert(f.body.startsWith("I only had about 3 hours of good light a day"), f.body);
  checkText(f);
  const dark = seoulWeek("2026-12-07", 5, (d, h) => ({ ...calm(d, h), lux: 50 }));
  assert(weeklyFinding(input({ hourly: dark }))!.body.startsWith("I only had less than an hour"));
});

Deno.test("insight: soil dries faster on bright days", () => {
  const hourly = seoulWeek("2026-12-07", 7, (d, h) => {
    const bright = d % 2 === 0;
    return {
      ...calm(d, h),
      lux: h >= 8 && h < 18 ? (bright ? 3000 : 900) : 0,
      soil: 80 - h * (bright ? 1 : 0.4),
    };
  });
  const f = weeklyFinding(input({ hourly }))!;
  assertEquals(f.kind, "soil_drying");
  assertEquals(f.title, "I dry faster on bright days");
  assert(f.body.includes("about 2.5 times as fast"), f.body);
  checkText(f);
});

Deno.test("insight: a watering inside a day does not count as drying", () => {
  const hourly = seoulWeek("2026-12-07", 7, (d, h) => ({ ...calm(d, h), soil: 60 - h * 0.5 + (h >= 12 ? 30 : 0) }));
  assertEquals(weeklyFinding(input({ hourly }))!.kind, "general");
});

Deno.test("insight: the watering rhythm", () => {
  const care = [watered("2026-12-07T09:00", 1), watered("2026-12-09T09:00", 2), watered("2026-12-11T09:00", 3)];
  const f = weeklyFinding(input({ hourly: seoulWeek("2026-12-07", 7, calm), care }))!;
  assertEquals(f.kind, "care_rhythm");
  assertEquals(f.title, "You water me about every 2 days");
  assert(f.body.startsWith("This week you watered me 3 times."));
  checkText(f);
  const daily = [1, 2, 3, 4, 5].map((i) => watered(`2026-12-${String(7 + i).padStart(2, "0")}T08:00`, i));
  assertEquals(
    weeklyFinding(input({ hourly: seoulWeek("2026-12-07", 7, calm), care: daily }))!.title,
    "You water me almost every day",
  );
  assertEquals(
    weeklyFinding(input({ hourly: seoulWeek("2026-12-07", 7, calm), care: daily.slice(0, 4) }))!.title,
    "You watered me on 4 days this week",
  );
  const old = [watered("2026-12-05T09:00", 9), watered("2026-12-09T09:00", 10)];
  assertEquals(weeklyFinding(input({ hourly: seoulWeek("2026-12-07", 7, calm), care: old }))!.kind, "general");
});

Deno.test("insight: two waterings on one day of the week are not a rhythm", () => {
  const care = [watered("2026-12-09T09:00", 1), watered("2026-12-09T10:00", 2)];
  assertEquals(weeklyFinding(input({ hourly: seoulWeek("2026-12-07", 7, calm), care }))!.kind, "general");
});

Deno.test("insight: different drying rates without any light contrast are not a light finding", () => {
  const hourly = seoulWeek(
    "2026-12-07",
    4,
    (d, h) => h < 9 ? { temp: 22, hum: 50, lux: 0, soil: 90 - h * (d + 1) } : null,
  );
  const f = weeklyFinding(input({ hourly }))!;
  assertEquals(f.kind, "general");
});

Deno.test("insight: a calm week reports the averages", () => {
  const f = weeklyFinding(input({ hourly: seoulWeek("2026-12-07", 7, calm) }))!;
  assertEquals(f, {
    kind: "general",
    title: "My readings this week",
    body: "On average it was about 22°C and 50% humidity around me.",
  });
  const soilOnly = seoulWeek("2026-12-07", 4, () => ({ soil: 60 }));
  assertEquals(
    weeklyFinding(input({ hourly: soilOnly }))!.body,
    "My sensor recorded readings on at least three days this week.",
  );
});

Deno.test("insight: missing thresholds fall back to the defaults", () => {
  const hourly = seoulWeek("2026-12-07", 7, (d, h) => ({ ...calm(d, h), ...(d < 2 && h < 6 ? { temp: 14 } : {}) }));
  assertEquals(weeklyFinding(input({ hourly, thresholds: null }))!.kind, "temperature");
  assertEquals(weeklyFinding(input({ hourly, thresholds: { temperature_c: { ok_low: 12 } } }))!.kind, "general");
});

Deno.test("insight: continuous cold reports measured averages without claiming a healthy week", () => {
  const hourly = seoulWeek("2026-12-07", 3, () => ({ temp: 8, hum: 50, lux: 1100 }));
  assertEquals(weeklyFinding(input({ hourly })), {
    kind: "general",
    title: "My readings this week",
    body: "On average it was about 8°C and 50% humidity around me.",
  });
});
