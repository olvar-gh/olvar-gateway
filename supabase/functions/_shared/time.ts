export function intlTimeZone(tz: string): string {
  const accepts = (z: string) => {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: z });
      return true;
    } catch {
      return false;
    }
  };
  if (accepts(tz)) return tz;
  const stripped = tz.replace(/^(posix|right)\//, "");
  if (accepts(stripped)) return stripped;
  return "UTC";
}

export interface LocalParts {
  date: string;
  time: string;
  weekday: string;
  weekdayShort: string;
  monthShort: string;
  day: string;
}

export function localParts(d: Date, timeZone: string): LocalParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: intlTimeZone(timeZone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "long",
    hourCycle: "h23",
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const weekday = get("weekday");
  const month = Number(get("month"));
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    time: `${get("hour")}:${get("minute")}`,
    weekday,
    weekdayShort: weekday.slice(0, 3),
    monthShort: MONTHS[month - 1] ?? "",
    day: String(Number(get("day"))),
  };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function localDate(d: Date, timeZone: string): string {
  return localParts(d, timeZone).date;
}

export function localHHMM(d: Date, timeZone: string): string {
  return localParts(d, timeZone).time;
}

export function localDateWindow(now: Date, timeZone: string, days: number): { from: string; to: string } {
  const to = localDate(now, timeZone);
  const from = new Date(Date.parse(`${to}T00:00:00Z`) - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  return { from, to };
}

export function localTime(d: Date, timeZone: string): string {
  const p = localParts(d, timeZone);
  return `${p.weekday} ${p.date} ${p.time}`;
}

export function localShort(d: Date, timeZone: string): string {
  const p = localParts(d, timeZone);
  return `${p.weekdayShort} ${p.monthShort} ${p.day} ${p.time}`;
}

export function localMinutes(d: Date, timeZone: string): number {
  const [h, m] = localHHMM(d, timeZone).split(":").map(Number);
  return h * 60 + m;
}

export function timeOfDayMinutes(value: string): number {
  const m = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error(`invalid time of day: ${value}`);
  return Number(m[1]) * 60 + Number(m[2]);
}

export function inQuietHours(t: number, quietStart: string, quietEnd: string): boolean {
  const s = timeOfDayMinutes(quietStart);
  const e = timeOfDayMinutes(quietEnd);
  if (s === e) return false;
  return s < e ? t >= s && t < e : t >= s || t < e;
}

export function ago(from: Date, to: Date): string {
  const min = Math.max(0, Math.round((to.getTime() - from.getTime()) / 60_000));
  if (min < 60) return `${min} min ago`;
  if (min < 48 * 60) return `${Math.round(min / 60)} h ago`;
  return `${Math.round(min / 1440)} days ago`;
}
