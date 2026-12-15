import { isCareKind, sortCareKinds } from "../_shared/care.ts";
import { isUuid } from "../_shared/http.ts";
import type { CareLogArgs, ReminderArgs } from "../_shared/store.ts";
import { CARE_KINDS } from "../_shared/types.ts";

const MAX_CLOCK_SKEW_MS = 60_000;
const HOUR = 3_600_000;
const ISO_OFFSET = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

function validTime(value: unknown, min: number, max: number): value is string {
  if (typeof value !== "string" || !ISO_OFFSET.test(value)) return false;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms < min || ms > max) return false;
  const date = value.slice(0, 10);
  return new Date(date).toISOString().startsWith(date);
}

function messageId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validText(value: string, min: number, max: number): boolean {
  if (value.length > max * 2 || value.includes("\0") || /[\uD800-\uDFFF]/u.test(value)) return false;
  const length = [...value].length;
  return length >= min && length <= max;
}

type Action = { log: CareLogArgs } | { reminder: ReminderArgs } | { error: string };

export function parseAction(body: Record<string, unknown>, ownerId: string, now: Date): Action {
  const { plant_id: plantId, source_message_id: sourceMessageId, kinds, remind_at, kind } = body;
  if (!isUuid(plantId)) return { error: "invalid_plant_id" };
  const { idempotency_key: idempotencyKey } = body;
  if (idempotencyKey != null && (typeof idempotencyKey !== "string" || !validText(idempotencyKey, 8, 64))) {
    return { error: "invalid_idempotency_key" };
  }

  const time = now.getTime();
  if ("remind_at" in body) {
    if ("kinds" in body) return { error: "invalid_request" };
    if (!validTime(remind_at, idempotencyKey == null ? time + 1 : 0, time + 48 * HOUR)) {
      return { error: "invalid_remind_at" };
    }
    if (!messageId(sourceMessageId)) return { error: "invalid_source_message" };
    if (kind !== undefined && !isCareKind(kind)) return { error: "invalid_kind" };
    return { reminder: { ownerId, plantId, sourceMessageId, dueAt: remind_at, kind, idempotencyKey } };
  }

  if (
    !Array.isArray(kinds) || !kinds.length || kinds.length > CARE_KINDS.length ||
    !kinds.every(isCareKind) || new Set(kinds).size !== kinds.length
  ) {
    return { error: "invalid_kinds" };
  }
  const { occurred_at: occurredAt, note, source } = body;
  const earliest = idempotencyKey == null ? time - 7 * 24 * HOUR : 0;
  if (occurredAt != null && !validTime(occurredAt, earliest, time + MAX_CLOCK_SKEW_MS)) {
    return { error: "invalid_occurred_at" };
  }
  if (note != null && (typeof note !== "string" || !validText(note.trim(), 0, 200))) {
    return { error: "invalid_note" };
  }
  if (source != null && source !== "chat" && source !== "quick_action" && source !== "notification") {
    return { error: "invalid_source" };
  }
  if (sourceMessageId != null && !messageId(sourceMessageId)) return { error: "invalid_source_message" };
  return {
    log: {
      ownerId,
      plantId,
      kinds: sortCareKinds(kinds),
      occurredAt: occurredAt && Date.parse(occurredAt) > time ? now.toISOString() : occurredAt,
      note: note?.trim() || null,
      source: source ?? (sourceMessageId == null ? "quick_action" : "chat"),
      sourceMessageId,
      idempotencyKey,
    },
  };
}
