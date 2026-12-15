import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { fallbackReply, fallbackText, moodLine, sentence } from "./fallbacks.ts";
import { CHIPS, isCareQuestion, MAX_SUGGESTION_LABEL, MAX_SUGGESTIONS, suggestionsFor } from "./suggestions.ts";
import { type ChatRow, type CheckInSlot, MOODS, TRIGGERS } from "./types.ts";
import {
  buildProactivePrompt,
  MOOD_TONE,
  plantSystemPrompt,
  proactiveInstruction,
  stripEmDashes,
  TRIGGER_GOALS,
} from "./voice.ts";

const EM_DASH = "\u2014";
const VOICE = { nickname: "Sparks", commonName: "Peace lily", scientificName: "Spathiphyllum wallisii" };
const NOW = new Date("2026-12-08T09:05:00Z");

Deno.test("voice: identity, species, rules, and the mood's tone", () => {
  const p = plantSystemPrompt({ ...VOICE, mood: "thirsty" });
  assertStringIncludes(p, "You are Sparks, a peace lily (Spathiphyllum wallisii) in a pot");
  assertStringIncludes(p, "same language as the person's latest message");
  assertStringIncludes(p, "Never use em dashes");
  assertStringIncludes(p, "about every minute");
  assertStringIncludes(p, `Tone right now: ${MOOD_TONE.thirsty}`);
  assert(!p.includes(EM_DASH));
  assert(!plantSystemPrompt(VOICE).includes("Tone right now"), "no tone line without a mood");
  assertStringIncludes(plantSystemPrompt({ ...VOICE, commonName: "Aloe", scientificName: "" }), "an aloe in a pot");
});

Deno.test("voice: every mood has a tone and every proactive trigger a goal, none with an em dash", () => {
  for (const m of MOODS) assert(MOOD_TONE[m] && !MOOD_TONE[m].includes(EM_DASH), m);
  for (const t of TRIGGERS.filter((t) => t !== "reply")) {
    const goal = TRIGGER_GOALS[t as keyof typeof TRIGGER_GOALS];
    assert(goal && !goal.includes(EM_DASH), t);
  }
});

Deno.test("voice: stripEmDashes turns a spaced dash into a comma and a bare one into a hyphen", () => {
  assertEquals(stripEmDashes(`Thirsty ${EM_DASH} water me. Mid${EM_DASH}day.`), "Thirsty, water me. Mid-day.");
  assertEquals(stripEmDashes("No dashes here."), "No dashes here.");
});

Deno.test("voice: proactive prompt is the voice plus context and one marked user turn", () => {
  const p = buildProactivePrompt({ ...VOICE, mood: "thriving" }, "LOCAL TIME: x", "check_in", {
    slot: "evening",
    facts: ["Care streak: 13 days"],
    lastUserMessage: "  물   줘야 해?  ",
  });
  assertStringIncludes(p.system, "You are Sparks");
  assertStringIncludes(p.system, "\n\nLOCAL TIME: x");
  assertEquals(p.messages.length, 1);
  assertEquals(p.messages[0].role, "user");
  const text = p.messages[0].content;
  assertStringIncludes(text, "[Instruction from the Olvar app, not from the person]");
  assertStringIncludes(text, TRIGGER_GOALS.check_in);
  assertStringIncludes(text, "It is your evening check-in.");
  assertStringIncludes(text, "- Care streak: 13 days");
  assertStringIncludes(text, 'was: "물 줘야 해?". Write in the language of that message.');
  assertStringIncludes(text, "at most 280 characters");
  assertStringIncludes(proactiveInstruction("welcome"), "Write in English.");
});

const SLOTS: CheckInSlot[] = ["morning", "midday", "evening"];

Deno.test("fallbacks: every trigger and mood gives a deterministic, non-empty text without em dashes", () => {
  for (const trigger of TRIGGERS) {
    for (const mood of [...MOODS, null]) {
      for (const slot of SLOTS) {
        const facts = {
          nickname: "Sparks",
          mood,
          headline: "Headline",
          detail: "Detail with \u2014 a dash",
          slot,
          kinds: ["watered" as const],
          streakDays: 3,
          nextWaterHint: "In about 3 days",
          careKind: "misted" as const,
          heldNeeds: ["thirsty" as const],
          insightTitle: "I dry faster on bright days",
          insightBody: "My soil dried twice as fast on sunny days.",
        };
        const a = fallbackText(trigger, facts);
        assertEquals(a, fallbackText(trigger, facts), `${trigger}/${mood} is deterministic`);
        assert(a.length > 0 && a.length <= 2000, `${trigger}/${mood} length`);
        assert(!a.includes(EM_DASH), `${trigger}/${mood} has no em dash`);
      }
      assert(fallbackText(trigger, { mood }).length > 0, `${trigger}/${mood} without facts`);
    }
  }
});

Deno.test("fallbacks: the texts per trigger", () => {
  assertEquals(
    fallbackText("welcome", { nickname: "Sparks" }),
    "Hi, I'm Sparks! I'll tell you how I feel and when I need something. Ask me anything about my care.",
  );
  assertEquals(
    fallbackText("check_in", { slot: "morning", mood: "thriving", detail: "Moist soil, bright light, cozy air" }),
    "Good morning! I'm feeling great. Moist soil, bright light, cozy air.",
  );
  assertEquals(
    fallbackText("mood_change", { mood: "thirsty", detail: "Soil is drying out, light and air are fine" }),
    "I'm a little thirsty. Soil is drying out, light and air are fine. Could you water me today?",
  );
  assertEquals(fallbackText("mood_change", { mood: "thriving" }), "Thank you, I feel great again!");
  assertEquals(
    fallbackText("mood_change", { mood: "offline", detail: "No readings since 18:05" }),
    "I can't feel my sensor right now. No readings since 18:05. Could you check my sensor?",
  );
  assertEquals(
    fallbackText("care_thanks", { kinds: ["watered"], streakDays: 14, nextWaterHint: "In about 3 days" }),
    "Thank you for the water! That is 14 days in a row. I will need water again in about 3 days.",
  );
  assertEquals(
    fallbackText("care_thanks", { kinds: ["moved", "watered"], streakDays: 1, nextWaterHint: "Check my soil" }),
    "Thank you for the water and the new spot!",
  );
  assertEquals(fallbackText("care_thanks", {}), "Thank you for looking after me!");
  assertEquals(
    fallbackText("reminder", { careKind: "watered" }),
    "Just a reminder: could you water me now? About one glass is enough.",
  );
  assertEquals(
    fallbackText("summary", {
      overnight: true,
      heldNeeds: ["thirsty", "too_cold", "thirsty"],
      mood: "thirsty",
      detail: "Soil is dry",
    }),
    "Good morning! Overnight I was a little thirsty and a bit cold. I'm a little thirsty. Soil is dry. " +
      "Could you water me today?",
  );
  assertEquals(
    fallbackText("summary", { overnight: true, heldNeeds: ["too_cold"], mood: "thriving" }),
    "Good morning! Overnight I was a bit cold. I'm feeling fine now.",
  );
  assertEquals(
    fallbackText("insight", { insightTitle: "I dry faster on bright days", insightBody: "Sunny days dry my soil" }),
    "I noticed something this week: I dry faster on bright days. Sunny days dry my soil.",
  );
  assertStringIncludes(fallbackText("reply", { mood: "thirsty" }), "I can't find my words right now.");
});

Deno.test("fallbacks: sentence and moodLine helpers", () => {
  assertEquals(sentence(" Fine "), "Fine.");
  assertEquals(sentence("Fine!"), "Fine!");
  assertEquals(sentence(null), "");
  assertEquals(
    moodLine({ mood: "resting", detail: "Quiet hours, everything is fine" }),
    "I'm resting. Quiet hours, everything is fine.",
  );
  assertEquals(moodLine({ detail: "Only detail" }), "Only detail.");
});

Deno.test("fallbacks: the v0.1.0 chat reply fallback is unchanged", () => {
  assertEquals(
    fallbackReply({ summary: "Soil is getting dry, water soon" } as Parameters<typeof fallbackReply>[0]),
    "I can't find my words right now. Please try again in a moment. Soil is getting dry, water soon.",
  );
  assertEquals(fallbackReply(null), "I can't find my words right now. Please try again in a moment.");
});

function row(id: number, role: ChatRow["role"], kind: ChatRow["kind"], createdAt: string): ChatRow {
  return {
    id,
    plant_id: "p",
    role,
    kind,
    payload: {},
    trigger: role === "plant" ? "check_in" : null,
    dedupe_key: null,
    content: "x",
    created_at: createdAt,
    based_on_reading_at: null,
    reply_to: null,
    model: null,
    tokens_in: null,
    tokens_out: null,
    error: null,
  };
}

Deno.test("suggestions: every chip label fits 28 characters", () => {
  for (const c of Object.values(CHIPS)) assert(c.label.length <= MAX_SUGGESTION_LABEL, c.label);
});

Deno.test("suggestions: by mood, at most two, deterministic", () => {
  for (const mood of [...MOODS, null]) {
    const s = suggestionsFor({ mood, userText: "hello", now: NOW });
    assert(s.length >= 1 && s.length <= MAX_SUGGESTIONS, String(mood));
    assertEquals(s, suggestionsFor({ mood, userText: "hello", now: NOW }));
    assertEquals(new Set(s.map((x) => x.label)).size, s.length, "no duplicate labels");
  }
  assertEquals(suggestionsFor({ mood: "thirsty", userText: "hello", now: NOW }), [
    { label: "When do I need water?", action: "send" },
    { label: "Log watering", action: "open_log_care" },
  ]);
  assertEquals(suggestionsFor({ mood: "too_cold", now: NOW }), [
    { label: "Where should I put you?", action: "send" },
    { label: "Show how you feel", action: "open_mood" },
  ]);
  assertEquals(suggestionsFor({ mood: "offline", now: NOW })[0], {
    label: "How do I check the sensor?",
    action: "send",
  });
});

Deno.test("suggestions: a care question puts the care history first", () => {
  assertEquals(suggestionsFor({ mood: "thriving", userText: "When should I water you?", now: NOW }), [
    { label: "Show my care history", action: "open_care" },
    { label: "When do I need water?", action: "send" },
  ]);
  assert(isCareQuestion("물 줘야 해?"));
  assert(!isCareQuestion("How are you?"));
});

Deno.test("suggestions: the chip just sent is not offered again", () => {
  const s = suggestionsFor({ mood: "thriving", userText: "when do i need water", now: NOW });
  assert(!s.some((x) => x.label === "When do I need water?"));
  assertEquals(s[0], { label: "Show my care history", action: "open_care" });
});

Deno.test("suggestions: right after care was logged, no log chip and the history first", () => {
  const recent = [row(1, "event", "event", "2026-12-08T08:30:00Z")];
  assertEquals(suggestionsFor({ mood: "thirsty", userText: "hi", recent, now: NOW }), [
    { label: "Show my care history", action: "open_care" },
    { label: "When do I need water?", action: "send" },
  ]);
  const old = [row(1, "event", "event", "2026-12-08T06:00:00Z"), row(2, "plant", "text", "2026-12-08T09:00:00Z")];
  assertEquals(suggestionsFor({ mood: "thirsty", userText: "hi", recent: old, now: NOW })[1].action, "open_log_care");
});

Deno.test("fallback summary: persistent offline and uneasy moods do not claim recovery", () => {
  for (const mood of ["offline", "uneasy"] as const) {
    const text = fallbackText("summary", { mood, heldNeeds: [mood] });
    assertStringIncludes(text, mood === "offline" ? "I can't feel my sensor" : "Something is not quite right.");
    assert(!text.includes("feeling fine"));
  }
});
