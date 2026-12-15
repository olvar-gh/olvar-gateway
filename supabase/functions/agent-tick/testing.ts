import type { SummaryRow } from "../_shared/context.ts";
import { inQuietHours, localParts, timeOfDayMinutes } from "../_shared/time.ts";
import type { DuePlant, Reminder } from "../_shared/types.ts";

export const PLANT_ID = "00000000-0000-4000-8000-0000000000b1";
export const OWNER_ID = "11111111-1111-4111-8111-111111111111";

export function seoul(local: string): Date {
  return new Date(Date.parse(`${local}:00Z`) - 9 * 3_600_000);
}

export function duePlantAt(plant: DuePlant, now: Date): DuePlant {
  const { date, time } = localParts(now, plant.timezone);
  return {
    ...plant,
    local_now: date + "T" + time + now.toISOString().slice(16, -1),
    in_quiet_hours: inQuietHours(timeOfDayMinutes(time), plant.quiet_start, plant.quiet_end),
  };
}

export function duePlant(o: Partial<DuePlant> = {}): DuePlant {
  return {
    plant_id: PLANT_ID,
    owner_id: OWNER_ID,
    nickname: "Sparks",
    timezone: "Asia/Seoul",
    local_now: "2026-12-08T18:05:00",
    mood: "thriving",
    mood_since: "2026-12-08T00:00:00+00:00",
    mood_metric: null,
    in_quiet_hours: false,
    check_in_mode: "morning_evening",
    quiet_start: "22:00:00",
    quiet_end: "07:00:00",
    notify_care: true,
    notify_morning: true,
    notify_weekly_insight: true,
    show_on_lock_screen: true,
    last_mood: "thriving",
    last_mood_since: "2026-12-08T00:00:00+00:00",
    held_needs: [],
    has_messages: true,
    last_by_trigger: {},
    due_reminder_ids: [],
    last_care_at: null,
    headline: "Feeling great",
    detail: "Moist soil, bright light, cozy air",
    based_on_reading_at: "2026-12-08T09:04:00+00:00",
    ...o,
  };
}

export function reminder(o: Partial<Reminder> = {}): Reminder {
  return {
    id: 7,
    plant_id: PLANT_ID,
    kind: "watered",
    due_at: "2026-12-08T09:00:00+00:00",
    source_message_id: 118,
    created_at: "2026-12-08T03:00:00+00:00",
    sent_at: null,
    sent_message_id: null,
    cancelled_at: null,
    ...o,
  };
}

export function hourRow(
  bucket: string,
  m: { temp?: number; tempMin?: number; hum?: number; humMin?: number; lux?: number; soil?: number },
): SummaryRow {
  const metric = (avg: number | undefined, min = avg) =>
    avg === undefined ? { n: 0, avg: null, min: null, max: null } : { n: 60, avg, min: min ?? avg, max: avg };
  const t = metric(m.temp, m.tempMin), h = metric(m.hum, m.humMin), l = metric(m.lux);
  return {
    bucket,
    temperature_c_n: t.n,
    temperature_c_avg: t.avg,
    temperature_c_min: t.min,
    temperature_c_max: t.max,
    humidity_pct_n: h.n,
    humidity_pct_avg: h.avg,
    humidity_pct_min: h.min,
    humidity_pct_max: h.max,
    lux_n: l.n,
    lux_avg: l.avg,
    lux_min: l.min,
    lux_max: l.max,
    soil_raw_n: m.soil === undefined ? 0 : 60,
    soil_pct_avg: m.soil ?? null,
    soil_pct_min: m.soil ?? null,
    soil_pct_max: m.soil ?? null,
  };
}

export function seoulWeek(
  firstDate: string,
  days: number,
  fn: (day: number, hour: number) => Parameters<typeof hourRow>[1] | null,
): SummaryRow[] {
  const rows: SummaryRow[] = [];
  const start = Date.parse(`${firstDate}T00:00:00Z`) - 9 * 3_600_000;
  for (let d = 0; d < days; d++) {
    for (let h = 0; h < 24; h++) {
      const m = fn(d, h);
      if (m) rows.push(hourRow(new Date(start + (d * 24 + h) * 3_600_000).toISOString(), m));
    }
  }
  return rows;
}
