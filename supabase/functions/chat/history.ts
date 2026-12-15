import type { ChatTurn } from "../_shared/anthropic.ts";
import { contextLines } from "../_shared/context.ts";
import type { ChatRow } from "../_shared/types.ts";

export const HISTORY_PAIRS = 10;
export const MAX_CONTEXT_LINES = 12;

function completedPairs(rows: ChatRow[], admitted: ChatRow, maxPairs: number) {
  const replies = new Map<number, ChatRow>();
  for (const r of rows) {
    if (r.role === "plant" && r.reply_to !== null && (r.trigger ?? "reply") === "reply") replies.set(r.reply_to, r);
  }
  const all = rows
    .filter((r) => r.role === "user" && r.kind !== "care_logged" && r.id < admitted.id && replies.has(r.id))
    .sort((a, b) => a.id - b.id);
  return { pairs: all.slice(-maxPairs), truncated: all.length > maxPairs, replies };
}

export function anchoredHistory(rows: ChatRow[], admitted: ChatRow, maxPairs = HISTORY_PAIRS): ChatTurn[] {
  const { pairs, replies } = completedPairs(rows, admitted, maxPairs);
  const turns: ChatTurn[] = [];
  for (const q of pairs) {
    turns.push({ role: "user", content: q.content });
    turns.push({ role: "assistant", content: replies.get(q.id)!.content });
  }
  turns.push({ role: "user", content: admitted.content });
  return turns;
}

export function promptHistory(
  rows: ChatRow[],
  admitted: ChatRow,
  timeZone: string,
  maxPairs = HISTORY_PAIRS,
): { turns: ChatTurn[]; lines: string[] } {
  const { pairs, truncated } = completedPairs(rows, admitted, maxPairs);
  const windowStart = truncated && pairs.length ? pairs[0].id : 0;
  const lines = contextLines(rows.filter((r) => r.id > windowStart && r.id < admitted.id), timeZone, MAX_CONTEXT_LINES);
  return { turns: anchoredHistory(rows, admitted, maxPairs), lines };
}
