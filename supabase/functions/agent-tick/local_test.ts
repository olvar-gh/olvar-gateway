import { assertEquals, assertThrows } from "@std/assert";
import { addDays, halfDay, isoWeekday, mondayOf, tzOffsetMs, zonedInstant } from "./local.ts";

Deno.test("tzOffsetMs: east and west of Greenwich, with daylight saving", () => {
  const t = Date.parse("2026-12-08T09:05:00Z");
  assertEquals(tzOffsetMs(t, "Asia/Seoul"), 9 * 3_600_000);
  assertEquals(tzOffsetMs(t, "America/Los_Angeles"), -8 * 3_600_000);
  assertEquals(tzOffsetMs(Date.parse("2026-07-01T12:00:00Z"), "America/Los_Angeles"), -7 * 3_600_000);
  assertEquals(tzOffsetMs(t, "Asia/Kolkata"), 5.5 * 3_600_000);
  assertEquals(tzOffsetMs(t, "UTC"), 0);
});

Deno.test("zonedInstant: local wall time to the instant", () => {
  assertEquals(zonedInstant("2026-12-08", 18 * 60, "Asia/Seoul").toISOString(), "2026-12-08T09:00:00.000Z");
  assertEquals(
    zonedInstant("2026-12-08", 7 * 60 + 30, "America/Los_Angeles").toISOString(),
    "2026-12-08T15:30:00.000Z",
  );
  assertEquals(zonedInstant("2026-12-08", 0, "Asia/Kolkata").toISOString(), "2026-12-07T18:30:00.000Z");
  assertEquals(zonedInstant("2026-12-08", 18 * 60, "posix/Asia/Seoul").toISOString(), "2026-12-08T09:00:00.000Z");
  assertThrows(() => zonedInstant("not-a-date", 0, "UTC"));
});

Deno.test("zonedInstant: daylight saving gap and repeated hour in New York", () => {
  assertEquals(zonedInstant("2026-03-08", 2 * 60 + 30, "America/New_York").toISOString(), "2026-03-08T07:30:00.000Z");
  assertEquals(zonedInstant("2026-03-08", 12 * 60, "America/New_York").toISOString(), "2026-03-08T16:00:00.000Z");
  const repeated = zonedInstant("2026-11-01", 90, "America/New_York").toISOString();
  assertEquals(["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"].includes(repeated), true);
});

Deno.test("zonedInstant: wall times after a spring forward use the new offset", () => {
  assertEquals(
    zonedInstant("2026-03-08", 7 * 60, "America/Los_Angeles").toISOString(),
    "2026-03-08T14:00:00.000Z",
  );
  assertEquals(zonedInstant("2026-03-08", 7 * 60 + 5, "America/Los_Angeles").toISOString(), "2026-03-08T14:05:00.000Z");
  assertEquals(zonedInstant("2026-03-08", 60, "America/Los_Angeles").toISOString(), "2026-03-08T09:00:00.000Z");
  assertEquals(
    zonedInstant("2026-03-08", 2 * 60 + 30, "America/Los_Angeles").toISOString(),
    "2026-03-08T10:30:00.000Z",
  );
  assertEquals(zonedInstant("2026-11-01", 7 * 60, "America/Los_Angeles").toISOString(), "2026-11-01T15:00:00.000Z");
  assertEquals(zonedInstant("2026-11-01", 60 + 30, "America/Los_Angeles").toISOString(), "2026-11-01T08:30:00.000Z");
  assertEquals(zonedInstant("2026-03-29", 3 * 60, "Europe/Berlin").toISOString(), "2026-03-29T01:00:00.000Z");
});

Deno.test("date helpers: addDays, ISO weekday, Monday of the week, half day", () => {
  assertEquals(addDays("2026-12-31", 1), "2027-01-01");
  assertEquals(addDays("2026-12-13", -6), "2026-12-07");
  assertEquals(isoWeekday("2026-12-07"), 1);
  assertEquals(isoWeekday("2026-12-13"), 7);
  assertEquals(mondayOf("2026-12-13"), "2026-12-07");
  assertEquals(mondayOf("2026-12-07"), "2026-12-07");
  assertEquals(halfDay(0), "am");
  assertEquals(halfDay(719), "am");
  assertEquals(halfDay(720), "pm");
});
