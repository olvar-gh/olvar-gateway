import { type AnthropicConfig, AnthropicError, chatCompletion, DEFAULT_BUDGET_MS } from "../_shared/anthropic.ts";
import { authenticate, type VerifyUser } from "../_shared/auth.ts";
import { buildContextBlock } from "../_shared/context.ts";
import { fallbackText } from "../_shared/fallbacks.ts";
import type { WrittenText } from "../_shared/generate.ts";
import { errorResponse, json, methodGate, readJsonObject } from "../_shared/http.ts";
import { type AgentStore, StoreError } from "../_shared/store.ts";
import type { CareLogResult, CareOverview, ChatRow } from "../_shared/types.ts";
import { buildProactivePrompt, PROACTIVE_MAX_CHARS, stripEmDashes } from "../_shared/voice.ts";
import { parseAction } from "./request.ts";

const DAY_MS = 86_400_000;
const DAILY_CAP = 20;
const INVALID = new Set([
  "invalid_kinds",
  "invalid_occurred_at",
  "invalid_note",
  "invalid_source",
  "invalid_source_message",
  "invalid_idempotency_key",
  "invalid_remind_at",
  "invalid_kind",
]);

export type Store = Pick<
  AgentStore,
  | "careLogApply"
  | "reminderSet"
  | "loadPlantContext"
  | "getCareOverview"
  | "insertPlantMessage"
  | "appendCareLogMessage"
>;

export interface Deps {
  store: Store;
  verifyUser: VerifyUser;
  canSeePlant(jwt: string, plantId: string): Promise<boolean>;
  priorLogs(plantId: string, eventId: number, since: Date): Promise<number>;
  findThanks(plantId: string, eventIds: number[]): Promise<ChatRow | null>;
  anthropic: AnthropicConfig;
  now?: () => Date;
  log?: (event: Record<string, unknown>) => void;
}

export function createHandler(deps: Deps): (req: Request) => Promise<Response> {
  const now = deps.now ?? (() => new Date());
  return async (req) => {
    const gate = methodGate(req);
    if (gate) return gate;
    const startedAt = (deps.anthropic.now ?? Date.now)();
    const caller = await authenticate(req, deps.verifyUser);
    if (!caller) return errorResponse(401, "unauthorized");
    const body = await readJsonObject(req);
    if (!body) return errorResponse(400, "invalid_json");
    const action = parseAction(body, caller.userId, now());
    if ("error" in action) return errorResponse(400, action.error);

    const plantId = "log" in action ? action.log.plantId : action.reminder.plantId;
    if (!await deps.canSeePlant(caller.jwt, plantId)) return errorResponse(404, "plant_not_found");

    let result: CareLogResult;
    try {
      if ("reminder" in action) {
        return json(200, { reminder: await deps.store.reminderSet(action.reminder) });
      }
      result = await deps.store.careLogApply(action.log);
    } catch (e) {
      if (e instanceof StoreError) {
        if (e.code === "P0002") return errorResponse(404, "plant_not_found");
        if (e.code === "22023" && INVALID.has(e.dbMessage)) return errorResponse(400, e.dbMessage);
      }
      throw e;
    }
    if (result.replayed) {
      if (result.messages.some((m) => m.trigger === "care_thanks")) return json(200, result);
      const ids = result.events.map((event) => event.id);
      if (!ids.length) throw new Error("Missing care events");
      const thanks = await deps.findThanks(plantId, ids);
      if (thanks) return json(200, { ...result, messages: [...result.messages, thanks] });
    }

    const thanks = await thankOwner(deps, result, now(), startedAt);
    const key = action.log.idempotencyKey;
    if (key) await deps.store.appendCareLogMessage(plantId, key, thanks.id);
    return json(200, { ...result, messages: [...result.messages, thanks] });
  };
}

async function thankOwner(deps: Deps, result: CareLogResult, now: Date, startedAt: number): Promise<ChatRow> {
  const { store, anthropic } = deps;
  const event = result.messages[0];
  const plantId = event.plant_id;
  const kinds = result.events.map((e) => e.kind);
  const since = new Date(Date.parse(event.created_at) - DAY_MS);
  let care: CareOverview | null | undefined;
  let reading: string | null = null;
  let text: WrittenText;
  try {
    if (result.replayed) throw new AnthropicError("care_thanks_recovered", false);
    if (!anthropic.apiKey) throw new AnthropicError("ANTHROPIC_API_KEY is not set", false);
    if (await deps.priorLogs(plantId, event.id, since) >= DAILY_CAP) {
      throw new AnthropicError("claude_daily_cap", false);
    }

    const ctx = await store.loadPlantContext(plantId, now);
    care = ctx.care;
    const facts = [`Care just logged: ${event.content}`];
    if (care) facts.push(`Care streak: ${care.streak_days} days`);
    if (care?.next_water_at) facts.push(`Next watering: ${care.next_water_hint}`);
    const prompt = buildProactivePrompt(
      { ...ctx, mood: ctx.mood?.mood },
      buildContextBlock({ ...ctx, now }),
      "care_thanks",
      { facts },
    );

    const remaining = startedAt + (anthropic.budgetMs ?? DEFAULT_BUDGET_MS) - (anthropic.now ?? Date.now)();
    if (remaining <= 0) throw new AnthropicError("timeout", false);
    const reply = await chatCompletion(anthropic, prompt, Math.min(anthropic.timeoutMs, remaining));
    if (Array.from(reply.content).length > PROACTIVE_MAX_CHARS) throw new AnthropicError("reply too long", false);
    text = {
      content: stripEmDashes(reply.content),
      model: reply.model,
      tokens_in: reply.tokensIn,
      tokens_out: reply.tokensOut,
      error: null,
    };
    reading = ctx.latest?.recorded_at ?? null;
  } catch (e) {
    const error = e instanceof AnthropicError ? e.message : "context_unavailable";
    const log = deps.log ?? ((entry) => console.log(JSON.stringify(entry)));
    log({ event: "care_thanks_fallback", plant_id: plantId, error });
    care ??= await store.getCareOverview(plantId).catch(() => null);
    text = {
      content: fallbackText("care_thanks", {
        kinds,
        streakDays: care?.streak_days,
        nextWaterHint: care?.next_water_hint,
      }),
      model: null,
      tokens_in: null,
      tokens_out: null,
      error,
    };
  }
  const row = await store.insertPlantMessage({
    plant_id: plantId,
    role: "plant",
    kind: "text",
    trigger: "care_thanks",
    payload: { care_event_ids: result.events.map((e) => e.id) },
    based_on_reading_at: reading,
    ...text,
  });
  if (row) return row;
  const concurrent = await deps.findThanks(plantId, result.events.map((e) => e.id));
  if (!concurrent) throw new Error("Could not store care_thanks");
  return concurrent;
}
