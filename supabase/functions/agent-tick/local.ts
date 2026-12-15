import { intlTimeZone } from "../_shared/time.ts";
import type { DuePlant } from "../_shared/types.ts";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  const tz = intlTimeZone(timeZone);
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(tz, f);
  }
  return f;
}

export function tzOffsetMs(t: number, timeZone: string): number {
  const parts = formatter(timeZone).formatToParts(new Date(t));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const wall = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return wall - (t - (((t % 1000) + 1000) % 1000));
}

export function tickTimeZone(plant: DuePlant, now: Date): string {
  const wall = Date.parse(plant.local_now + "Z");
  if (!Number.isFinite(wall)) throw new Error("invalid local_now");
  const offset = Math.round((wall - now.getTime()) / MINUTE_MS);
  if (offset * MINUTE_MS === tzOffsetMs(now.getTime(), plant.timezone)) return plant.timezone;
  const hhmm = new Date(Math.abs(offset) * MINUTE_MS).toISOString().slice(11, 16);
  return (offset < 0 ? "-" : "+") + hhmm;
}

export function zonedInstant(date: string, minutes: number, timeZone: string): Date {
  const wall = Date.parse(`${date}T00:00:00Z`) + minutes * MINUTE_MS;
  if (Number.isNaN(wall)) throw new Error(`invalid local date: ${date}`);
  const offsets = new Set([DAY_MS, 0, -DAY_MS].map((shift) => tzOffsetMs(wall + shift, timeZone)));
  const candidates = [...offsets].map((offset) => wall - offset);
  const exact = candidates.filter((t) => t + tzOffsetMs(t, timeZone) === wall);
  return new Date(exact.length > 0 ? Math.min(...exact) : Math.max(...candidates));
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

export function isoWeekday(date: string): number {
  const d = new Date(`${date}T00:00:00Z`).getUTCDay();
  return d === 0 ? 7 : d;
}

export function mondayOf(date: string): string {
  return addDays(date, 1 - isoWeekday(date));
}

export function halfDay(localMinutes: number): "am" | "pm" {
  return localMinutes < 720 ? "am" : "pm";
}
