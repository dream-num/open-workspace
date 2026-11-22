import assert from "node:assert/strict";
import { test } from "node:test";
import type { CalendarEvent } from "@open-workspace/calendar-contracts";
import { daysCovered, inAllDayRow, layOut, rangeOf, step } from "./time.ts";

/* The page's views: which dates and instants a view asks for, and where events sit in the grid, in the person's zone. */

const timed = (id: string, start: string, end: string): CalendarEvent => ({
  id, calendar: "c1", title: id, allDay: false, start: "", end: "", startInstant: start, endInstant: end, timeZone: "UTC", dst: { skipped: "shiftForward", repeated: "earlier" },
  transparency: "busy", visibility: "default", organizer: { id: "ada", name: "Ada" }, attendees: [], attachments: [], canEdit: true, version: 1, createdAt: start, updatedAt: start,
});

test("a view's days start on the person's first day of the week, and its window is the instants those days start in their zone", () => {
  const week = rangeOf("week", "2026-11-20", "America/New_York", 7);
  assert.deepEqual([week.days[0], week.days[6], week.from, week.to], ["2026-11-15", "2026-11-21", "2026-11-15T05:00:00.000Z", "2026-11-22T05:00:00.000Z"]);
  assert.equal(rangeOf("week", "2026-11-20", "Asia/Tokyo", 1).days[0], "2026-11-16");
  const month = rangeOf("month", "2026-11-20", "UTC", 7);
  assert.deepEqual([month.days[0], month.days.length], ["2026-11-01", 35]);
  // The week the clocks go back in New York is an hour longer.
  const back = rangeOf("week", "2026-11-01", "America/New_York", 7);
  assert.equal(Date.parse(back.to) - Date.parse(back.from), 7 * 86_400_000 + 3_600_000);
  assert.equal(step("month", "2026-01-31", 1), "2026-02-28");
});

test("overlapping events share the day's width, one crossing midnight is drawn on both days, and a long one goes above the hours", () => {
  const days = ["2026-11-20", "2026-11-21"];
  const placed = layOut([
    timed("a", "2026-11-20T09:00:00.000Z", "2026-11-20T10:00:00.000Z"), timed("b", "2026-11-20T09:30:00.000Z", "2026-11-20T11:00:00.000Z"),
    timed("c", "2026-11-20T12:00:00.000Z", "2026-11-20T13:00:00.000Z"), timed("late", "2026-11-20T23:00:00.000Z", "2026-11-21T01:00:00.000Z"),
    timed("long", "2026-11-20T08:00:00.000Z", "2026-11-21T09:00:00.000Z"),
  ], days, "UTC");
  const at = (id: string, day = days[0]) => placed.find((piece) => piece.event.id === id && piece.day === day)!;
  assert.deepEqual([at("a").column, at("a").columns, at("b").column, at("b").columns], [0, 2, 1, 2]);
  assert.deepEqual([at("c").column, at("c").columns], [0, 1]);
  assert.deepEqual([at("late").top, at("late").bottom, at("late").continues], [1380, 1440, true]);
  assert.deepEqual([at("late", days[1]).top, at("late", days[1]).bottom, at("late", days[1]).continued], [0, 60, true]);
  assert.equal(placed.some((piece) => piece.event.id === "long"), false);
  assert.equal(inAllDayRow(timed("long", "2026-11-20T08:00:00.000Z", "2026-11-21T09:00:00.000Z"), "UTC"), true);
  assert.deepEqual(daysCovered({ ...timed("x", "", ""), allDay: true, start: "2026-11-20", end: "2026-11-22", startInstant: undefined, endInstant: undefined }, "UTC"), { first: "2026-11-20", last: "2026-11-21" });
});
