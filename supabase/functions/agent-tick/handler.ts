import type { AnthropicConfig } from "../_shared/anthropic.ts";
import { timingSafeEqual } from "../_shared/auth.ts";
import { buildContextBlock, type PlantContext } from "../_shared/context.ts";
import { writeText } from "../_shared/generate.ts";
import { errorResponse, isUuid, json, methodGate, readJsonObject } from "../_shared/http.ts";
import { StoreError } from "../_shared/store.ts";
import type { AgentState, ChatRow, DuePlant, ProactiveTrigger } from "../_shared/types.ts";
import { buildProactivePrompt, PROACTIVE_MAX_CHARS } from "../_shared/voice.ts";
import { compose } from "./compose.ts";
import { decide, type Plan, type Skip } from "./decide.ts";
import { type Finding, weeklyFinding } from "./insight.ts";
import { tickTimeZone, zonedInstant } from "./local.ts";
import { HELD_FOR_QUIET, type NotifierDeps, type Notify, type NotifyOutcome } from "./notify.ts";
import type { TickStore } from "./store.ts";

export const SECRET_HEADER = "x-agent-tick-secret";
export const LEASE_SECONDS = 240;
export const DEFAULT_TICK_BUDGET_MS = 100_000;

export interface Deps {
  store: TickStore;
  secret: string | undefined;
  allowNow: boolean;
  anthropic: AnthropicConfig;
  makeNotifier: (deps: Omit<NotifierDeps, "env">) => Notify;
  now?: () => Date;
  clock?: () => number;
  tickBudgetMs?: number;
  log?: (event: Record<string, unknown>) => void;
}

export interface SentItem {
  plant_id: string;
  message_id: number;
  trigger: ProactiveTrigger;
  pushed: number;
  held_for_quiet?: true;
}
export type SkippedItem =
  | (Skip & { plant_id: string })
  | { plant_id: string; trigger: null; reason: "busy" };
export interface TickResult {
  now: string;
  plants: number;
  sent: SentItem[];
  skipped: SkippedItem[];
  errors: { plant_id: string; error: string }[];
}

export function createHandler(deps: Deps): (req: Request) => Promise<Response> {
  const now = deps.now ?? (() => new Date());
  return async (req) => {
    const gate = methodGate(req);
    if (gate) return gate;
    const given = req.headers.get(SECRET_HEADER) ?? "";
    if (!deps.secret || !timingSafeEqual(given, deps.secret)) return errorResponse(401, "unauthorized");

    const body = await readJsonObject(req);
    if (!body) return errorResponse(400, "invalid_json");
    if (body.plant_id !== undefined && !isUuid(body.plant_id)) return errorResponse(400, "invalid_plant_id");
    let at = now();
    if (body.now !== undefined) {
      if (!deps.allowNow) return errorResponse(400, "now_not_allowed");
      const t = typeof body.now === "string" ? Date.parse(body.now) : NaN;
      if (Number.isNaN(t)) return errorResponse(400, "invalid_now");
      at = new Date(t);
    }
    return json(200, await runTick(deps, at, body.plant_id as string | undefined));
  };
}

export async function runTick(deps: Deps, now: Date, plantId?: string): Promise<TickResult> {
  const log = deps.log ?? ((e) => console.log(JSON.stringify(e)));
  const clock = deps.clock ?? Date.now;
  const started = clock();
  const deadline = started + (deps.tickBudgetMs ?? DEFAULT_TICK_BUDGET_MS);
  const wallClock = () => new Date(now.getTime() + Math.max(0, clock() - started));
  const result: TickResult = { now: now.toISOString(), plants: 0, sent: [], skipped: [], errors: [] };

  const plants = (await deps.store.agentDuePlants(now)).filter((p) => !plantId || p.plant_id === plantId);
  result.plants = plants.length;
  const notify = deps.makeNotifier({ store: deps.store, now, log });

  for (const plant of plants) {
    let acquired = false;
    try {
      acquired = await deps.store.claimPlant(plant.plant_id, LEASE_SECONDS);
      if (!acquired) {
        result.skipped.push({ plant_id: plant.plant_id, trigger: null, reason: "busy" });
        continue;
      }
      await tickPlant({ ...deps, log, clock, deadline, notify, wallClock }, plant, now, result);
    } catch (e) {
      log({ event: "agent_tick_plant_failed", plant_id: plant.plant_id, error: (e as Error).message });
      result.errors.push({ plant_id: plant.plant_id, error: (e as Error).message });
    } finally {
      if (acquired) {
        await deps.store.releasePlant(plant.plant_id).catch((e) =>
          log({ event: "agent_tick_release_failed", plant_id: plant.plant_id, error: (e as Error).message })
        );
      }
    }
  }
  log({
    event: "agent_tick",
    now: result.now,
    plants: result.plants,
    sent: result.sent.length,
    skipped: result.skipped.length,
    errors: result.errors.length,
  });
  return result;
}

interface TickDeps extends Deps {
  log: (event: Record<string, unknown>) => void;
  clock: () => number;
  deadline: number;
  notify: Notify;
  wallClock: () => Date;
}

const QUIET = "quiet";

async function quietAt(deps: TickDeps, plant: DuePlant, now: Date): Promise<boolean> {
  const at = deps.wallClock();
  if (Math.floor(at.getTime() / 60_000) === Math.floor(now.getTime() / 60_000)) return plant.in_quiet_hours;
  return await deps.store.quietAt(plant.plant_id, at);
}

function holdForSummary(state: AgentState, plan: Plan): void {
  const needs = plan.trigger === "summary"
    ? plan.heldNeeds
    : plan.trigger === "mood_change" && !plan.recovery
    ? [plan.mood]
    : [];
  for (const need of needs) if (!state.held_needs.includes(need)) state.held_needs.push(need);
}

async function tickPlant(deps: TickDeps, plant: DuePlant, now: Date, result: TickResult): Promise<void> {
  const { store } = deps;
  const id = plant.plant_id;
  const reminders = plant.due_reminder_ids?.length ? await store.listReminders(plant.due_reminder_ids) : [];
  const decision = decide({ now, plant, reminders });
  for (const s of decision.skipped) result.skipped.push({ plant_id: id, ...s });

  const existing = new Set(await store.existingDedupeKeys(id, decision.messages.map((m) => m.dedupeKey)));
  const plans: Plan[] = [];
  for (const m of decision.messages) {
    if (existing.has(m.dedupeKey)) {
      result.skipped.push({ plant_id: id, trigger: m.trigger, reason: "already_sent", detail: m.dedupeKey });
      if (m.trigger === "reminder") await closeReminderFromExisting(store, id, m.dedupeKey, m.reminder.id, now);
    } else {
      plans.push(m);
    }
  }

  if (plans.length > 0) {
    const ctx = { ...await store.loadPlantContext(id, now), timezone: tickTimeZone(plant, now) };
    const lastUser = await store.lastUserText(id);
    let quietStarted = false;
    for (const plan of plans) {
      try {
        quietStarted ||= await quietAt(deps, plant, now);
        const sent = quietStarted ? QUIET : await writePlan(deps, plant, plan, ctx, lastUser, now, result);
        if (sent === QUIET) {
          quietStarted = true;
          holdForSummary(decision.state, plan);
          result.skipped.push({ plant_id: id, trigger: plan.trigger, reason: "quiet_hours", detail: plan.dedupeKey });
        } else if (sent) {
          result.sent.push(sent);
          if (sent.held_for_quiet) {
            quietStarted = true;
            holdForSummary(decision.state, plan);
          }
        }
      } catch (e) {
        if (!(e instanceof StoreError) || e.code !== "P0R01" || plan.trigger !== "reminder") throw e;
        result.skipped.push({ plant_id: id, trigger: "reminder", reason: "not_pending", detail: plan.dedupeKey });
      }
    }
  }
  await store.saveAgentState(decision.state);
}

async function closeReminderFromExisting(
  store: TickStore,
  plantId: string,
  key: string,
  reminderId: number,
  now: Date,
) {
  const rows = await store.listMessages(plantId, { limit: 50 });
  const msg = rows.find((r) => r.dedupe_key === key);
  if (msg) await store.markReminderSent(reminderId, msg.id, now);
}

async function writePlan(
  deps: TickDeps,
  plant: DuePlant,
  plan: Plan,
  ctx: Omit<PlantContext, "now">,
  lastUser: string | null,
  now: Date,
  result: TickResult,
): Promise<SentItem | typeof QUIET | null> {
  const { store, log } = deps;
  const id = plant.plant_id;

  let insight: ({ id: number } & Finding) | undefined;
  if (plan.trigger === "insight") {
    let row = await store.getInsight(id, plan.periodStart);
    if (!row) {
      const finding = await findInsight(store, plant, plan, ctx, now);
      if (!finding) {
        result.skipped.push({ plant_id: id, trigger: "insight", reason: "not_enough_data" });
        return null;
      }
      row = await store.insertInsight({
        plant_id: id,
        ...finding,
        period_start: plan.periodStart,
        period_end: plan.periodEnd,
      }) ?? await store.getInsight(id, plan.periodStart);
    }
    if (!row || row.message_id !== null) {
      result.skipped.push({ plant_id: id, trigger: "insight", reason: "already_sent", detail: plan.dedupeKey });
      return null;
    }
    insight = { id: row.id, kind: row.kind, title: row.title, body: row.body };
  }

  const c = compose(plan, { plant, now, soilPct: ctx.latest?.soil_pct ?? null, insight });
  const voice = {
    nickname: ctx.nickname,
    commonName: ctx.commonName,
    scientificName: ctx.scientificName,
    mood: plant.mood,
  };
  const prompt = buildProactivePrompt(voice, buildContextBlock({ ...ctx, now }), plan.trigger, {
    ...c.options,
    lastUserMessage: lastUser,
  });
  const remaining = deps.deadline - deps.clock();
  const text = await writeText(
    { ...deps.anthropic, budgetMs: Math.max(0, Math.min(deps.anthropic.budgetMs ?? remaining, remaining)) },
    prompt,
    c.fallback,
    {
      maxChars: PROACTIVE_MAX_CHARS,
      log,
      logFields: { plant_id: id, trigger: plan.trigger },
      skipReason: remaining <= 0 ? "tick_budget" : undefined,
    },
  );

  if (await quietAt(deps, plant, now)) return QUIET;

  const row = await store.insertPlantMessage({
    plant_id: id,
    role: "plant",
    kind: c.kind,
    trigger: plan.trigger,
    content: text.content,
    payload: c.payload,
    reply_to: null,
    dedupe_key: plan.dedupeKey,
    ...(plan.trigger === "reminder" ? { created_at: now.toISOString() } : {}),
    based_on_reading_at: typeof plant.based_on_reading_at === "string" ? plant.based_on_reading_at : null,
    model: text.model,
    tokens_in: text.tokens_in,
    tokens_out: text.tokens_out,
    error: text.error,
  });
  if (!row) {
    result.skipped.push({ plant_id: id, trigger: plan.trigger, reason: "already_sent", detail: plan.dedupeKey });
    return null;
  }

  const item = { plant_id: id, message_id: row.id, trigger: plan.trigger };
  const pushed = await safeNotify(deps, row, plant);
  return pushed === HELD_FOR_QUIET ? { ...item, pushed: 0, held_for_quiet: true } : { ...item, pushed };
}

async function findInsight(
  store: TickStore,
  plant: DuePlant,
  plan: Extract<Plan, { trigger: "insight" }>,
  ctx: Omit<PlantContext, "now">,
  now: Date,
): Promise<Finding | null> {
  const from = zonedInstant(plan.periodStart, 0, ctx.timezone);
  const [hourly, daily, care] = await Promise.all([
    store.listReadingSummaries(plant.plant_id, "hourly", from.toISOString(), now.toISOString()),
    store.listReadingSummaries(plant.plant_id, "daily", plan.periodStart, plan.periodEnd),
    store.listCareEvents(plant.plant_id, { since: from, limit: 200 }),
  ]);
  return weeklyFinding({
    hourly,
    daily,
    care,
    thresholds: ctx.thresholds,
    timeZone: ctx.timezone,
    periodStart: plan.periodStart,
    periodEnd: plan.periodEnd,
  });
}

async function safeNotify(deps: TickDeps, message: ChatRow, plant: DuePlant): Promise<NotifyOutcome> {
  try {
    return await deps.notify({
      message,
      plant,
      quietAtDelivery: () => deps.store.quietAt(plant.plant_id, deps.wallClock()),
    });
  } catch (e) {
    deps.log({ event: "notify_failed", plant_id: plant.plant_id, message_id: message.id, error: (e as Error).message });
    return 0;
  }
}
