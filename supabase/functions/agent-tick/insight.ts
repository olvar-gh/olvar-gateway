import type { SummaryRow } from "../_shared/context.ts";
import { localParts } from "../_shared/time.ts";
import type { CareEvent, InsightKind } from "../_shared/types.ts";

export interface InsightInput {
  hourly: readonly SummaryRow[];
  daily: readonly SummaryRow[];
  care: readonly CareEvent[];
  thresholds: unknown;
  timeZone: string;
  periodStart: string;
  periodEnd: string;
}

export interface Finding {
  kind: InsightKind;
  title: string;
  body: string;
}

export const MIN_DAYS_WITH_READINGS = 3;
export const MIN_LIGHT_CONTRAST_LUX = 200;
export const MIN_WATERING_DAYS = 2;
export const ALMOST_DAILY_WATERING_DAYS = 5;

const DEFAULT_OK_LOW: Record<"temperature_c" | "humidity_pct" | "lux", number> = {
  temperature_c: 18,
  humidity_pct: 40,
  lux: 800,
};

function okLow(thresholds: unknown, metric: keyof typeof DEFAULT_OK_LOW): number {
  const v = (thresholds as Record<string, Record<string, unknown>> | null)?.[metric]?.ok_low;
  return typeof v === "number" && Number.isFinite(v) ? v : DEFAULT_OK_LOW[metric];
}

interface Hour {
  date: string;
  hour: number;
  t: number;
  row: SummaryRow;
}

function hasReadings(r: SummaryRow): boolean {
  return r.temperature_c_n + r.humidity_pct_n + r.lux_n + r.soil_raw_n > 0;
}

const mean = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function round(v: number, digits = 0): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function hoursByDay(input: InsightInput): Map<string, Hour[]> {
  const days = new Map<string, Hour[]>();
  const rows = input.hourly
    .filter(hasReadings)
    .map((row) => ({ row, t: Date.parse(row.bucket) }))
    .filter((x) => !Number.isNaN(x.t))
    .sort((a, b) => a.t - b.t);
  for (const { row, t } of rows) {
    const p = localParts(new Date(t), input.timeZone);
    if (p.date < input.periodStart || p.date > input.periodEnd) continue;
    const list = days.get(p.date) ?? [];
    list.push({ date: p.date, hour: Number(p.time.slice(0, 2)), t, row });
    days.set(p.date, list);
  }
  return days;
}

export function daysWithReadings(input: InsightInput): string[] {
  const dates = new Set(hoursByDay(input).keys());
  for (const r of input.daily) {
    const d = r.bucket.slice(0, 10);
    if (hasReadings(r) && d >= input.periodStart && d <= input.periodEnd) dates.add(d);
  }
  return [...dates].sort();
}

function coldNights(days: Map<string, Hour[]>, thresholds: unknown): Finding | null {
  const low = okLow(thresholds, "temperature_c");
  const nightMins: number[] = [];
  const dayAvgs: number[] = [];
  for (const hours of days.values()) {
    const night = hours.filter((h) => h.hour < 6 && h.row.temperature_c_min !== null)
      .map((h) => h.row.temperature_c_min as number);
    if (night.length >= 3) nightMins.push(Math.min(...night));
    const day = hours.filter((h) => h.hour >= 10 && h.hour < 18 && h.row.temperature_c_avg !== null)
      .map((h) => h.row.temperature_c_avg as number);
    if (day.length >= 3) dayAvgs.push(mean(day));
  }
  const cold = nightMins.filter((t) => t < low);
  if (cold.length < 2 || dayAvgs.length === 0 || median(dayAvgs) < low) return null;
  const coldest = round(Math.min(...cold), 1);
  return {
    kind: "temperature",
    title: "I get chilly at night",
    body: `On ${cold.length} nights this week it dropped to ${coldest}°C here, below the ${low}°C I like, while my ` +
      "days stayed comfortable. If I sit near a window, moving me a little further into the room at night would help.",
  };
}

function dryAir(days: Map<string, Hour[]>, thresholds: unknown): Finding | null {
  const low = okLow(thresholds, "humidity_pct");
  const dryDays: number[] = [];
  let lowest = Infinity;
  for (const hours of days.values()) {
    const hs = hours.filter((h) => h.row.humidity_pct_avg !== null);
    if (hs.length < 6) continue;
    const avg = mean(hs.map((h) => h.row.humidity_pct_avg as number));
    if (avg < low) dryDays.push(avg);
    for (const h of hs) if (h.row.humidity_pct_min !== null) lowest = Math.min(lowest, h.row.humidity_pct_min);
  }
  if (dryDays.length < 3) return null;
  return {
    kind: "humidity",
    title: "The air was dry this week",
    body: `On ${dryDays.length} days the air around me averaged below ${low}% humidity` +
      (Number.isFinite(lowest) ? `, at its lowest ${round(lowest)}%` : "") +
      ". A light mist now and then, or a tray of water nearby, would keep my leaf tips green.",
  };
}

function shortLight(days: Map<string, Hour[]>, thresholds: unknown): Finding | null {
  const low = okLow(thresholds, "lux");
  const brightHours: number[] = [];
  for (const hours of days.values()) {
    const hs = hours.filter((h) => h.row.lux_avg !== null);
    if (hs.length < 20) continue;
    brightHours.push(hs.filter((h) => (h.row.lux_avg as number) >= low).length);
  }
  if (brightHours.length < 3) return null;
  const avg = mean(brightHours);
  if (avg >= 6) return null;
  const amount = avg < 0.5 ? "less than an hour" : `about ${round(avg)} hour${round(avg) === 1 ? "" : "s"}`;
  return {
    kind: "light",
    title: "My bright hours are short",
    body: `I only had ${amount} of good light a day this week. A brighter spot near a window, out of direct sun, ` +
      "would help me through the short days.",
  };
}

function dryingRate(hours: Hour[]): number | null {
  let drop = 0;
  let pairs = 0;
  for (let i = 1; i < hours.length; i++) {
    const a = hours[i - 1], b = hours[i];
    if (b.t - a.t !== 3_600_000 || a.row.soil_pct_avg === null || b.row.soil_pct_avg === null) continue;
    const delta = b.row.soil_pct_avg - a.row.soil_pct_avg;
    if (delta >= 3) continue;
    drop += Math.max(0, -delta);
    pairs++;
  }
  return pairs >= 6 ? drop / pairs : null;
}

function dryingByLight(days: Map<string, Hour[]>): Finding | null {
  const points: { lux: number; rate: number }[] = [];
  for (const hours of days.values()) {
    const rate = dryingRate(hours);
    const lux = hours.filter((h) => h.row.lux_avg !== null).map((h) => h.row.lux_avg as number);
    if (rate === null || lux.length < 6) continue;
    points.push({ lux: mean(lux), rate });
  }
  if (points.length < 4) return null;
  points.sort((a, b) => a.lux - b.lux);
  const half = Math.floor(points.length / 2);
  const dim = points.slice(0, half), bright = points.slice(points.length - half);
  const dimRate = mean(dim.map((p) => p.rate)), brightRate = mean(bright.map((p) => p.rate));
  const dimLux = mean(dim.map((p) => p.lux)), brightLux = mean(bright.map((p) => p.lux));
  const lightContrast = brightLux - dimLux >= MIN_LIGHT_CONTRAST_LUX && brightLux >= dimLux * 1.5;
  if (!lightContrast || dimRate < 0.05 || brightRate < dimRate * 1.3) return null;
  return {
    kind: "soil_drying",
    title: "I dry faster on bright days",
    body: `On my brighter days this week my soil dried about ${round(brightRate / dimRate, 1)} times as fast as on ` +
      "the dimmer ones. When the sun is out, check my soil a little sooner.",
  };
}

function rhythmTitle(wateringDays: readonly string[]): string {
  if (wateringDays.length >= ALMOST_DAILY_WATERING_DAYS) return "You water me almost every day";
  const spanDays = (Date.parse(wateringDays.at(-1)!) - Date.parse(wateringDays[0])) / 86_400_000;
  const gapDays = spanDays / (wateringDays.length - 1);
  return gapDays >= 1.5
    ? `You water me about every ${round(gapDays)} days`
    : `You watered me on ${wateringDays.length} days this week`;
}

function careRhythm(care: readonly CareEvent[], input: InsightInput): Finding | null {
  const waterings = care.filter((e) => e.kind === "watered")
    .map((e) => localParts(new Date(Date.parse(e.occurred_at)), input.timeZone).date)
    .filter((d) => d >= input.periodStart && d <= input.periodEnd);
  const wateringDays = [...new Set(waterings)].sort();
  if (wateringDays.length < MIN_WATERING_DAYS) return null;
  const title = rhythmTitle(wateringDays);
  return {
    kind: "care_rhythm",
    title,
    body: `This week you watered me ${waterings.length} times. Thank you for looking after me!`,
  };
}

function weeklyAverages(days: Map<string, Hour[]>): Finding {
  const all = [...days.values()].flat();
  const temps = all.map((h) => h.row.temperature_c_avg).filter((v): v is number => v !== null);
  const hums = all.map((h) => h.row.humidity_pct_avg).filter((v): v is number => v !== null);
  const parts: string[] = [];
  if (temps.length) parts.push(`about ${round(mean(temps), 1)}°C`);
  if (hums.length) parts.push(`${round(mean(hums))}% humidity`);
  return {
    kind: "general",
    title: "My readings this week",
    body: parts.length
      ? `On average it was ${parts.join(" and ")} around me.`
      : "My sensor recorded readings on at least three days this week.",
  };
}

export function weeklyFinding(input: InsightInput): Finding | null {
  if (daysWithReadings(input).length < MIN_DAYS_WITH_READINGS) return null;
  const days = hoursByDay(input);
  return coldNights(days, input.thresholds) ?? dryAir(days, input.thresholds) ?? shortLight(days, input.thresholds) ??
    dryingByLight(days) ?? careRhythm(input.care, input) ?? weeklyAverages(days);
}
