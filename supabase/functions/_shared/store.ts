import {
  hourlyWindowStart,
  type PlantContext,
  type Reading,
  RECENT_CARE_DAYS,
  RECENT_CARE_LIMIT,
  type StatusRow,
  type SummaryRow,
} from "./context.ts";
import { localDateWindow } from "./time.ts";
import type {
  AgentSettings,
  AgentState,
  CareEvent,
  CareKind,
  CareLogResult,
  CareOverview,
  CareSource,
  ChatRow,
  DuePlant,
  Insight,
  MoodRow,
  NewInsight,
  NewPlantMessage,
  PushSubscriptionRow,
  Reminder,
  Trigger,
} from "./types.ts";

export class StoreError extends Error {
  constructor(
    readonly what: string,
    readonly code: string | undefined,
    readonly dbMessage: string,
    readonly details?: string | null,
  ) {
    super(`${what}: ${dbMessage}`);
    this.name = "StoreError";
  }
}

type PgError = { message: string; code?: string; details?: string | null } | null;

// deno-lint-ignore no-explicit-any
type Query = any;
type Res = { data: unknown; error: PgError };
export interface Db {
  from(relation: string): Query;
  rpc(fn: string, args?: Record<string, unknown>): Query;
}

function check<T>(res: { data: T | null; error: PgError }, what: string): T {
  if (res.error) throw new StoreError(what, res.error.code, res.error.message, res.error.details);
  return res.data as T;
}

export interface PlantInfo {
  id: string;
  owner_id: string;
  nickname: string;
  location: string | null;
  timezone: string;
  created_at: string;
  chat_last_read_id: number | null;
  commonName: string;
  scientificName: string;
  careNotes: string;
}

export interface CareLogArgs {
  ownerId: string;
  plantId: string;
  kinds: CareKind[];
  occurredAt?: string | null;
  note?: string | null;
  source?: CareSource | null;
  sourceMessageId?: number | null;
  idempotencyKey?: string | null;
}

export interface ReminderArgs {
  ownerId: string;
  plantId: string;
  dueAt: string;
  sourceMessageId: number;
  kind?: CareKind | null;
  idempotencyKey?: string | null;
}

export interface AgentStore {
  getPlant(plantId: string): Promise<PlantInfo | null>;
  loadPlantContext(plantId: string, now: Date): Promise<Omit<PlantContext, "now">>;
  getMood(plantId: string): Promise<MoodRow | null>;
  getCareOverview(plantId: string): Promise<CareOverview | null>;
  listCareEvents(plantId: string, opts?: { since?: Date; limit?: number }): Promise<CareEvent[]>;
  getAgentSettings(plantId: string): Promise<AgentSettings | null>;
  listMessages(plantId: string, opts?: { beforeId?: number; limit?: number }): Promise<ChatRow[]>;
  listContextMessages(plantId: string, beforeId: number, limit?: number): Promise<ChatRow[]>;
  lastUserText(plantId: string): Promise<string | null>;
  insertPlantMessage(row: NewPlantMessage): Promise<ChatRow | null>;
  countModelMessages(plantId: string, trigger: Trigger, since: Date): Promise<number>;
  careLogApply(args: CareLogArgs): Promise<CareLogResult>;
  appendCareLogMessage(plantId: string, idempotencyKey: string, messageId: number): Promise<void>;
  reminderSet(args: ReminderArgs): Promise<Reminder>;
  listReminders(ids: number[]): Promise<Reminder[]>;
  markReminderSent(reminderId: number, messageId: number, at: Date): Promise<boolean>;
  agentDuePlants(now: Date): Promise<DuePlant[]>;
  getAgentState(plantId: string): Promise<AgentState | null>;
  saveAgentState(state: AgentState): Promise<void>;
  insertInsight(row: NewInsight): Promise<Insight | null>;
  getInsight(plantId: string, periodStart: string): Promise<Insight | null>;
  listReadingSummaries(plantId: string, grain: "hourly" | "daily", from: string, to: string): Promise<SummaryRow[]>;
  listPushSubscriptions(ownerId: string): Promise<PushSubscriptionRow[]>;
  disablePushSubscription(id: number, at: Date): Promise<void>;
  touchPushSubscription(id: number, at: Date): Promise<void>;
}

const SUMMARY_COLS = [
  "bucket",
  ...["temperature_c", "humidity_pct", "lux"].flatMap((m) => [`${m}_n`, `${m}_avg`, `${m}_min`, `${m}_max`]),
  "soil_raw_n",
  "soil_pct_avg",
  "soil_pct_min",
  "soil_pct_max",
].join(",");

export const CONTEXT_ROWS_FILTER = "role.eq.event,kind.eq.care_logged,and(role.eq.plant,trigger.neq.reply)";

export class SupabaseAgentStore implements AgentStore {
  constructor(
    private readonly admin: Db,
    private readonly log: (event: Record<string, unknown>) => void = (e) => console.log(JSON.stringify(e)),
  ) {}

  async getPlant(plantId: string): Promise<PlantInfo | null> {
    const rows = check(
      await this.admin.from("plants")
        .select(
          "id, owner_id, nickname, location, timezone, created_at, chat_last_read_id, " +
            "profile:plant_profiles(common_name, scientific_name, care_notes)",
        )
        .eq("id", plantId).limit(1),
      "plant",
    ) as unknown as (Omit<PlantInfo, "commonName" | "scientificName" | "careNotes"> & {
      profile: { common_name: string; scientific_name: string; care_notes: string };
    })[];
    const p = rows[0];
    if (!p) return null;
    const { profile, ...rest } = p;
    return {
      ...rest,
      commonName: profile.common_name,
      scientificName: profile.scientific_name,
      careNotes: profile.care_notes,
    };
  }

  async loadPlantContext(plantId: string, now: Date): Promise<Omit<PlantContext, "now">> {
    const plant = await this.getPlant(plantId);
    if (!plant) throw new StoreError("plant", "P0002", "plant_not_found");

    const nowIso = now.toISOString();
    const hourlyFrom = hourlyWindowStart(now).toISOString();
    const careSince = new Date(now.getTime() - RECENT_CARE_DAYS * 86_400_000);
    const [thresholds, statusRows, deviceRows, mood, care, recentCare] = await Promise.all([
      this.admin.rpc("effective_thresholds", { p_plant_id: plantId }).then((r: Res) => check(r, "thresholds")),
      this.admin.from("plant_status_v").select("*").eq("plant_id", plantId).limit(1).then((r: Res) =>
        check(r, "status")
      ),
      this.admin.from("devices").select("id").eq("plant_id", plantId).limit(1).then((r: Res) => check(r, "device")),
      this.optional("mood", () => this.getMood(plantId)),
      this.optional("care_overview", () => this.getCareOverview(plantId)),
      this.listCareEvents(plantId, { since: careSince, limit: RECENT_CARE_LIMIT }),
    ]);

    let latest: Reading | null = null;
    let hourly: SummaryRow[] = [];
    let daily: SummaryRow[] = [];
    const deviceId = (deviceRows as { id: string }[])[0]?.id;
    const week = localDateWindow(now, plant.timezone, 7);
    if (deviceId) {
      const [l, h, d] = await Promise.all([
        this.admin.from("readings_v")
          .select("recorded_at, temperature_c, humidity_pct, lux, soil_pct")
          .eq("device_id", deviceId).in("clock_source", ["ntp", "backfilled"]).lte("recorded_at", nowIso)
          .order("recorded_at", { ascending: false }).limit(1)
          .then((r: Res) => check(r, "latest reading")),
        this.admin.from("readings_hourly_v").select(SUMMARY_COLS)
          .eq("device_id", deviceId).gte("bucket", hourlyFrom).lte("bucket", nowIso)
          .order("bucket").then((r: Res) => check(r, "hourly")),
        this.admin.from("readings_daily_v").select(SUMMARY_COLS)
          .eq("device_id", deviceId).gte("bucket", week.from).lte("bucket", week.to).order("bucket")
          .then((r: Res) => check(r, "daily")),
      ]);
      latest = (l as Reading[])[0] ?? null;
      hourly = h as unknown as SummaryRow[];
      daily = d as unknown as SummaryRow[];
    }

    return {
      nickname: plant.nickname,
      location: plant.location,
      timezone: plant.timezone,
      commonName: plant.commonName,
      scientificName: plant.scientificName,
      careNotes: plant.careNotes,
      thresholds,
      status: ((statusRows as StatusRow[])[0]) ?? null,
      latest,
      hourly,
      daily,
      mood,
      care,
      recentCare,
    };
  }

  private async optional<T>(part: string, fn: () => Promise<T | null>): Promise<T | null> {
    try {
      return await fn();
    } catch (e) {
      this.log({ event: "context_part_unavailable", part, error: (e as Error).message });
      return null;
    }
  }

  async getMood(plantId: string): Promise<MoodRow | null> {
    const rows = check(await this.admin.from("plant_mood_v").select("*").eq("plant_id", plantId).limit(1), "mood");
    return (rows as MoodRow[])[0] ?? null;
  }

  async getCareOverview(plantId: string): Promise<CareOverview | null> {
    return (check(await this.admin.rpc("care_overview", { p_plant_id: plantId }), "care_overview") as CareOverview) ??
      null;
  }

  async listCareEvents(plantId: string, opts: { since?: Date; limit?: number } = {}): Promise<CareEvent[]> {
    let q = this.admin.from("care_events").select("*").eq("plant_id", plantId);
    if (opts.since) q = q.gte("occurred_at", opts.since.toISOString());
    const rows = check(
      await q.order("occurred_at", { ascending: false }).order("id", { ascending: false }).limit(opts.limit ?? 50),
      "care events",
    );
    return rows as CareEvent[];
  }

  async getAgentSettings(plantId: string): Promise<AgentSettings | null> {
    const rows = check(
      await this.admin.from("agent_settings").select("*").eq("plant_id", plantId).limit(1),
      "settings",
    );
    return (rows as AgentSettings[])[0] ?? null;
  }

  async listMessages(plantId: string, opts: { beforeId?: number; limit?: number } = {}): Promise<ChatRow[]> {
    let q = this.admin.from("chat_messages").select("*").eq("plant_id", plantId);
    if (opts.beforeId !== undefined) q = q.lt("id", opts.beforeId);
    const rows = check(await q.order("id", { ascending: false }).limit(opts.limit ?? 50), "messages") as ChatRow[];
    return rows.reverse();
  }

  async listContextMessages(plantId: string, beforeId: number, limit = 12): Promise<ChatRow[]> {
    const rows = check(
      await this.admin.from("chat_messages").select("*")
        .eq("plant_id", plantId).lt("id", beforeId).or(CONTEXT_ROWS_FILTER)
        .order("id", { ascending: false }).limit(limit),
      "context messages",
    ) as ChatRow[];
    return rows.reverse();
  }

  async lastUserText(plantId: string): Promise<string | null> {
    const rows = check(
      await this.admin.from("chat_messages").select("content")
        .eq("plant_id", plantId).eq("role", "user").eq("kind", "text")
        .order("id", { ascending: false }).limit(1),
      "last user message",
    ) as { content: string }[];
    return rows[0]?.content ?? null;
  }

  async insertPlantMessage(row: NewPlantMessage): Promise<ChatRow | null> {
    const res = await this.admin.from("chat_messages").insert(row).select("*").single();
    if (res.error?.code === "23505" && (row.dedupe_key || row.trigger === "care_thanks")) return null;
    return check(res, "insert message") as ChatRow;
  }

  async countModelMessages(plantId: string, trigger: Trigger, since: Date): Promise<number> {
    const res = await this.admin.from("chat_messages").select("id", { count: "exact", head: true })
      .eq("plant_id", plantId).eq("role", "plant").eq("trigger", trigger).not("model", "is", null)
      .gte("created_at", since.toISOString());
    if (res.error) throw new StoreError("count messages", res.error.code, res.error.message, res.error.details);
    return res.count ?? 0;
  }

  async careLogApply(a: CareLogArgs): Promise<CareLogResult> {
    return check(
      await this.admin.rpc("care_log_apply", {
        p_owner_id: a.ownerId,
        p_plant_id: a.plantId,
        p_kinds: a.kinds,
        p_occurred_at: a.occurredAt ?? null,
        p_note: a.note ?? null,
        p_source: a.source ?? null,
        p_source_message_id: a.sourceMessageId ?? null,
        p_idempotency_key: a.idempotencyKey ?? null,
      }),
      "care_log_apply",
    ) as CareLogResult;
  }

  async appendCareLogMessage(plantId: string, idempotencyKey: string, messageId: number): Promise<void> {
    const rows = check(
      await this.admin.from("care_log_requests").select("message_ids")
        .eq("plant_id", plantId).eq("idempotency_key", idempotencyKey).limit(1),
      "care log request",
    ) as { message_ids: number[] }[];
    const ids = rows[0]?.message_ids;
    if (!ids || ids.includes(messageId)) return;
    check(
      await this.admin.from("care_log_requests").update({ message_ids: [...ids, messageId] })
        .eq("plant_id", plantId).eq("idempotency_key", idempotencyKey),
      "append care log message",
    );
  }

  async reminderSet(a: ReminderArgs): Promise<Reminder> {
    return check(
      await this.admin.rpc("reminder_set", {
        p_owner_id: a.ownerId,
        p_plant_id: a.plantId,
        p_due_at: a.dueAt,
        p_source_message_id: a.sourceMessageId,
        p_kind: a.kind ?? null,
        p_idempotency_key: a.idempotencyKey ?? null,
      }).single(),
      "reminder_set",
    ) as Reminder;
  }

  async listReminders(ids: number[]): Promise<Reminder[]> {
    if (ids.length === 0) return [];
    return check(
      await this.admin.from("reminders").select("*").in("id", ids).order("due_at"),
      "reminders",
    ) as Reminder[];
  }

  async markReminderSent(reminderId: number, messageId: number, at: Date): Promise<boolean> {
    const rows = check(
      await this.admin.from("reminders").update({ sent_at: at.toISOString(), sent_message_id: messageId })
        .eq("id", reminderId).is("sent_at", null).is("cancelled_at", null).select("id"),
      "mark reminder sent",
    ) as { id: number }[];
    return rows.length === 1;
  }

  async agentDuePlants(now: Date): Promise<DuePlant[]> {
    return check(
      await this.admin.rpc("agent_due_plants", { p_now: now.toISOString() }),
      "agent_due_plants",
    ) as DuePlant[];
  }

  async getAgentState(plantId: string): Promise<AgentState | null> {
    const rows = check(
      await this.admin.from("agent_state").select("plant_id, last_mood, last_mood_since, held_needs, last_tick_at")
        .eq("plant_id", plantId).limit(1),
      "agent state",
    );
    return (rows as AgentState[])[0] ?? null;
  }

  async saveAgentState(s: AgentState): Promise<void> {
    check(
      await this.admin.from("agent_state").upsert({ ...s, updated_at: new Date().toISOString() }, {
        onConflict: "plant_id",
      }),
      "save agent state",
    );
  }

  async insertInsight(row: NewInsight): Promise<Insight | null> {
    const res = await this.admin.from("insights").insert(row).select("*").single();
    if (res.error?.code === "23505") return null;
    return check(res, "insert insight") as Insight;
  }

  async getInsight(plantId: string, periodStart: string): Promise<Insight | null> {
    return check(
      await this.admin.from("insights").select("*").eq("plant_id", plantId).eq("period_start", periodStart)
        .maybeSingle(),
      "weekly insight",
    ) as Insight | null;
  }

  async listReadingSummaries(plantId: string, grain: "hourly" | "daily", from: string, to: string) {
    const devices = check(await this.admin.from("devices").select("id").eq("plant_id", plantId).limit(1), "device") as {
      id: string;
    }[];
    if (!devices[0]) return [];
    const view = grain === "hourly" ? "readings_hourly_v" : "readings_daily_v";
    return check(
      await this.admin.from(view).select(SUMMARY_COLS).eq("device_id", devices[0].id).gte("bucket", from)
        .lte("bucket", to).order("bucket"),
      view,
    ) as unknown as SummaryRow[];
  }

  async listPushSubscriptions(ownerId: string): Promise<PushSubscriptionRow[]> {
    return check(
      await this.admin.from("push_subscriptions").select("*").eq("owner_id", ownerId).is("disabled_at", null),
      "push subscriptions",
    ) as PushSubscriptionRow[];
  }

  async disablePushSubscription(id: number, at: Date): Promise<void> {
    check(
      await this.admin.from("push_subscriptions").update({ disabled_at: at.toISOString() }).eq("id", id)
        .is("disabled_at", null),
      "disable push subscription",
    );
  }

  async touchPushSubscription(id: number, at: Date): Promise<void> {
    check(
      await this.admin.from("push_subscriptions").update({ last_seen_at: at.toISOString() }).eq("id", id),
      "touch push subscription",
    );
  }
}
