import { careThanksPhrase, joinWords } from "./care.ts";
import type { StatusRow } from "./context.ts";
import type { CareKind, CheckInSlot, MoodKey, Trigger } from "./types.ts";
import { stripEmDashes } from "./voice.ts";

export interface FallbackFacts {
  nickname?: string;
  mood?: MoodKey | null;
  headline?: string | null;
  detail?: string | null;
  slot?: CheckInSlot;
  kinds?: readonly CareKind[];
  streakDays?: number | null;
  nextWaterHint?: string | null;
  careKind?: CareKind;
  heldNeeds?: readonly MoodKey[];
  overnight?: boolean;
  insightTitle?: string;
  insightBody?: string;
}

export function sentence(text: string | null | undefined): string {
  const t = (text ?? "").trim();
  if (!t) return "";
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

function join(...parts: (string | null | undefined)[]): string {
  return parts.map((p) => (p ?? "").trim()).filter(Boolean).join(" ");
}

export const MOOD_SENTENCE: Record<MoodKey, string> = {
  thriving: "I'm feeling great.",
  thirsty: "I'm a little thirsty.",
  needs_light: "I could use more light.",
  too_cold: "I'm a bit too cold.",
  too_warm: "I'm a bit too warm.",
  resting: "I'm resting.",
  uneasy: "Something is not quite right.",
  offline: "I can't feel my sensor right now.",
  no_data: "I'm still waiting for my sensor.",
};

export const MOOD_ASK: Record<MoodKey, string> = {
  thriving: "",
  thirsty: "Could you water me today?",
  needs_light: "Could you move me somewhere brighter?",
  too_cold: "Could you move me somewhere warmer?",
  too_warm: "Could you move me somewhere cooler?",
  resting: "",
  uneasy: "Could you take a look at me?",
  offline: "Could you check my sensor?",
  no_data: "",
};

const HELD_PHRASE: Record<MoodKey, string> = {
  thriving: "fine",
  thirsty: "a little thirsty",
  needs_light: "short of light",
  too_cold: "a bit cold",
  too_warm: "a bit warm",
  resting: "resting",
  uneasy: "a little uneasy",
  offline: "out of touch with my sensor",
  no_data: "waiting for my sensor",
};

const REMINDER_TEXT: Record<CareKind, string> = {
  watered: "Just a reminder: could you water me now? About one glass is enough.",
  misted: "Just a reminder: could you mist my leaves now?",
  fertilised: "Just a reminder: it is time to feed me.",
  repotted: "Just a reminder: I'm ready for my new pot.",
  moved: "Just a reminder: could you move me to a better spot now?",
};

const GREETING: Record<CheckInSlot, string> = {
  morning: "Good morning!",
  midday: "Hello from my spot!",
  evening: "Good evening!",
};

export function moodLine(f: FallbackFacts): string {
  if (!f.mood) return sentence(f.detail);
  return join(MOOD_SENTENCE[f.mood], sentence(f.detail));
}

function lowerFirst(text: string): string {
  return text ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}

export function fallbackText(trigger: Trigger, f: FallbackFacts = {}): string {
  const mood = f.mood ?? null;
  let text: string;
  switch (trigger) {
    case "welcome":
      text = join(
        `Hi, I'm ${f.nickname?.trim() || "your plant"}!`,
        "I'll tell you how I feel and when I need something.",
        "Ask me anything about my care.",
      );
      break;
    case "check_in":
      text = join(GREETING[f.slot ?? "morning"], moodLine(f) || "I'm here.", mood ? MOOD_ASK[mood] : "");
      break;
    case "mood_change":
      text = mood === "thriving"
        ? join("Thank you, I feel great again!", sentence(f.detail))
        : join(moodLine(f) || "My mood has changed.", mood ? MOOD_ASK[mood] : "");
      break;
    case "care_thanks": {
      const kinds = f.kinds?.length ? f.kinds : [];
      const streak = typeof f.streakDays === "number" && f.streakDays >= 2
        ? `That is ${f.streakDays} days in a row.`
        : "";
      const hint = f.nextWaterHint?.trim();
      const next = hint && hint !== "Check my soil" ? `I will need water again ${lowerFirst(hint)}.` : "";
      text = join(
        kinds.length ? `Thank you for ${careThanksPhrase(kinds)}!` : "Thank you for looking after me!",
        streak,
        next,
      );
      break;
    }
    case "reminder":
      text = REMINDER_TEXT[f.careKind ?? "watered"];
      break;
    case "summary": {
      const held = (f.heldNeeds ?? []).filter((m, i, a) => a.indexOf(m) === i).map((m) => HELD_PHRASE[m]);
      const greeting = f.overnight ? "Good morning!" : "";
      const period = f.overnight ? "Overnight" : "During quiet hours";
      const earlier = held.length ? `${period} I was ${joinWords(held)}.` : "";
      const now = mood === "thriving" ? "I'm feeling fine now." : join(moodLine(f), mood && MOOD_ASK[mood]);
      text = join(greeting, earlier, now) || "My quiet hours just ended.";
      break;
    }
    case "insight":
      text = f.insightTitle
        ? join(`I noticed something this week: ${sentence(f.insightTitle)}`, sentence(f.insightBody))
        : "I noticed something about myself this week. Ask me about it!";
      break;
    case "reply":
    default:
      text = join("I can't find my words right now. Please try again in a moment.", moodLine(f));
      break;
  }
  return stripEmDashes(text).slice(0, 2000);
}

export function fallbackReply(status: StatusRow | null): string {
  const summary = status?.summary ? ` ${status.summary}.` : "";
  return `I can't find my words right now. Please try again in a moment.${summary}`.slice(0, 2000);
}
