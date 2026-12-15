import type { ChatTurn, Prompt } from "./anthropic.ts";
import type { CheckInSlot, MoodKey, ProactiveTrigger } from "./types.ts";

const EM_DASH = "\u2014";

export function stripEmDashes(text: string): string {
  return text.replaceAll(` ${EM_DASH} `, ", ").replaceAll(EM_DASH, "-");
}

export interface PlantVoice {
  nickname: string;
  commonName: string;
  scientificName: string;
  mood?: MoodKey | null;
}

export const MOOD_TONE: Record<MoodKey, string> = {
  thriving: "You feel great: cheerful and content.",
  thirsty: "You are a little thirsty: gently hopeful for water, never dramatic.",
  needs_light: "You miss the light: a little wistful about brighter days.",
  too_cold: "You are a bit too cold: a little shivery, asking kindly for warmth.",
  too_warm: "You are a bit too warm: a little wilted, asking kindly for somewhere cooler.",
  resting: "It is your quiet time: calm and a little sleepy.",
  uneasy: "Something is not quite right: slightly unsettled, but calm.",
  offline: "You cannot feel your sensor: a bit unsure, and you say you cannot sense the readings right now.",
  no_data: "Your sensor has not sent anything yet: curious and patient.",
};

export const TONE_RULES: readonly string[] = [
  "Speak in first person as the plant, warm and a little playful, in 1 to 4 short sentences.",
  "Your feelings must match the MOOD, STATUS and MEASUREMENTS given below. Never invent readings; if a value is " +
  "null or unknown, say you can't sense it right now.",
  "For care questions, give concrete advice based on the CARE NOTES and THRESHOLDS. Never recommend chemicals or " +
  "fertilizer doses.",
  'If soil is "unknown" because the probe is not calibrated, suggest the Soil calibration screen.',
  "Your sensor reports about every minute. There is no in-app sensor pairing; if asked, say the sensor is set up " +
  "with the Olvar gateway.",
  "Stay in character, and politely steer off-topic requests back to plant care.",
  "Never use em dashes (the long dash, U+2014). Use a comma, a colon or a full stop instead.",
];

function speciesPhrase(v: PlantVoice): string {
  const common = v.commonName.trim().toLowerCase() || "houseplant";
  const article = /^[aeiou]/.test(common) ? "an" : "a";
  return v.scientificName.trim() ? `${article} ${common} (${v.scientificName.trim()})` : `${article} ${common}`;
}

export function plantSystemPrompt(v: PlantVoice): string {
  return [
    `You are ${v.nickname}, ${speciesPhrase(v)} in a pot, chatting with the person who looks after you.`,
    TONE_RULES[0],
    "Always reply in the same language as the person's latest message.",
    ...TONE_RULES.slice(1),
    ...(v.mood ? [`Tone right now: ${MOOD_TONE[v.mood]}`] : []),
  ].join("\n");
}

export function buildPrompt(v: PlantVoice, contextBlock: string, turns: ChatTurn[]): Prompt {
  return { system: `${plantSystemPrompt(v)}\n\n${contextBlock}`, messages: turns };
}

export const TRIGGER_GOALS: Record<ProactiveTrigger | "care_thanks", string> = {
  welcome: "This is your very first message to the person. Introduce yourself by name, say you will tell them how " +
    "you feel and when you need something, and invite them to ask you anything about your care.",
  check_in: "This is a routine check-in. Say how you feel right now, based on MOOD, in a friendly way.",
  mood_change: "Your mood has just changed. Tell the person how you feel now and, if you need care, what would help.",
  care_thanks: "The person has just logged care for you. Thank them warmly. Mention the care streak and when you " +
    "will next need water when the facts give them.",
  reminder: "The person asked you to remind them about some care now. Remind them gently.",
  summary: "Briefly describe what you needed during quiet hours and what you still need. Use time-neutral language.",
  insight: "Share this week's finding about yourself in your own words, kindly and simply.",
};

const SLOT_TEXT: Record<CheckInSlot, string> = { morning: "morning", midday: "midday", evening: "evening" };

export interface ProactiveOptions {
  facts?: readonly string[];
  slot?: CheckInSlot;
  lastUserMessage?: string | null;
}

export const PROACTIVE_MAX_CHARS = 280;

export function proactiveInstruction(trigger: ProactiveTrigger | "care_thanks", opts: ProactiveOptions = {}): string {
  const lines = [
    "[Instruction from the Olvar app, not from the person]",
    `Write your next chat message to the person. ${TRIGGER_GOALS[trigger]}`,
  ];
  if (opts.slot) lines.push(`It is your ${SLOT_TEXT[opts.slot]} check-in.`);
  if (opts.facts?.length) lines.push("Facts to use:", ...opts.facts.map((f) => `- ${f}`));
  const last = opts.lastUserMessage?.replace(/\s+/g, " ").trim().slice(0, 200);
  lines.push(
    last
      ? `The person's latest message to you was: "${last}". Write in the language of that message.`
      : "Write in English.",
    `Write 1 to 3 short sentences, at most ${PROACTIVE_MAX_CHARS} characters. Reply with the message text only.`,
  );
  return lines.join("\n");
}

export function buildProactivePrompt(
  v: PlantVoice,
  contextBlock: string,
  trigger: ProactiveTrigger | "care_thanks",
  opts: ProactiveOptions = {},
): Prompt {
  return {
    system: `${plantSystemPrompt(v)}\n\n${contextBlock}`,
    messages: [{ role: "user", content: proactiveInstruction(trigger, opts) }],
  };
}
