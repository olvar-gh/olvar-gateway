import { careCardFor, carePromptPayload, joinWords } from "../_shared/care.ts";
import { type FallbackFacts, fallbackText } from "../_shared/fallbacks.ts";
import { suggestionsFor } from "../_shared/suggestions.ts";
import { timeOfDayMinutes } from "../_shared/time.ts";
import type {
  CareKind,
  CarePromptPayload,
  DuePlant,
  MoodKey,
  MoodMetric,
  PlantPayloadExtras,
} from "../_shared/types.ts";
import type { ProactiveOptions } from "../_shared/voice.ts";
import type { Plan } from "./decide.ts";
import type { Finding } from "./insight.ts";
import { tickTimeZone } from "./local.ts";

export const REMINDER_CARD: Record<CareKind, { title: string; body: string }> = {
  watered: { title: "Water me now?", body: "About one glass is enough." },
  misted: { title: "Mist my leaves now?", body: "A light mist all over is plenty." },
  fertilised: { title: "Feed me now?", body: "A little diluted plant food in my water is enough." },
  repotted: { title: "Repot me now?", body: "A pot one size bigger gives my roots room." },
  moved: { title: "Move me now?", body: "Bright, indirect light and no drafts suit me best." },
};

const NEED_WORDS: Record<MoodKey, string> = {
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

const CARE_WORDS: Record<CareKind, string> = {
  watered: "watering",
  misted: "misting",
  fertilised: "feeding",
  repotted: "repotting",
  moved: "moving to a better spot",
};

export interface ComposeInput {
  plant: DuePlant;
  now: Date;
  soilPct?: number | null;
  insight?: { id: number } & Finding;
}

export interface Composed {
  kind: "text" | "care_prompt";
  payload: PlantPayloadExtras | CarePromptPayload;
  fallback: string;
  options: ProactiveOptions;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

export function compose(plan: Plan, input: ComposeInput): Composed {
  const { plant, now } = input;
  const mood = plant.mood;
  const headline = str(plant.headline);
  const detail = str(plant.detail);
  const base: FallbackFacts = { nickname: plant.nickname, mood, headline, detail };
  const moodFact = headline ? [`How you feel now: ${headline}${detail ? ` (${detail})` : ""}`] : [];
  const suggestions = suggestionsFor({ mood, now });
  const extras: PlantPayloadExtras = { mood, suggestions };
  const tz = tickTimeZone(plant, now);
  const metric = (plant.mood_metric ?? null) as MoodMetric | null;

  switch (plan.trigger) {
    case "welcome":
      return { kind: "text", payload: extras, fallback: fallbackText("welcome", base), options: { facts: moodFact } };

    case "check_in":
      return {
        kind: "text",
        payload: extras,
        fallback: fallbackText("check_in", { ...base, slot: plan.slot }),
        options: { facts: moodFact, slot: plan.slot },
      };

    case "mood_change": {
      if (plan.recovery) {
        const facts = [
          ...moodFact,
          `You were ${NEED_WORDS[plan.from ?? "thirsty"]} and the person cared for you. You feel good again.`,
          "Keep it to one or two short sentences.",
        ];
        return {
          kind: "text",
          payload: { mood: "thriving", suggestions },
          fallback: fallbackText("mood_change", { ...base, mood: "thriving" }),
          options: { facts },
        };
      }
      const card = plan.card ? careCardFor(mood, metric, input.soilPct) : null;
      if (card) {
        return {
          kind: "care_prompt",
          payload: carePromptPayload(card, {
            remindAt: plan.remindAt ? new Date(plan.remindAt) : null,
            timeZone: tz,
            mood,
            suggestions,
          }),
          fallback: fallbackText("mood_change", base),
          options: {
            facts: [
              ...moodFact,
              `A card under your message asks "${card.title}" with buttons; do not repeat the buttons.`,
            ],
          },
        };
      }
      return {
        kind: "text",
        payload: extras,
        fallback: fallbackText("mood_change", base),
        options: { facts: moodFact },
      };
    }

    case "reminder": {
      const kind = plan.reminder.kind;
      const card = REMINDER_CARD[kind];
      return {
        kind: "care_prompt",
        payload: carePromptPayload({ care_kind: kind, ...card }, {
          timeZone: tz,
          mood,
          suggestions,
          reminderId: plan.reminder.id,
        }),
        fallback: fallbackText("reminder", { ...base, careKind: kind }),
        options: {
          facts: [
            `The person asked you to remind them about ${CARE_WORDS[kind]} now.`,
            ...moodFact,
            `A card under your message asks "${card.title}" with a button; do not repeat the button.`,
          ],
        },
      };
    }

    case "summary": {
      const facts = [
        `During your quiet hours you were ${joinWords(plan.heldNeeds.map((m) => NEED_WORDS[m]))}.`,
        ...moodFact,
      ];
      const minutes = timeOfDayMinutes(plant.local_now.slice(11, 16));
      const overnight = timeOfDayMinutes(plant.quiet_start) > timeOfDayMinutes(plant.quiet_end) &&
        minutes >= 5 * 60 && minutes < 12 * 60;
      const fallback = fallbackText("summary", { ...base, heldNeeds: plan.heldNeeds, overnight });
      const card = plan.card ? careCardFor(mood, metric, input.soilPct) : null;
      if (card) {
        const payload = carePromptPayload(card, {
          remindAt: plan.remindAt ? new Date(plan.remindAt) : null,
          timeZone: tz,
          mood,
          suggestions,
        });
        return {
          kind: "care_prompt",
          payload: { ...payload, held_needs: plan.heldNeeds },
          fallback,
          options: { facts: [...facts, `A card under your message asks "${card.title}"; do not repeat its buttons.`] },
        };
      }
      return { kind: "text", payload: { ...extras, held_needs: plan.heldNeeds }, fallback, options: { facts } };
    }

    case "insight": {
      const ins = input.insight;
      if (!ins) throw new Error("compose: insight plan without an insight");
      return {
        kind: "text",
        payload: { ...extras, insight_id: ins.id },
        fallback: fallbackText("insight", { ...base, insightTitle: ins.title, insightBody: ins.body }),
        options: { facts: [`This week's finding: ${ins.title}.`, ins.body] },
      };
    }
  }
}
