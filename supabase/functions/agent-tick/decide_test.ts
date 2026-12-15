import { assert, assertEquals } from "@std/assert";
import { decide, type Decision, moodChangeKey, type Plan, remindAtFor } from "./decide.ts";
import { duePlant, duePlantAt, PLANT_ID, reminder, seoul } from "./testing.ts";
import type { DuePlant, Reminder } from "../_shared/types.ts";

function run(now: Date, o: Partial<DuePlant> = {}, reminders: Reminder[] = []): Decision {
  return decide({ now, plant: duePlantAt(duePlant(o), now), reminders });
}
const triggers = (d: Decision) => d.messages.map((m) => m.trigger);
const keys = (d: Decision) => d.messages.map((m) => m.dedupeKey);
const only = <T extends Plan["trigger"]>(d: Decision, t: T) =>
  d.messages.find((m) => m.trigger === t) as Extract<Plan, { trigger: T }>;

Deno.test("welcome: once when the plant has no messages, outside quiet hours", () => {
  const d = run(seoul("2026-12-08T18:05"), { has_messages: false });
  assertEquals(triggers(d), ["welcome"]);
  assertEquals(keys(d), ["welcome"]);
  assertEquals(run(seoul("2026-12-08T18:05")).messages, []);
});

Deno.test("welcome: waits for the end of quiet hours", () => {
  const d = run(seoul("2026-12-08T23:30"), { has_messages: false });
  assertEquals(d.messages, []);
  assertEquals(d.skipped, [{ trigger: "welcome", reason: "quiet_hours" }]);
  assert(d.local.quiet);
});

Deno.test("mood_change: entering thirsty writes a care card with the next 12:00 or 18:00 at least 1 h ahead", () => {
  const now = seoul("2026-12-08T09:05");
  const d = run(now, { mood: "thirsty", mood_since: seoul("2026-12-08T08:40").toISOString(), mood_metric: "soil" });
  const m = only(d, "mood_change");
  assertEquals(m.mood, "thirsty");
  assertEquals(m.card, true);
  assertEquals(m.recovery, false);
  assertEquals(m.remindAt, seoul("2026-12-08T12:00").toISOString());
  assertEquals(m.dedupeKey, "mood_change:thirsty:2026-12-08:am");
  assertEquals(d.state.last_mood, "thirsty");
  assertEquals(d.state.last_mood_since, seoul("2026-12-08T08:40").toISOString());
});

Deno.test("mood_change: the dedupe key is the half day in which the mood began", () => {
  assertEquals(
    moodChangeKey("too_cold", seoul("2026-12-08T11:59"), "Asia/Seoul"),
    "mood_change:too_cold:2026-12-08:am",
  );
  assertEquals(
    moodChangeKey("too_cold", seoul("2026-12-08T12:00"), "Asia/Seoul"),
    "mood_change:too_cold:2026-12-08:pm",
  );
  assertEquals(
    moodChangeKey("too_cold", seoul("2026-12-08T12:00"), "America/Los_Angeles"),
    "mood_change:too_cold:2026-12-07:pm",
  );
});

Deno.test("mood_change: every alert mood is announced, only thirsty with a card", () => {
  for (const mood of ["too_cold", "too_warm", "needs_light", "uneasy"] as const) {
    const d = run(seoul("2026-12-08T14:00"), { mood, mood_since: seoul("2026-12-08T13:50").toISOString() });
    const m = only(d, "mood_change");
    assertEquals([m.mood, m.card, m.remindAt], [mood, false, null], mood);
    assertEquals(m.dedupeKey, `mood_change:${mood}:2026-12-08:pm`);
  }
});

Deno.test("mood_change: offline is announced only once it has lasted 30 minutes", () => {
  const since = seoul("2026-12-08T14:00").toISOString();
  const young = run(seoul("2026-12-08T14:20"), { mood: "offline", mood_since: since });
  assertEquals(young.messages, []);
  assertEquals(young.state.last_mood, "thriving", "a young offline period is not remembered yet");
  const settled = run(seoul("2026-12-08T14:30"), { mood: "offline", mood_since: since });
  assertEquals(only(settled, "mood_change").mood, "offline");
  assertEquals(settled.state.last_mood, "offline");
});

Deno.test("mood_change: no message when the mood is unchanged or changes to a calm mood without care", () => {
  assertEquals(run(seoul("2026-12-08T14:00"), { mood: "thirsty", last_mood: "thirsty" }).messages, []);
  const calm = run(seoul("2026-12-08T14:00"), { mood: "thriving", last_mood: "uneasy" });
  assertEquals(calm.messages, []);
  assertEquals(calm.state.last_mood, "thriving");
  const noCare = run(seoul("2026-12-08T14:00"), {
    mood: "thriving",
    last_mood: "thirsty",
    last_mood_since: seoul("2026-12-08T09:00").toISOString(),
    last_care_at: seoul("2026-12-07T09:00").toISOString(),
  });
  assertEquals(noCare.messages, []);
});

Deno.test("mood_change: back to thriving after care writes the recovery note", () => {
  const d = run(seoul("2026-12-08T14:00"), {
    mood: "thriving",
    mood_since: seoul("2026-12-08T13:40").toISOString(),
    last_mood: "thirsty",
    last_mood_since: seoul("2026-12-08T09:00").toISOString(),
    last_care_at: seoul("2026-12-08T13:30").toISOString(),
  });
  const m = only(d, "mood_change");
  assertEquals([m.mood, m.recovery, m.from, m.card], ["thriving", true, "thirsty", false]);
  assertEquals(m.dedupeKey, "mood_change:thriving:2026-12-08:pm");
});

Deno.test("remindAtFor: skips times too close, inside quiet hours, and beyond 48 hours", () => {
  assertEquals(
    remindAtFor(seoul("2026-12-08T17:30"), "Asia/Seoul", "22:00:00", "07:00:00"),
    seoul("2026-12-09T12:00").toISOString(),
  );
  assertEquals(
    remindAtFor(seoul("2026-12-08T16:59"), "Asia/Seoul", "22:00:00", "07:00:00"),
    seoul("2026-12-08T18:00").toISOString(),
  );
  assertEquals(
    remindAtFor(seoul("2026-12-08T13:00"), "Asia/Seoul", "17:00:00", "23:00:00"),
    seoul("2026-12-09T12:00").toISOString(),
  );
  assertEquals(remindAtFor(seoul("2026-12-08T13:00"), "Asia/Seoul", "11:00:00", "19:00:00"), null);
  assertEquals(
    remindAtFor(new Date("2026-12-08T14:00:00Z"), "America/Los_Angeles", "22:00:00", "07:00:00"),
    "2026-12-08T20:00:00.000Z",
  );
});

Deno.test("mood_change: a thirsty card has no remind action when no reminder time fits", () => {
  const d = run(seoul("2026-12-08T13:00"), { mood: "thirsty", quiet_start: "11:00:00", quiet_end: "19:00:00" });
  assertEquals(d.messages, [], "13:00 is inside these quiet hours");
  const later = run(seoul("2026-12-08T19:30"), { mood: "thirsty", quiet_start: "11:00:00", quiet_end: "19:00:00" });
  assertEquals(only(later, "mood_change").remindAt, null);
});

Deno.test("quiet hours across midnight: nothing is written, a new need is held for the summary", () => {
  const d = run(seoul("2026-12-09T02:00"), { mood: "thirsty", mood_since: seoul("2026-12-09T01:40").toISOString() });
  assertEquals(d.messages, []);
  assertEquals(d.state.held_needs, ["thirsty"]);
  assertEquals(d.state.last_mood, "thirsty");
  assertEquals(d.skipped, [{ trigger: "mood_change", reason: "held_for_summary", detail: "thirsty" }]);
  const again = run(seoul("2026-12-09T02:05"), { mood: "thirsty", last_mood: "thirsty", held_needs: ["thirsty"] });
  assertEquals(again.state.held_needs, ["thirsty"]);
  assertEquals(again.skipped, []);
});

Deno.test("quiet hours follow the plant timezone, not UTC", () => {
  const now = new Date("2026-12-08T14:00:00Z");
  assert(run(now, { timezone: "Asia/Seoul" }).local.quiet);
  assert(run(now, { timezone: "America/Los_Angeles" }).local.quiet);
  assert(!run(now, { timezone: "Europe/London" }).local.quiet);
  const london = run(now, { timezone: "Europe/London", mood: "too_warm" });
  assertEquals(only(london, "mood_change").dedupeKey, "mood_change:too_warm:2026-12-08:am");
});

Deno.test("quiet hours within one day (13:00 to 15:00), and equal bounds meaning none", () => {
  assert(run(seoul("2026-12-08T14:00"), { quiet_start: "13:00:00", quiet_end: "15:00:00" }).local.quiet);
  assert(!run(seoul("2026-12-08T15:00"), { quiet_start: "13:00:00", quiet_end: "15:00:00" }).local.quiet);
  assert(!run(seoul("2026-12-09T03:00"), { quiet_start: "22:00:00", quiet_end: "22:00:00" }).local.quiet);
});

Deno.test("summary: at the first tick after quiet_end, a care card while the held need is still current", () => {
  const d = run(seoul("2026-12-09T07:02"), {
    mood: "thirsty",
    last_mood: "thirsty",
    mood_metric: "soil",
    held_needs: ["thirsty", "too_cold"],
  });
  const s = only(d, "summary");
  assertEquals(s.dedupeKey, "summary:2026-12-09");
  assertEquals(s.heldNeeds, ["thirsty", "too_cold"]);
  assertEquals(s.card, true);
  assertEquals(s.remindAt, seoul("2026-12-09T12:00").toISOString());
  assertEquals(d.state.held_needs, []);
  assertEquals(triggers(d), ["summary"], "no mood_change next to it");
  const later = run(seoul("2026-12-09T07:35"), {
    mood: "thirsty",
    last_mood: "thirsty",
    last_by_trigger: { summary: seoul("2026-12-09T07:02").toISOString() },
  });
  assertEquals(later.messages, []);
  assertEquals(later.skipped, [{ trigger: "check_in", reason: "summary_sent", detail: "morning" }]);
});

Deno.test("summary: text when the need has passed, and the recovery note is not added", () => {
  const d = run(seoul("2026-12-09T07:05"), {
    mood: "thriving",
    last_mood: "thirsty",
    last_mood_since: seoul("2026-12-09T01:00").toISOString(),
    last_care_at: seoul("2026-12-09T06:50").toISOString(),
    held_needs: ["thirsty"],
  });
  assertEquals(triggers(d), ["summary"]);
  assertEquals(only(d, "summary").card, false);
});

Deno.test("summary: the window passes after 2 hours, and a summary already written today is not repeated", () => {
  const late = run(seoul("2026-12-09T09:45"), { held_needs: ["thirsty"] });
  assertEquals(late.messages, []);
  assertEquals(late.state.held_needs, []);
  assertEquals(late.skipped, [{ trigger: "summary", reason: "summary_window_passed" }]);
  const twice = run(seoul("2026-12-09T07:10"), {
    held_needs: ["offline"],
    last_by_trigger: { summary: seoul("2026-12-09T07:00").toISOString() },
  });
  assertEquals(twice.messages, []);
  assertEquals(twice.state.held_needs, []);
});

Deno.test("summary: quiet_end of another plant timezone", () => {
  const d = run(new Date("2026-12-09T15:03:00Z"), { timezone: "America/Los_Angeles", held_needs: ["needs_light"] });
  assertEquals(only(d, "summary").dedupeKey, "summary:2026-12-09");
});

Deno.test("check_in: morning_evening uses 07:30 and 21:00 for 2 hours each", () => {
  assertEquals(keys(run(seoul("2026-12-08T07:35"))), ["check_in:2026-12-08:morning"]);
  assertEquals(keys(run(seoul("2026-12-08T09:29"))), ["check_in:2026-12-08:morning"]);
  assertEquals(keys(run(seoul("2026-12-08T09:30"))), []);
  assertEquals(keys(run(seoul("2026-12-08T07:29"))), []);
  assertEquals(keys(run(seoul("2026-12-08T12:35"))), [], "no midday slot");
  assertEquals(keys(run(seoul("2026-12-08T21:00"))), ["check_in:2026-12-08:evening"]);
  assertEquals(only(run(seoul("2026-12-08T21:00")), "check_in").slot, "evening");
});

Deno.test("check_in: three_daily adds 12:30; changes_only sends none", () => {
  assertEquals(keys(run(seoul("2026-12-08T12:30"), { check_in_mode: "three_daily" })), ["check_in:2026-12-08:midday"]);
  assertEquals(keys(run(seoul("2026-12-08T07:30"), { check_in_mode: "three_daily" })), ["check_in:2026-12-08:morning"]);
  for (const t of ["07:30", "12:30", "21:00"]) {
    assertEquals(run(seoul(`2026-12-08T${t}`), { check_in_mode: "changes_only" }).messages, [], t);
  }
});

Deno.test("check_in: one per slot per day", () => {
  const sent = { check_in: seoul("2026-12-08T07:31").toISOString() };
  assertEquals(run(seoul("2026-12-08T07:40"), { last_by_trigger: sent }).messages, []);
  const yesterday = { check_in: seoul("2026-12-07T21:00").toISOString() };
  assertEquals(keys(run(seoul("2026-12-08T07:40"), { last_by_trigger: yesterday })), ["check_in:2026-12-08:morning"]);
});

Deno.test("check_in: a slot inside quiet hours is skipped", () => {
  const d = run(seoul("2026-12-08T08:10"), { quiet_end: "08:00:00" });
  assertEquals(d.messages, []);
  assertEquals(d.skipped, [{ trigger: "check_in", reason: "quiet_hours", detail: "morning" }]);
  const evening = run(seoul("2026-12-08T21:00"), { quiet_start: "20:00:00" });
  assertEquals(evening.messages, []);
  assertEquals(evening.skipped, [{ trigger: "check_in", reason: "quiet_hours", detail: "evening" }]);
});

Deno.test("check_in: waits while the plant just spoke, then follows within its window", () => {
  const spoke = { mood_change: seoul("2026-12-08T20:40").toISOString() };
  const d = run(seoul("2026-12-08T21:00"), { last_by_trigger: spoke });
  assertEquals(d.messages, []);
  assertEquals(d.skipped, [{ trigger: "check_in", reason: "recently_spoke", detail: "evening" }]);
  assertEquals(keys(run(seoul("2026-12-08T21:45"), { last_by_trigger: spoke })), ["check_in:2026-12-08:evening"]);
  const same = run(seoul("2026-12-08T21:00"), { mood: "too_cold" });
  assertEquals(triggers(same), ["mood_change"]);
  assertEquals(triggers(run(seoul("2026-12-08T21:00"), { has_messages: false })), ["welcome"]);
});

Deno.test("reminder: each due pending reminder becomes a message, held during quiet hours", () => {
  const due = reminder({ id: 7, due_at: seoul("2026-12-08T18:00").toISOString() });
  const d = run(seoul("2026-12-08T18:02"), {}, [due]);
  assertEquals(keys(d), ["reminder:7"]);
  assertEquals(only(d, "reminder").reminder.id, 7);
  const ignored = [
    reminder({ id: 8, due_at: seoul("2026-12-08T19:00").toISOString() }),
    reminder({ id: 9, due_at: seoul("2026-12-08T17:00").toISOString(), cancelled_at: "2026-12-08T08:30:00Z" }),
    reminder({ id: 10, due_at: seoul("2026-12-08T17:00").toISOString(), sent_at: "2026-12-08T08:00:00Z" }),
    reminder({ id: 11, plant_id: "ffffffff-0000-4000-8000-000000000000" }),
  ];
  assertEquals(run(seoul("2026-12-08T18:02"), {}, ignored).messages, []);
  const quiet = run(seoul("2026-12-08T23:00"), {}, [due]);
  assertEquals(quiet.messages, []);
  assertEquals(quiet.skipped, [{ trigger: "reminder", reason: "quiet_hours", detail: "7" }]);
  assertEquals(keys(run(seoul("2026-12-09T07:00"), {}, [due])), ["reminder:7"]);
});

Deno.test("reminder: does not hold back a check-in", () => {
  const d = run(seoul("2026-12-08T21:00"), {}, [reminder({ due_at: seoul("2026-12-08T21:00").toISOString() })]);
  assertEquals(triggers(d), ["reminder", "check_in"]);
});

Deno.test("insight: Sunday from 19:00 for 3 hours, period Monday to Sunday", () => {
  const d = run(seoul("2026-12-13T19:05"));
  const i = only(d, "insight");
  assertEquals([i.periodStart, i.periodEnd, i.dedupeKey], ["2026-12-07", "2026-12-13", "insight:2026-12-07"]);
  assertEquals(run(seoul("2026-12-13T18:55")).messages, []);
  assertEquals(run(seoul("2026-12-13T22:00"), { quiet_start: "23:00:00", check_in_mode: "changes_only" }).messages, []);
  assertEquals(run(seoul("2026-12-12T19:05")).messages, [], "Saturday");
});

Deno.test("insight: once per week, and held by quiet hours", () => {
  const done = { insight: seoul("2026-12-13T19:00").toISOString() };
  assertEquals(run(seoul("2026-12-13T19:30"), { last_by_trigger: done }).messages, []);
  const lastWeek = { insight: seoul("2026-12-06T19:00").toISOString() };
  assertEquals(triggers(run(seoul("2026-12-13T19:30"), { last_by_trigger: lastWeek })), ["insight"]);
  const quiet = run(seoul("2026-12-13T19:30"), { quiet_start: "19:00:00" });
  assertEquals(quiet.messages, []);
  assertEquals(quiet.skipped, [{ trigger: "insight", reason: "quiet_hours" }]);
});

Deno.test("insight: Sunday is the plant's local Sunday", () => {
  const now = seoul("2026-12-13T19:30");
  assertEquals(triggers(run(now)), ["insight"]);
  assertEquals(run(now, { timezone: "America/New_York" }).messages, []);
});

Deno.test("order: welcome, summary, mood_change, reminders, check_in, insight; state records the tick", () => {
  const now = seoul("2026-12-13T19:10");
  const d = run(now, {
    has_messages: false,
    mood: "too_warm",
    last_mood: null,
    quiet_end: "19:00:00",
    quiet_start: "23:00:00",
    held_needs: ["thirsty"],
  }, [reminder({ due_at: seoul("2026-12-13T19:00").toISOString() })]);
  assertEquals(triggers(d), ["welcome", "summary", "mood_change", "reminder", "insight"]);
  assertEquals(d.state, {
    plant_id: PLANT_ID,
    last_mood: "too_warm",
    last_mood_since: "2026-12-08T00:00:00+00:00",
    held_needs: [],
    last_tick_at: now.toISOString(),
  });
});

Deno.test("decide is pure: same input, same decision", () => {
  const now = seoul("2026-12-08T21:05");
  const input = { now, plant: duePlantAt(duePlant({ mood: "thirsty" }), now), reminders: [reminder()] };
  assertEquals(decide(input), decide(structuredClone(input)));
});

Deno.test("summary: a need starting between the last quiet tick and wake-up produces one card", () => {
  for (const held_needs of [[], ["too_cold"], ["thirsty"]] as DuePlant["held_needs"][]) {
    const d = run(seoul("2026-12-09T07:00"), {
      held_needs,
      last_mood: "too_cold",
      mood: "thirsty",
      mood_since: seoul("2026-12-09T06:58").toISOString(),
    });
    assertEquals(triggers(d), ["summary"]);
    assertEquals(only(d, "summary").heldNeeds, [...new Set([...held_needs, "thirsty"])]);
    assert(only(d, "summary").card);
    assertEquals(d.state.held_needs, []);
    assertEquals(d.state.last_mood, "thirsty");
  }
  const awake = run(seoul("2026-12-09T07:00"), {
    mood: "thirsty",
    mood_since: seoul("2026-12-09T07:00").toISOString(),
  });
  assertEquals(triggers(awake), ["mood_change"]);
});

Deno.test("spring forward in Los Angeles: a need after the 07:00 summary still gets its daytime card", () => {
  const d = run(new Date("2026-03-08T14:05:00Z"), {
    timezone: "America/Los_Angeles",
    mood: "thirsty",
    mood_since: "2026-03-08T14:03:00Z",
    mood_metric: "soil",
    last_by_trigger: { summary: "2026-03-08T14:00:30Z" },
  });
  const m = only(d, "mood_change");
  assertEquals(m.mood, "thirsty");
  assertEquals(m.card, true);
  assertEquals(m.dedupeKey, "mood_change:thirsty:2026-03-08:am");
  assertEquals(d.state.held_needs, []);
  assertEquals(d.state.last_mood, "thirsty");
});

Deno.test("decide uses the SQL date and offset for slots, newly held needs and reminder times", () => {
  const now = new Date("2026-12-15T00:05:00Z");
  const plant = duePlant({ timezone: "UTC", local_now: "2026-12-14T21:05:00", in_quiet_hours: false });
  const d = decide({ now, plant, reminders: [] });
  assertEquals(d.local, { date: "2026-12-14", minutes: 1265, quiet: false });
  assertEquals(keys(d), ["check_in:2026-12-14:evening"]);
  const afterQuiet = decide({
    now: new Date("2026-12-15T10:00:00Z"),
    plant: { ...plant, local_now: "2026-12-15T07:00:00", mood: "thirsty", mood_since: "2026-12-15T09:58:00Z" },
    reminders: [],
  });
  assertEquals(keys(afterQuiet), ["summary:2026-12-15"]);
  assertEquals(only(afterQuiet, "summary").remindAt, "2026-12-15T15:00:00.000Z");
});

Deno.test("summary: an outage that settles after this morning's summary still gets one mood_change", () => {
  let plant = duePlant({
    held_needs: ["thirsty"],
    last_mood: "resting",
    based_on_reading_at: seoul("2026-12-08T06:57").toISOString(),
  });
  const sent: string[] = [];
  for (const time of ["07:00", "07:05", "07:25", "07:30", "07:35", "08:10"]) {
    const now = seoul(`2026-12-08T${time}`);
    if (time !== "07:00") plant = { ...plant, mood: "offline", mood_since: seoul("2026-12-08T06:58").toISOString() };
    const d = decide({ now, plant: duePlantAt(plant, now), reminders: [] });
    for (const m of d.messages) sent.push(`${time} ${m.trigger}${m.trigger === "mood_change" ? ":" + m.mood : ""}`);
    plant = {
      ...plant,
      ...d.state,
      last_by_trigger: {
        ...plant.last_by_trigger,
        ...Object.fromEntries(d.messages.map((m) => [m.trigger, now.toISOString()])),
      },
    };
  }
  assertEquals(sent, ["07:00 summary", "07:30 mood_change:offline"]);
  assertEquals(plant.last_mood, "offline");
  assertEquals(plant.held_needs, []);
});
