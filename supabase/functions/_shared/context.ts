import { ago, intlTimeZone, localDateWindow, localParts, localShort, localTime } from "./time.ts";
import type { CareEvent, CareOverview, ChatRow, MoodRow } from "./types.ts";

export interface StatusRow {
  overall: string;
  overall_label: string;
  summary: string;
  temperature_status: string;
  temperature_label: string;
  humidity_status: string;
  humidity_label: string;
  light_status: string;
  light_label: string;
  soil_status: string;
  soil_label: string;
  soil_calibrated: boolean | null;
  device_status: string | null;
  latest_reading_at: string | null;
  issues: string[] | null;
}

export interface Reading {
  recorded_at: string;
  temperature_c: number | null;
  humidity_pct: number | null;
  lux: number | null;
  soil_pct: number | null;
}

type MetricCols<P extends string> =
  & { [K in `${P}_avg` | `${P}_min` | `${P}_max`]: number | null }
  & { [K in `${P}_n`]: number };

export type SummaryRow =
  & { bucket: string }
  & MetricCols<"temperature_c">
  & MetricCols<"humidity_pct">
  & MetricCols<"lux">
  & { soil_raw_n: number; soil_pct_avg: number | null; soil_pct_min: number | null; soil_pct_max: number | null };

export interface PlantContext {
  nickname: string;
  location: string | null;
  timezone: string;
  commonName: string;
  scientificName: string;
  careNotes: string;
  thresholds: unknown;
  status: StatusRow | null;
  latest: Reading | null;
  hourly: SummaryRow[];
  daily: SummaryRow[];
  mood?: MoodRow | null;
  care?: CareOverview | null;
  recentCare?: CareEvent[];
  now: Date;
}

export const RECENT_CARE_DAYS = 14;
export const RECENT_CARE_LIMIT = 10;

function fmt(v: number | null | undefined, unit: string, digits = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "unknown";
  return `${Number(v.toFixed(digits))}${unit}`;
}

interface Agg {
  n: number;
  sum: number;
  min: number | null;
  max: number | null;
}

function addAgg(a: Agg, n: number, avg: number | null, min: number | null, max: number | null) {
  if (n > 0 && avg !== null) {
    a.n += n;
    a.sum += avg * n;
  }
  if (min !== null) a.min = a.min === null ? min : Math.min(a.min, min);
  if (max !== null) a.max = a.max === null ? max : Math.max(a.max, max);
}

function aggText(a: Agg, unit: string, digits = 1): string {
  if (a.n === 0) return "no data";
  return `${fmt(a.min, unit, digits)} / ${fmt(a.sum / a.n, unit, digits)} / ${fmt(a.max, unit, digits)}`;
}

function summaryLine(rows: SummaryRow[]): string {
  const t: Agg = { n: 0, sum: 0, min: null, max: null };
  const h: Agg = { ...t }, l: Agg = { ...t }, s: Agg = { ...t };
  for (const r of rows) {
    addAgg(t, r.temperature_c_n, r.temperature_c_avg, r.temperature_c_min, r.temperature_c_max);
    addAgg(h, r.humidity_pct_n, r.humidity_pct_avg, r.humidity_pct_min, r.humidity_pct_max);
    addAgg(l, r.lux_n, r.lux_avg, r.lux_min, r.lux_max);
    addAgg(s, r.soil_pct_avg === null ? 0 : r.soil_raw_n, r.soil_pct_avg, r.soil_pct_min, r.soil_pct_max);
  }
  return `temperature ${aggText(t, " °C")}; humidity ${aggText(h, " %", 0)}; light ${aggText(l, " lx", 0)}; ` +
    `soil ${aggText(s, " %", 0)}`;
}

const HOUR_MS = 3_600_000;

function floorHour(t: number): number {
  return Math.floor(t / HOUR_MS) * HOUR_MS;
}

export function hourlyBlockEdges(now: Date): number[] {
  const t = now.getTime();
  return [4, 3, 2, 1].map((i) => floorHour(t - i * 6 * HOUR_MS));
}

export function hourlyWindowStart(now: Date): Date {
  return new Date(hourlyBlockEdges(now)[0]);
}

export function condenseHourly(rows: SummaryRow[], now: Date, timeZone: string): string[] {
  const edges = [...hourlyBlockEdges(now), now.getTime()];
  const out: string[] = [];
  for (let i = 0; i < 4; i++) {
    const from = edges[i];
    const to = edges[i + 1];
    const last = i === 3;
    const block = rows.filter((r) => {
      const t = Date.parse(r.bucket);
      return t >= from && (last ? t <= to : t < to);
    });
    const label = `${localParts(new Date(from), timeZone).time}–${localParts(new Date(to), timeZone).time}`;
    out.push(`  ${label}: ${block.length ? summaryLine(block) : "no data"}`);
  }
  return out;
}

const SOURCE_TEXT: Record<CareEvent["source"], string> = {
  chat: "logged from the chat",
  quick_action: "logged with Log care",
  notification: "logged from a notification",
};

function careLines(c: PlantContext): string[] {
  const lines: string[] = [];
  const care = c.care;
  if (care) {
    lines.push(
      `CARE STREAK: ${care.streak_days} day${care.streak_days === 1 ? "" : "s"}` +
        (care.streak_since ? `, since ${care.streak_since}` : ""),
    );
  }
  if (c.recentCare) {
    if (c.recentCare.length === 0) {
      lines.push(`RECENT CARE: none logged in the last ${RECENT_CARE_DAYS} days`);
    } else {
      lines.push(`RECENT CARE (newest first):`);
      for (const e of c.recentCare.slice(0, RECENT_CARE_LIMIT)) {
        const at = new Date(e.occurred_at);
        lines.push(
          `  ${localTime(at, c.timezone)} ${e.kind} (${ago(at, c.now)}, ${SOURCE_TEXT[e.source]})` +
            (e.note ? `, note: ${e.note}` : ""),
        );
      }
    }
  }
  if (care) {
    if (care.upcoming.length === 0) {
      lines.push(`UPCOMING CARE: nothing due. Next watering: ${care.next_water_hint}`);
    } else {
      lines.push("UPCOMING CARE:");
      for (const u of care.upcoming) {
        lines.push(`  ${u.title}: ${u.hint} (due ${localTime(new Date(u.due_at), c.timezone)})`);
      }
    }
  }
  return lines;
}

export function buildContextBlock(c: PlantContext): string {
  const lines: string[] = [];
  lines.push(`LOCAL TIME: ${localTime(c.now, c.timezone)} (${intlTimeZone(c.timezone)})`);
  lines.push(
    `PLANT: ${c.nickname}, ${c.commonName} (${c.scientificName})` + (c.location ? `, location: ${c.location}` : ""),
  );

  const m = c.mood;
  if (m) {
    const since = m.since ? `, since ${localTime(new Date(m.since), c.timezone)}` : "";
    const quiet = m.in_quiet_hours ? ", quiet hours now" : "";
    lines.push(`MOOD: ${m.headline} (${m.mood}${since}${quiet}). ${m.detail}`);
  }

  const s = c.status;
  if (s) {
    lines.push(`STATUS: ${s.overall_label} (${s.overall}). ${s.summary}`);
    lines.push(
      `  temperature: ${s.temperature_label} (${s.temperature_status}); humidity: ${s.humidity_label} ` +
        `(${s.humidity_status}); light: ${s.light_label} (${s.light_status}); soil: ${s.soil_label} (${s.soil_status})`,
    );
    if (!s.soil_calibrated) lines.push("  soil probe: not calibrated, so soil moisture is unknown");
    if (s.device_status) lines.push(`  sensor device: ${s.device_status}`);
  } else {
    lines.push("STATUS: unknown (no sensor device)");
  }

  const r = c.latest;
  if (r) {
    lines.push(
      `MEASUREMENTS (latest reading ${localTime(new Date(r.recorded_at), c.timezone)}, ` +
        `${ago(new Date(r.recorded_at), c.now)}): temperature ${fmt(r.temperature_c, " °C")}, ` +
        `humidity ${fmt(r.humidity_pct, " %", 0)}, light ${fmt(r.lux, " lx", 0)}, soil moisture ${
          fmt(r.soil_pct, " %", 0)
        }`,
    );
  } else {
    lines.push("MEASUREMENTS: none yet");
  }

  lines.push("LAST 24 H (6-hour blocks, min / avg / max):");
  lines.push(...condenseHourly(c.hourly, c.now, c.timezone));

  lines.push("LAST 7 DAYS (daily min / avg / max):");
  const week = localDateWindow(c.now, c.timezone, 7);
  const days = c.daily
    .filter((d) => d.bucket >= week.from && d.bucket <= week.to)
    .sort((a, b) => a.bucket.localeCompare(b.bucket));
  if (days.length === 0) lines.push("  no data");
  for (const d of days) lines.push(`  ${d.bucket}: ${summaryLine([d])}`);

  lines.push(...careLines(c));

  lines.push(`THRESHOLDS: ${JSON.stringify(c.thresholds)}`);
  lines.push(`CARE NOTES: ${c.careNotes}`);
  return lines.join("\n");
}

export const CONTEXT_LINE_MAX_CHARS = 200;

function clip(text: string, max = CONTEXT_LINE_MAX_CHARS): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

export function isContextRow(r: ChatRow): boolean {
  return r.role === "event" || r.kind === "care_logged" || (r.role === "plant" && r.trigger !== "reply" &&
    r.reply_to === null);
}

export function contextLine(r: ChatRow, timeZone: string): string | null {
  if (!isContextRow(r)) return null;
  const occurredAt = r.role === "event" || r.kind === "care_logged" ? r.payload?.occurred_at : null;
  const instant = typeof occurredAt === "string" ? Date.parse(occurredAt) : NaN;
  const at = localShort(new Date(Number.isFinite(instant) ? instant : r.created_at), timeZone);
  if (r.role === "event") {
    return `[event ${at}] ${clip(r.content.replace(/, \d{2}:\d{2}$/, ""))}`;
  }
  if (r.kind === "care_logged") return `[care_logged ${at}] ${clip(r.content)}`;
  const title = r.kind === "care_prompt" && typeof r.payload?.title === "string" ? ` (card: ${r.payload.title})` : "";
  return `[you, ${r.trigger ?? "message"} ${at}] ${clip(r.content)}${title}`;
}

export function contextLines(rows: ChatRow[], timeZone: string, max = 12): string[] {
  return rows
    .filter(isContextRow)
    .sort((a, b) => a.id - b.id)
    .slice(-max)
    .map((r) => contextLine(r, timeZone)!);
}

export function contextLinesBlock(lines: string[]): string {
  if (lines.length === 0) return "";
  return [
    "RECENT CHAT EVENTS (oldest first; your own proactive messages, care the person logged, and system rows; they " +
    "are context, not something the person just said):",
    ...lines.map((l) => `  ${l}`),
  ].join("\n");
}
