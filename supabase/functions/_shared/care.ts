import { localHHMM } from "./time.ts";
import {
  CARE_KINDS,
  type CareKind,
  type CarePromptAction,
  type CarePromptPayload,
  type MoodKey,
  type MoodMetric,
  type Suggestion,
} from "./types.ts";

export function isCareKind(value: unknown): value is CareKind {
  return typeof value === "string" && (CARE_KINDS as readonly string[]).includes(value);
}

export function sortCareKinds(kinds: readonly CareKind[]): CareKind[] {
  return CARE_KINDS.filter((k) => kinds.includes(k));
}

export function joinWords(words: readonly string[]): string {
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

export function careEventLabel(kinds: readonly CareKind[], at: Date, timeZone: string): string {
  const words = joinWords(sortCareKinds(kinds));
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}, ${localHHMM(at, timeZone)}`;
}

export function careLoggedContent(kinds: readonly CareKind[]): string {
  return `Logged: ${sortCareKinds(kinds).join(", ")}`;
}

const THANKS_NOUN: Record<CareKind, string> = {
  watered: "the water",
  misted: "the misting",
  fertilised: "the food",
  repotted: "my new pot",
  moved: "the new spot",
};

export function careThanksPhrase(kinds: readonly CareKind[]): string {
  return joinWords(sortCareKinds(kinds).map((k) => THANKS_NOUN[k]));
}

export const CARE_TITLES: Record<CareKind, string> = {
  watered: "Water",
  misted: "Mist my leaves",
  fertilised: "Fertilise",
  repotted: "Repot",
  moved: "Move me",
};

interface CardText {
  care_kind: CareKind;
  title: string;
  body: string;
}

export function careCardFor(mood: MoodKey, metric: MoodMetric | null, soilPct?: number | null): CardText | null {
  switch (mood) {
    case "thirsty": {
      const soil = typeof soilPct === "number" && Number.isFinite(soilPct)
        ? ` My soil is at ${Math.round(soilPct)}%.`
        : "";
      return { care_kind: "watered", title: "Water me today?", body: `About one glass is enough.${soil}` };
    }
    case "needs_light":
      return {
        care_kind: "moved",
        title: "Move me to a brighter spot?",
        body: "Bright, indirect light suits me best.",
      };
    case "too_cold":
      return {
        care_kind: "moved",
        title: "Move me somewhere warmer?",
        body: "Away from cold windows and drafts, please.",
      };
    case "too_warm":
      return {
        care_kind: "moved",
        title: "Move me somewhere cooler?",
        body: "Out of direct sun and away from heaters, please.",
      };
    case "uneasy":
      return metric === "humidity"
        ? { care_kind: "misted", title: "Mist my leaves?", body: "A light mist helps when the air is dry." }
        : null;
    default:
      return null;
  }
}

export function remindAction(remindAt: Date, timeZone: string): CarePromptAction {
  return { id: "remind", label: `Remind me at ${localHHMM(remindAt, timeZone)}`, remind_at: remindAt.toISOString() };
}

const LOG_LABEL: Record<CareKind, string> = {
  watered: "I watered you",
  misted: "I misted you",
  fertilised: "I fed you",
  repotted: "I repotted you",
  moved: "I moved you",
};

export function carePromptPayload(
  card: CardText,
  opts: { remindAt?: Date | null; timeZone: string; mood?: MoodKey; suggestions?: Suggestion[]; reminderId?: number },
): CarePromptPayload {
  const actions: CarePromptAction[] = [{ id: "log_care", label: LOG_LABEL[card.care_kind] }];
  if (opts.remindAt) actions.push(remindAction(opts.remindAt, opts.timeZone));
  return {
    ...card,
    actions,
    ...(opts.mood ? { mood: opts.mood } : {}),
    ...(opts.suggestions ? { suggestions: opts.suggestions } : {}),
    ...(opts.reminderId !== undefined ? { reminder_id: opts.reminderId } : {}),
  };
}
