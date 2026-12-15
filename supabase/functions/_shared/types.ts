export const MOODS = [
  "thriving",
  "thirsty",
  "needs_light",
  "too_cold",
  "too_warm",
  "resting",
  "uneasy",
  "offline",
  "no_data",
] as const;
export type MoodKey = typeof MOODS[number];

export const NEEDS_CARE_MOODS: readonly MoodKey[] = ["thirsty", "too_cold", "too_warm", "needs_light"];

export function needsCare(mood: MoodKey | null | undefined): boolean {
  return mood !== null && mood !== undefined && NEEDS_CARE_MOODS.includes(mood);
}

export const CARE_KINDS = ["watered", "misted", "fertilised", "repotted", "moved"] as const;
export type CareKind = typeof CARE_KINDS[number];

export type CareSource = "chat" | "quick_action" | "notification";

export const TRIGGERS = [
  "reply",
  "welcome",
  "check_in",
  "mood_change",
  "care_thanks",
  "reminder",
  "summary",
  "insight",
] as const;
export type Trigger = typeof TRIGGERS[number];
export type ProactiveTrigger = Exclude<Trigger, "reply" | "care_thanks">;

export type MessageRole = "user" | "plant" | "event";
export type MessageKind = "text" | "care_prompt" | "care_logged" | "event";

export type CheckInSlot = "morning" | "midday" | "evening";

export type SuggestionAction = "send" | "open_care" | "open_mood" | "open_log_care";
export type Suggestion = {
  label: string;
  action: SuggestionAction;
};

export type CarePromptAction = {
  id: "log_care" | "remind";
  label: string;
  remind_at?: string;
};

export type PlantPayloadExtras = {
  suggestions?: Suggestion[];
  mood?: MoodKey;
  insight_id?: number;
  reminder_id?: number;
  care_event_ids?: number[];
  held_needs?: MoodKey[];
};

export type CarePromptPayload = PlantPayloadExtras & {
  care_kind: CareKind;
  title: string;
  body: string;
  actions: CarePromptAction[];
};

export type CareLoggedPayload = {
  kinds: CareKind[];
  occurred_at: string;
  event_ids: number[];
  source_message_id?: number;
};

export type EventPayload = {
  label: string;
  kinds: CareKind[];
  occurred_at: string;
  event_ids?: number[];
};

export type MessagePayload = PlantPayloadExtras | CarePromptPayload | CareLoggedPayload | EventPayload;

export interface ChatRow {
  id: number;
  plant_id: string;
  role: MessageRole;
  kind: MessageKind;
  payload: Record<string, unknown>;
  trigger: Trigger | null;
  dedupe_key: string | null;
  content: string;
  created_at: string;
  based_on_reading_at: string | null;
  reply_to: number | null;
  model: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  error: string | null;
}

export interface NewPlantMessage {
  created_at?: string;
  plant_id: string;
  role: "plant";
  kind: "text" | "care_prompt";
  trigger: Trigger;
  content: string;
  payload: PlantPayloadExtras | CarePromptPayload;
  reply_to?: number | null;
  dedupe_key?: string | null;
  based_on_reading_at: string | null;
  model: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  error: string | null;
}

export interface CareEvent {
  id: number;
  plant_id: string;
  kind: CareKind;
  note: string | null;
  occurred_at: string;
  source: CareSource;
  source_message_id: number | null;
  created_at: string;
}

export interface AgentSettings {
  plant_id: string;
  check_in_mode: "changes_only" | "morning_evening" | "three_daily";
  quiet_start: string;
  quiet_end: string;
  notify_care: boolean;
  notify_morning: boolean;
  notify_weekly_insight: boolean;
  show_on_lock_screen: boolean;
  updated_at: string;
}

export interface Reminder {
  id: number;
  plant_id: string;
  kind: CareKind;
  due_at: string;
  source_message_id: number | null;
  created_at: string;
  sent_at: string | null;
  sent_message_id: number | null;
  cancelled_at: string | null;
}

export type InsightKind = "soil_drying" | "light" | "temperature" | "humidity" | "care_rhythm" | "general";

export interface Insight {
  id: number;
  plant_id: string;
  kind: InsightKind;
  title: string;
  body: string;
  period_start: string;
  period_end: string;
  message_id: number | null;
  created_at: string;
  read_at: string | null;
}

export interface NewInsight {
  plant_id: string;
  kind: InsightKind;
  title: string;
  body: string;
  period_start: string;
  period_end: string;
}

export interface PushSubscriptionRow {
  id: number;
  owner_id: string;
  platform: "ios" | "web";
  token: string;
  keys: Record<string, string>;
  created_at: string;
  last_seen_at: string;
  disabled_at: string | null;
}

export type MoodMetric = "soil" | "light" | "temperature" | "humidity";

export interface MoodRow {
  plant_id: string;
  mood: MoodKey;
  headline: string;
  detail: string;
  metric: MoodMetric | null;
  since: string | null;
  based_on_reading_at: string | null;
  in_quiet_hours: boolean;
  computed_at: string;
}

export interface CareWeekDay {
  date: string;
  care_kinds: CareKind[];
  needs_care: boolean;
  streak_ok: boolean;
  is_today: boolean;
}

export interface UpcomingCare {
  kind: CareKind;
  title: string;
  due_at: string;
  hint: string;
  reason: "soil_drying" | "humidity_low" | "schedule" | "not_logged";
}

export interface CareOverview {
  plant_id: string;
  timezone: string;
  today: string;
  streak_days: number;
  streak_since: string | null;
  week: CareWeekDay[];
  last_event: Pick<CareEvent, "id" | "kind" | "occurred_at" | "note" | "source"> | null;
  next_water_at: string | null;
  next_water_hint: string;
  upcoming: UpcomingCare[];
  counts_30d: Record<CareKind, number>;
  last_by_kind: Record<CareKind, string | null>;
}

export interface CareLogResult {
  replayed: boolean;
  events: CareEvent[];
  messages: ChatRow[];
}

export interface AgentState {
  plant_id: string;
  last_mood: MoodKey | null;
  last_mood_since: string | null;
  held_needs: MoodKey[];
  last_tick_at: string | null;
}

export interface DuePlant {
  plant_id: string;
  owner_id: string;
  nickname: string;
  timezone: string;
  local_now: string;
  mood: MoodKey;
  mood_since: string | null;
  mood_metric: MoodMetric | null;
  in_quiet_hours: boolean;
  check_in_mode: AgentSettings["check_in_mode"];
  quiet_start: string;
  quiet_end: string;
  notify_care: boolean;
  notify_morning: boolean;
  notify_weekly_insight: boolean;
  show_on_lock_screen: boolean;
  last_mood: MoodKey | null;
  last_mood_since: string | null;
  held_needs: MoodKey[];
  has_messages: boolean;
  last_by_trigger: Partial<Record<Trigger, string>>;
  due_reminder_ids: number[];
  last_care_at: string | null;
  [extra: string]: unknown;
}
