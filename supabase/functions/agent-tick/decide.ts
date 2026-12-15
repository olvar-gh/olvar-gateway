import { inQuietHours, localDate, localMinutes, timeOfDayMinutes } from "../_shared/time.ts";
import {
  type AgentState,
  type CheckInSlot,
  type DuePlant,
  type MoodKey,
  needsCare,
  type ProactiveTrigger,
  type Reminder,
} from "../_shared/types.ts";
import { addDays, halfDay, isoWeekday, tickTimeZone, zonedInstant } from "./local.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

export const ALERT_MOODS: readonly MoodKey[] = ["thirsty", "too_cold", "too_warm", "needs_light", "uneasy", "offline"];
export const OFFLINE_SETTLE_MS = 30 * MINUTE_MS;

export const SLOT_MINUTES: Record<CheckInSlot, number> = {
  morning: 7 * 60 + 30,
  midday: 12 * 60 + 30,
  evening: 21 * 60,
};
export const SLOTS_BY_MODE: Record<DuePlant["check_in_mode"], readonly CheckInSlot[]> = {
  changes_only: [],
  morning_evening: ["morning", "evening"],
  three_daily: ["morning", "midday", "evening"],
};
export const CHECK_IN_WINDOW_MIN = 120;
export const RECENTLY_SPOKE_MS = HOUR_MS;
export const SUMMARY_WINDOW_MIN = 120;
export const INSIGHT_START_MIN = 19 * 60;
export const INSIGHT_WINDOW_MIN = 180;
export const REMIND_SLOTS_MIN: readonly number[] = [12 * 60, 18 * 60];
export const REMIND_MIN_LEAD_MS = HOUR_MS;
export const REMIND_MAX_AHEAD_MS = 48 * HOUR_MS;

export type Plan =
  | { trigger: "welcome"; dedupeKey: string }
  | { trigger: "summary"; dedupeKey: string; heldNeeds: MoodKey[]; card: boolean; remindAt: string | null }
  | {
    trigger: "mood_change";
    dedupeKey: string;
    mood: MoodKey;
    recovery: boolean;
    from?: MoodKey;
    card: boolean;
    remindAt: string | null;
  }
  | { trigger: "reminder"; dedupeKey: string; reminder: Reminder }
  | { trigger: "check_in"; dedupeKey: string; slot: CheckInSlot }
  | { trigger: "insight"; dedupeKey: string; periodStart: string; periodEnd: string };

export interface Skip {
  trigger: ProactiveTrigger;
  reason:
    | "quiet_hours"
    | "held_for_summary"
    | "summary_sent"
    | "recently_spoke"
    | "summary_window_passed"
    | "not_pending"
    | "not_enough_data"
    | "already_sent";
  detail?: string;
}

export interface DecisionInput {
  now: Date;
  plant: DuePlant;
  reminders: readonly Reminder[];
}

export interface Decision {
  messages: Plan[];
  skipped: Skip[];
  state: AgentState;
  local: { date: string; minutes: number; quiet: boolean };
}

function at(ts: string | null | undefined): number | null {
  if (!ts) return null;
  const t = Date.parse(ts);
  return Number.isNaN(t) ? null : t;
}

export function remindAtFor(now: Date, timeZone: string, quietStart: string, quietEnd: string): string | null {
  const today = localDate(now, timeZone);
  for (let d = 0; d <= 2; d++) {
    const date = addDays(today, d);
    for (const minutes of REMIND_SLOTS_MIN) {
      if (inQuietHours(minutes, quietStart, quietEnd)) continue;
      const t = zonedInstant(date, minutes, timeZone).getTime();
      if (t - now.getTime() < REMIND_MIN_LEAD_MS) continue;
      if (t - now.getTime() > REMIND_MAX_AHEAD_MS) return null;
      return new Date(t).toISOString();
    }
  }
  return null;
}

export function moodChangeKey(mood: MoodKey, began: Date, timeZone: string): string {
  return `mood_change:${mood}:${localDate(began, timeZone)}:${halfDay(localMinutes(began, timeZone))}`;
}

export function decide({ now, plant, reminders }: DecisionInput): Decision {
  const tz = tickTimeZone(plant, now);
  const nowMs = now.getTime();
  const today = plant.local_now.slice(0, 10);
  const minutes = timeOfDayMinutes(plant.local_now.slice(11, 16));
  const quiet = plant.in_quiet_hours;
  const messages: Plan[] = [];
  const skipped: Skip[] = [];

  const mood = plant.mood;
  const sinceMs = at(plant.mood_since);
  const offlineSettling = mood === "offline" && sinceMs !== null && nowMs - sinceMs < OFFLINE_SETTLE_MS;
  const changed = !offlineSettling && mood !== plant.last_mood;
  const state: AgentState = {
    plant_id: plant.plant_id,
    last_mood: offlineSettling ? plant.last_mood : mood,
    last_mood_since: offlineSettling ? plant.last_mood_since : plant.mood_since,
    held_needs: [...(plant.held_needs ?? [])],
    last_tick_at: now.toISOString(),
  };
  const lastBy = plant.last_by_trigger ?? {};
  const dueReminders = reminders.filter((r) =>
    r.plant_id === plant.plant_id && r.sent_at === null && r.cancelled_at === null && Date.parse(r.due_at) <= nowMs
  );
  const slots = SLOTS_BY_MODE[plant.check_in_mode] ?? [];
  const slotDue = (slot: CheckInSlot) =>
    minutes >= SLOT_MINUTES[slot] && minutes < SLOT_MINUTES[slot] + CHECK_IN_WINDOW_MIN;
  const insightDue = isoWeekday(today) === 7 && minutes >= INSIGHT_START_MIN &&
    minutes < INSIGHT_START_MIN + INSIGHT_WINDOW_MIN;
  const periodStart = addDays(today, -6);
  const insightDone = () => {
    const last = at(lastBy.insight);
    return last !== null && localDate(new Date(last), tz) >= periodStart;
  };

  if (quiet) {
    if (changed && ALERT_MOODS.includes(mood)) {
      if (!state.held_needs.includes(mood)) state.held_needs.push(mood);
      skipped.push({ trigger: "mood_change", reason: "held_for_summary", detail: mood });
    }
    if (!plant.has_messages) skipped.push({ trigger: "welcome", reason: "quiet_hours" });
    for (const r of dueReminders) skipped.push({ trigger: "reminder", reason: "quiet_hours", detail: String(r.id) });
    for (const slot of slots) {
      if (slotDue(slot)) skipped.push({ trigger: "check_in", reason: "quiet_hours", detail: slot });
    }
    if (insightDue && !insightDone()) skipped.push({ trigger: "insight", reason: "quiet_hours" });
    return { messages, skipped, state, local: { date: today, minutes, quiet } };
  }

  if (!plant.has_messages) messages.push({ trigger: "welcome", dedupeKey: "welcome" });

  let summaryPlanned = false;
  const lastSummary = at(lastBy.summary);
  const summaryToday = lastSummary !== null && localDate(new Date(lastSummary), tz) === today;
  const quietEnd = timeOfDayMinutes(plant.quiet_end);
  const quietStart = timeOfDayMinutes(plant.quiet_start);
  const sinceQuietEnd = (minutes - quietEnd + 1440) % 1440;
  const endDay = minutes < quietEnd ? addDays(today, -1) : today;
  const beganDuringQuiet = changed && ALERT_MOODS.includes(mood) && sinceMs !== null && !summaryToday &&
    quietStart !== quietEnd && sinceQuietEnd < SUMMARY_WINDOW_MIN &&
    sinceMs >= zonedInstant(quietStart > quietEnd ? addDays(endDay, -1) : endDay, quietStart, tz).getTime() &&
    sinceMs < zonedInstant(endDay, quietEnd, tz).getTime();
  if (beganDuringQuiet && !state.held_needs.includes(mood)) state.held_needs.push(mood);
  if (state.held_needs.length > 0) {
    if (summaryToday) {
      skipped.push({ trigger: "summary", reason: "already_sent" });
    } else if (sinceQuietEnd < SUMMARY_WINDOW_MIN) {
      const card = needsCare(mood) && state.held_needs.includes(mood);
      messages.push({
        trigger: "summary",
        dedupeKey: `summary:${today}`,
        heldNeeds: [...state.held_needs],
        card,
        remindAt: card ? remindAtFor(now, tz, plant.quiet_start, plant.quiet_end) : null,
      });
      summaryPlanned = true;
    } else {
      skipped.push({ trigger: "summary", reason: "summary_window_passed" });
    }
    state.held_needs = [];
  }

  if (changed && ALERT_MOODS.includes(mood) && !beganDuringQuiet) {
    const card = mood === "thirsty";
    messages.push({
      trigger: "mood_change",
      dedupeKey: moodChangeKey(mood, new Date(sinceMs ?? nowMs), tz),
      mood,
      recovery: false,
      card,
      remindAt: card ? remindAtFor(now, tz, plant.quiet_start, plant.quiet_end) : null,
    });
  } else if (changed && mood === "thriving" && needsCare(plant.last_mood) && !summaryPlanned) {
    const needSince = at(plant.last_mood_since);
    const careAt = at(plant.last_care_at);
    if (needSince !== null && careAt !== null && careAt >= needSince) {
      messages.push({
        trigger: "mood_change",
        dedupeKey: moodChangeKey("thriving", new Date(sinceMs ?? nowMs), tz),
        mood: "thriving",
        recovery: true,
        from: plant.last_mood as MoodKey,
        card: false,
        remindAt: null,
      });
    }
  }

  for (const r of dueReminders) messages.push({ trigger: "reminder", dedupeKey: `reminder:${r.id}`, reminder: r });

  const spokeRecently = messages.some((m) => m.trigger !== "reminder") ||
    (["welcome", "mood_change", "summary"] as const).some((t) => {
      const last = at(lastBy[t]);
      return last !== null && nowMs - last < RECENTLY_SPOKE_MS;
    });
  for (const slot of slots) {
    if (!slotDue(slot)) continue;
    const lastCheckIn = at(lastBy.check_in);
    if (lastCheckIn !== null && lastCheckIn >= zonedInstant(today, SLOT_MINUTES[slot], tz).getTime()) continue;
    if (inQuietHours(SLOT_MINUTES[slot], plant.quiet_start, plant.quiet_end)) {
      skipped.push({ trigger: "check_in", reason: "quiet_hours", detail: slot });
    } else if (slot === "morning" && (summaryPlanned || summaryToday)) {
      skipped.push({ trigger: "check_in", reason: "summary_sent", detail: slot });
    } else if (spokeRecently) {
      skipped.push({ trigger: "check_in", reason: "recently_spoke", detail: slot });
    } else {
      messages.push({ trigger: "check_in", dedupeKey: `check_in:${today}:${slot}`, slot });
    }
  }

  if (insightDue && !insightDone()) {
    messages.push({ trigger: "insight", dedupeKey: `insight:${periodStart}`, periodStart, periodEnd: today });
  }

  return { messages, skipped, state, local: { date: today, minutes, quiet } };
}
