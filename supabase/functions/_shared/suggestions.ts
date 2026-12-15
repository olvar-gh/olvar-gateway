import type { ChatRow, MoodKey, Suggestion } from "./types.ts";

export const MAX_SUGGESTIONS = 2;
export const MAX_SUGGESTION_LABEL = 28;

export const CHIPS = {
  whenWater: { label: "When do I need water?", action: "send" },
  careHistory: { label: "Show my care history", action: "open_care" },
  howYouFeel: { label: "Show how you feel", action: "open_mood" },
  logWatering: { label: "Log watering", action: "open_log_care" },
  logCare: { label: "Log care", action: "open_log_care" },
  whereToMove: { label: "Where should I put you?", action: "send" },
  whatsWrong: { label: "What's not quite right?", action: "send" },
  checkSensor: { label: "How do I check the sensor?", action: "send" },
  careTips: { label: "Any care tips for me?", action: "send" },
} as const satisfies Record<string, Suggestion>;

const BY_MOOD: Record<MoodKey, Suggestion[]> = {
  thriving: [CHIPS.whenWater, CHIPS.howYouFeel],
  thirsty: [CHIPS.whenWater, CHIPS.logWatering],
  needs_light: [CHIPS.whereToMove, CHIPS.howYouFeel],
  too_cold: [CHIPS.whereToMove, CHIPS.howYouFeel],
  too_warm: [CHIPS.whereToMove, CHIPS.howYouFeel],
  resting: [CHIPS.careTips, CHIPS.howYouFeel],
  uneasy: [CHIPS.whatsWrong, CHIPS.howYouFeel],
  offline: [CHIPS.checkSensor, CHIPS.howYouFeel],
  no_data: [CHIPS.checkSensor, CHIPS.careTips],
};

const CARE_QUESTION_RE = /water|thirst|dry|soil|care|fertili[sz]|feed|food|mist|repot|물|흙|비료|분무/i;

export function isCareQuestion(text: string | null | undefined): boolean {
  return !!text && CARE_QUESTION_RE.test(text);
}

export const RECENT_CARE_WINDOW_MS = 2 * 3_600_000;

export function careLoggedRecently(rows: readonly ChatRow[], now: Date): boolean {
  const from = now.getTime() - RECENT_CARE_WINDOW_MS;
  return rows.some((r) =>
    (r.role === "event" || r.kind === "care_logged") && Date.parse(r.created_at) >= from &&
    Date.parse(r.created_at) <= now.getTime()
  );
}

export interface SuggestionState {
  mood: MoodKey | null;
  userText?: string | null;
  recent?: readonly ChatRow[];
  now: Date;
}

function normalise(label: string): string {
  return label.toLowerCase().replace(/[\s?!.]+$/g, "").replace(/\s+/g, " ").trim();
}

export function suggestionsFor(s: SuggestionState): Suggestion[] {
  const justLogged = careLoggedRecently(s.recent ?? [], s.now);
  const candidates: Suggestion[] = [];
  if (isCareQuestion(s.userText) || justLogged) candidates.push(CHIPS.careHistory);
  candidates.push(...BY_MOOD[s.mood ?? "thriving"]);

  const sent = s.userText ? normalise(s.userText) : null;
  const out: Suggestion[] = [];
  for (const c of candidates) {
    if (justLogged && c.action === "open_log_care") continue;
    if (sent !== null && normalise(c.label) === sent) continue;
    if (out.some((o) => o.label === c.label || (o.action === c.action && c.action !== "send"))) continue;
    out.push({ label: c.label.slice(0, MAX_SUGGESTION_LABEL), action: c.action });
    if (out.length === MAX_SUGGESTIONS) break;
  }
  return out;
}
