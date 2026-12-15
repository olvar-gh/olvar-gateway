import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  careCardFor,
  careEventLabel,
  careLoggedContent,
  carePromptPayload,
  careThanksPhrase,
  isCareKind,
  joinWords,
  sortCareKinds,
} from "./care.ts";
import { inQuietHours, localHHMM, localMinutes, localShort, timeOfDayMinutes } from "./time.ts";
import { MOODS } from "./types.ts";

const AT = new Date("2026-12-08T09:05:00Z");

Deno.test("time: local HH:MM, short form and minutes in the plant timezone", () => {
  assertEquals(localHHMM(AT, "Asia/Seoul"), "18:05");
  assertEquals(localShort(AT, "Asia/Seoul"), "Tue Dec 8 18:05");
  assertEquals(localShort(new Date("2026-12-07T23:30:00Z"), "America/Los_Angeles"), "Mon Dec 7 15:30");
  assertEquals(localMinutes(AT, "Asia/Seoul"), 18 * 60 + 5);
  assertEquals(localMinutes(AT, "posix/Asia/Seoul"), 18 * 60 + 5);
});

Deno.test("time: timeOfDayMinutes accepts HH:MM and HH:MM:SS only", () => {
  assertEquals(timeOfDayMinutes("22:00:00"), 1320);
  assertEquals(timeOfDayMinutes("07:30"), 450);
  assertThrows(() => timeOfDayMinutes("24:00"));
  assertThrows(() => timeOfDayMinutes("7:30"));
});

Deno.test("time: quiet hours across midnight, within a day, and equal bounds", () => {
  const m = (hhmm: string) => timeOfDayMinutes(hhmm);
  assert(inQuietHours(m("22:00"), "22:00:00", "07:00:00"));
  assert(inQuietHours(m("23:59"), "22:00:00", "07:00:00"));
  assert(inQuietHours(m("00:00"), "22:00:00", "07:00:00"));
  assert(inQuietHours(m("06:59"), "22:00:00", "07:00:00"));
  assert(!inQuietHours(m("07:00"), "22:00:00", "07:00:00"));
  assert(!inQuietHours(m("21:59"), "22:00:00", "07:00:00"));
  assert(inQuietHours(m("13:00"), "13:00:00", "15:00:00"));
  assert(!inQuietHours(m("15:00"), "13:00:00", "15:00:00"));
  assert(!inQuietHours(m("12:59"), "13:00:00", "15:00:00"));
  assert(!inQuietHours(m("22:00"), "22:00:00", "22:00:00"));
});

Deno.test("care: canonical order, labels and phrases", () => {
  assertEquals(sortCareKinds(["moved", "watered", "moved"]), ["watered", "moved"]);
  assertEquals(joinWords(["a"]), "a");
  assertEquals(joinWords(["a", "b"]), "a and b");
  assertEquals(joinWords(["a", "b", "c"]), "a, b and c");
  assertEquals(careEventLabel(["moved", "watered"], AT, "Asia/Seoul"), "Watered and moved, 18:05");
  assertEquals(careEventLabel(["misted"], AT, "UTC"), "Misted, 09:05");
  assertEquals(
    careEventLabel(["repotted", "watered", "fertilised"], AT, "UTC"),
    "Watered, fertilised and repotted, 09:05",
  );
  assertEquals(careLoggedContent(["moved", "watered"]), "Logged: watered, moved");
  assertEquals(careThanksPhrase(["watered", "moved"]), "the water and the new spot");
  assert(isCareKind("misted"));
  assert(!isCareKind("pruned"));
});

Deno.test("care: a card per needs-care mood, none for moods without a care action", () => {
  assertEquals(careCardFor("thirsty", "soil", 27.6), {
    care_kind: "watered",
    title: "Water me today?",
    body: "About one glass is enough. My soil is at 28%.",
  });
  assertEquals(careCardFor("thirsty", "soil", null)?.body, "About one glass is enough.");
  assertEquals(careCardFor("needs_light", "light")?.care_kind, "moved");
  assertEquals(careCardFor("too_cold", "temperature")?.title, "Move me somewhere warmer?");
  assertEquals(careCardFor("too_warm", "temperature")?.title, "Move me somewhere cooler?");
  assertEquals(careCardFor("uneasy", "humidity")?.care_kind, "misted");
  assertEquals(careCardFor("uneasy", "soil"), null);
  for (const mood of ["thriving", "resting", "offline", "no_data"] as const) {
    assertEquals(careCardFor(mood, null), null);
  }
  for (const mood of MOODS) {
    const card = careCardFor(mood, "humidity", 30);
    if (card) assert(!JSON.stringify(card).includes("\u2014"), `${mood} card has no em dash`);
  }
});

Deno.test("care: carePromptPayload has the contract shape, with and without a reminder", () => {
  const card = careCardFor("thirsty", "soil", 28)!;
  const remindAt = new Date("2026-12-08T09:00:00Z");
  const p = carePromptPayload(card, {
    remindAt,
    timeZone: "Asia/Seoul",
    mood: "thirsty",
    suggestions: [{ label: "When do I need water?", action: "send" }],
  });
  assertEquals(p, {
    care_kind: "watered",
    title: "Water me today?",
    body: "About one glass is enough. My soil is at 28%.",
    actions: [
      { id: "log_care", label: "I watered you" },
      { id: "remind", label: "Remind me at 18:00", remind_at: "2026-12-08T09:00:00.000Z" },
    ],
    mood: "thirsty",
    suggestions: [{ label: "When do I need water?", action: "send" }],
  });
  const reminder = carePromptPayload(card, { timeZone: "UTC", reminderId: 7 });
  assertEquals(reminder.actions, [{ id: "log_care", label: "I watered you" }]);
  assertEquals(reminder.reminder_id, 7);
});
