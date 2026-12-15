import type { AnthropicConfig } from "../_shared/anthropic.ts";
import { authenticate, type VerifyUser } from "../_shared/auth.ts";
import { buildContextBlock, contextLinesBlock, type PlantContext } from "../_shared/context.ts";
import { fallbackReply } from "../_shared/fallbacks.ts";
import { writeText } from "../_shared/generate.ts";
import {
  errorResponse,
  isUuid,
  json,
  methodGate,
  readJsonObject,
  withErrorBoundary as boundary,
} from "../_shared/http.ts";
import { suggestionsFor } from "../_shared/suggestions.ts";
import type { ChatRow, PlantPayloadExtras } from "../_shared/types.ts";
import { buildPrompt } from "../_shared/voice.ts";
import { promptHistory } from "./history.ts";

export const MAX_MESSAGE_CHARS = 1000;

export class AdmitError extends Error {
  constructor(readonly kind: "not_found" | "rate_limited" | "invalid", readonly retryAfter?: number) {
    super(kind);
    this.name = "AdmitError";
  }
}

export interface NewReply {
  plant_id: string;
  role: "plant";
  kind: "text";
  trigger: "reply";
  payload: PlantPayloadExtras;
  content: string;
  reply_to: number;
  based_on_reading_at: string | null;
  model: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  error: string | null;
}

export interface Store {
  canSeePlant(jwt: string, plantId: string): Promise<boolean>;
  admit(ownerId: string, plantId: string, content: string): Promise<ChatRow>;
  loadContext(plantId: string, now: Date): Promise<Omit<PlantContext, "now">>;
  loadHistory(plantId: string, beforeId: number): Promise<ChatRow[]>;
  insertReply(row: NewReply): Promise<ChatRow>;
}

export interface Deps {
  store: Store;
  verifyUser: VerifyUser;
  anthropic: AnthropicConfig;
  now?: () => Date;
  log?: (event: Record<string, unknown>) => void;
}

export function createHandler(deps: Deps): (req: Request) => Promise<Response> {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((e) => console.log(JSON.stringify(e)));

  return async (req) => {
    const startedAt = (deps.anthropic.now ?? Date.now)();
    const gate = methodGate(req);
    if (gate) return gate;

    const caller = await authenticate(req, deps.verifyUser);
    if (!caller) return errorResponse(401, "unauthorized");

    const body = await readJsonObject(req);
    if (!body) return errorResponse(400, "invalid_json");
    const plantId = body.plant_id;
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (!isUuid(plantId)) return errorResponse(400, "invalid_plant_id");
    if (message.length < 1 || message.length > MAX_MESSAGE_CHARS) {
      return errorResponse(400, "invalid_message", { max_chars: MAX_MESSAGE_CHARS });
    }

    if (!(await deps.store.canSeePlant(caller.jwt, plantId))) return errorResponse(404, "plant_not_found");

    let admitted: ChatRow;
    try {
      admitted = await deps.store.admit(caller.userId, plantId, message);
    } catch (e) {
      if (e instanceof AdmitError) {
        if (e.kind === "not_found") return errorResponse(404, "plant_not_found");
        if (e.kind === "rate_limited") {
          const retryAfter = e.retryAfter ?? 60;
          return errorResponse(429, "rate_limited", { retry_after: retryAfter }, { "Retry-After": String(retryAfter) });
        }
        return errorResponse(400, "invalid_message", { max_chars: MAX_MESSAGE_CHARS });
      }
      throw e;
    }

    const at = now();
    const [ctx, rows] = await Promise.all([
      deps.store.loadContext(plantId, at),
      deps.store.loadHistory(plantId, admitted.id),
    ]);
    const history = promptHistory(rows, admitted, ctx.timezone);
    const contextBlock = [buildContextBlock({ ...ctx, now: at }), contextLinesBlock(history.lines)]
      .filter(Boolean).join("\n");
    const mood = ctx.mood?.mood ?? null;
    const prompt = buildPrompt(
      { nickname: ctx.nickname, commonName: ctx.commonName, scientificName: ctx.scientificName, mood },
      contextBlock,
      history.turns,
    );
    const suggestions = suggestionsFor({ mood, userText: message, recent: rows, now: at });

    const text = await writeText(deps.anthropic, prompt, fallbackReply(ctx.status), {
      startedAt,
      log,
      logFields: { plant_id: plantId, message_id: admitted.id },
    });
    const stored = await deps.store.insertReply({
      plant_id: plantId,
      role: "plant",
      kind: "text",
      trigger: "reply",
      payload: { ...(mood ? { mood } : {}), suggestions },
      reply_to: admitted.id,
      based_on_reading_at: ctx.latest?.recorded_at ?? null,
      ...text,
    });
    return json(200, { reply: stored });
  };
}

export function withErrorBoundary(handler: (req: Request) => Promise<Response>) {
  return boundary(handler, "chat");
}
