import assert from "node:assert/strict";
import { test } from "node:test";
import { parseIcs, writeIcs } from "./ics.ts";
import type { StoredEvent } from "./repository.ts";

/* iCalendar written by the calendar reads back as the same events, and long lines are folded (RFC 5545). */

const event = (change: Partial<StoredEvent>): StoredEvent => ({
  id: "e1", workspace: "default", calendar: "c1", title: "Review; budget, plans", allDay: false, start: "2026-11-20T09:00:00", end: "2026-11-20T10:00:00",
  timeZone: "Asia/Tokyo", startInstant: "2026-11-20T00:00:00.000Z", endInstant: "2026-11-20T01:00:00.000Z", dst: { skipped: "shiftForward", repeated: "earlier" },
  transparency: "busy", visibility: "default", status: "confirmed", organizer: { id: "ada", name: "Ada" }, attendees: [], attachments: [],
  version: 1, createdAt: 1, createdBy: "ada", updatedAt: 1, rangeStart: 0, rangeEnd: 0, ...change,
});

test("what the calendar writes it reads back: zones, dates, rules, removed starts, changed occurrences and escaped text", () => {
  const series = event({ id: "s1", recurrence: { rule: "FREQ=WEEKLY;BYDAY=FR", exdates: ["2026-11-27T09:00:00"] }, description: `Line one\nline two, with ${"x".repeat(120)}` });
  const changed = event({ id: "s1_20261204T090000", seriesId: "s1", recurrenceId: "2026-12-04T09:00:00", start: "2026-12-04T11:00:00", end: "2026-12-04T12:00:00", title: "Moved" });
  const day = event({ id: "d1", allDay: true, start: "2026-12-24", end: "2026-12-26", title: "Holidays", transparency: "free", visibility: "private" });
  const text = writeIcs([series, changed, day], "Ada", "2026-11-22T00:00:00.000Z");
  assert.ok(text.split("\r\n").every((line) => new TextEncoder().encode(line).length <= 75), "every line is folded at 75 octets");
  const { events, skipped } = parseIcs(text, "UTC");
  assert.deepEqual(skipped, []);
  assert.deepEqual(events.map((entry) => [entry.uid, entry.recurrenceId ?? "", entry.title, entry.start, entry.end, entry.timeZone ?? "", entry.rule ?? "", entry.exdates]), [
    ["s1@open-workspace", "", "Review; budget, plans", "2026-11-20T09:00:00", "2026-11-20T10:00:00", "Asia/Tokyo", "FREQ=WEEKLY;BYDAY=FR", ["2026-11-27T09:00:00"]],
    ["s1@open-workspace", "2026-12-04T09:00:00", "Moved", "2026-12-04T11:00:00", "2026-12-04T12:00:00", "Asia/Tokyo", "", []],
    ["d1@open-workspace", "", "Holidays", "2026-12-24", "2026-12-26", "", "", []],
  ]);
  assert.equal(events[0].description, series.description);
  assert.deepEqual([events[2].transparency, events[2].visibility, events[2].lost], ["free", "private", []]);
});

test("an event without a UID or in an unknown zone is skipped with its reason, and the rest is kept", () => {
  const { events, skipped } = parseIcs(["BEGIN:VCALENDAR", "BEGIN:VEVENT", "DTSTART:20261120T090000Z", "SUMMARY:No id", "END:VEVENT",
    "BEGIN:VEVENT", "UID:x", "DTSTART;TZID=Nowhere/Here:20261120T090000", "END:VEVENT",
    "BEGIN:VEVENT", "UID:y", "DTSTART:20261120T090000", "SUMMARY:Floating", "END:VEVENT", "END:VCALENDAR"].join("\n"), "Europe/Paris");
  assert.deepEqual(skipped.map((entry) => entry.uid ?? ""), ["", "x"]);
  assert.deepEqual(events.map((entry) => [entry.uid, entry.timeZone, entry.lost]), [["y", "Europe/Paris", ["floating time"]]]);
  assert.throws(() => parseIcs("not a calendar", "UTC"));
});
