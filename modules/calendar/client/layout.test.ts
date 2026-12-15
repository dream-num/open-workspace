import assert from "node:assert/strict";
import { test } from "node:test";
import { createTimeService } from "@open-workspace/intl/time";
import {
  anchoredPopoverPosition, busyWallTimes, daysOf, editableRepeat, layOut, monthDays, movedTimedRange,
  normalizedDateRange, normalizedMinuteRange, onDate, placeOf, quickCreateWidth, repeatChoices, routeOf, snapMinutes, step,
  type Placed,
} from "./layout.ts";

const time = createTimeService();
const inNewYork = (at: string) => time.toLocal(at, "America/New_York");
const inTokyo = (at: string) => time.toLocal(at, "Asia/Tokyo");
const timed = (id: string, start: string, end: string): Placed => ({ id, start, end, time: { kind: "instant", start, end } });

test("the schedule preview covers the repeated hour and leaves skipped wall times empty", () => {
  const visible = (start: string, end: string) => busyWallTimes(time, "America/New_York", start, end);
  assert.deepEqual(visible("2026-11-01T05:30:00Z", "2026-11-01T06:30:00Z"), [
    { start: Date.UTC(2026, 10, 1, 1), end: Date.UTC(2026, 10, 1, 2) },
  ]);
  assert.deepEqual(visible("2026-03-08T06:30:00Z", "2026-03-08T07:30:00Z"), [
    { start: Date.UTC(2026, 2, 8, 1, 30), end: Date.UTC(2026, 2, 8, 2) },
    { start: Date.UTC(2026, 2, 8, 3), end: Date.UTC(2026, 2, 8, 3, 30) },
  ]);
});

test("an address names a view and a date; anything else is the week of today", () => {
  assert.deepEqual(placeOf("/calendar/month/2026-11-20", "2026-01-01"), { view: "month", date: "2026-11-20" });
  assert.deepEqual(placeOf("/calendar/year/2026-11-20", "2026-01-01"), { view: "year", date: "2026-11-20" });
  assert.deepEqual(placeOf("/calendar/schedule/2026-11-20", "2026-01-01"), { view: "schedule", date: "2026-11-20" });
  assert.deepEqual(placeOf("/calendar/fourDays/2026-11-20", "2026-01-01"), { view: "fourDays", date: "2026-11-20" });
  assert.deepEqual(placeOf("/calendar", "2026-11-24"), { view: "week", date: "2026-11-24" });
  assert.deepEqual(placeOf("/calendar/unknown/nonsense", "2026-11-24"), { view: "week", date: "2026-11-24" });
  assert.equal(routeOf({ view: "day", date: "2026-11-20" }), "#/calendar/day/2026-11-20");
});

test("a week starts on the region's first day, and all 6 views compute days and steps", () => {
  assert.deepEqual(daysOf({ view: "week", date: "2026-11-25" }, 7), ["2026-11-22", "2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28"]);
  assert.deepEqual(daysOf({ view: "week", date: "2026-11-25" }, 7, false), ["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27"]);
  assert.equal(daysOf({ view: "week", date: "2026-11-25" }, 1)[0], "2026-11-23");
  assert.deepEqual(daysOf({ view: "fourDays", date: "2026-11-25" }, 7), ["2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28"]);
  assert.deepEqual(daysOf({ view: "year", date: "2026-11-25" }, 7), ["2026-01-01", "2026-12-31"]);
  assert.equal(daysOf({ view: "schedule", date: "2026-11-25" }, 7).length, 90);
  const november = monthDays("2026-11-20", 7);
  assert.deepEqual([november.length, november[0], november.at(-1)], [35, "2026-11-01", "2026-12-05"]);
  assert.deepEqual([monthDays("2026-08-10", 7).length, monthDays("2026-08-10", 7)[0]], [42, "2026-07-26"]);
  assert.deepEqual([
    step({ view: "month", date: "2026-12-31" }, 1),
    step({ view: "month", date: "2026-01-15" }, -1),
    step({ view: "week", date: "2026-11-20" }, -1),
    step({ view: "fourDays", date: "2026-11-20" }, 1),
    step({ view: "year", date: "2024-02-29" }, 1),
  ], ["2027-01-01", "2025-12-01", "2026-11-13", "2026-11-24", "2025-02-28"]);
});

test("drag-to-select helpers snap 15-minute slots, normalize ranges, move events, and anchor popovers", () => {
  assert.equal(snapMinutes(48 * 9.5, 48), 570);
  assert.equal(snapMinutes(48 * 9.76, 48), 585);
  assert.deepEqual(normalizedMinuteRange(600, 720), { start: 600, end: 720 });
  assert.deepEqual(normalizedMinuteRange(720, 600), { start: 600, end: 720 });
  assert.deepEqual(normalizedMinuteRange(600, 600, 30), { start: 600, end: 630 });
  assert.deepEqual(normalizedDateRange("2026-12-17", "2026-12-15"), { start: "2026-12-15", end: "2026-12-17" });
  assert.deepEqual(
    movedTimedRange("2026-11-20T10:00:00", "2026-11-20T11:00:00", 1, 90, 30, "UTC"),
    { start: "2026-11-21T11:30:00", end: "2026-11-21T13:00:00", timeZone: "UTC" },
  );
  // Popover prefers right when space fits, flips left when near right edge, and clamps vertically.
  assert.deepEqual(
    anchoredPopoverPosition({ left: 300, top: 200, right: 420, bottom: 300, width: 120, height: 100 }, 448, 480, { width: 1440, height: 900 }),
    { left: 432, top: 200 },
  );
  assert.deepEqual(
    anchoredPopoverPosition({ left: 1000, top: 600, right: 1120, bottom: 700, width: 120, height: 100 }, 448, 480, { width: 1440, height: 900 }),
    { left: 540, top: 404 },
  );
});

test("quick create fits beside a slot on either side of a narrow week", () => {
  const slot = { left: 412, right: 528, top: 389, bottom: 437, width: 116, height: 48 };
  assert.equal(quickCreateWidth(slot, 1440, true), 700);
  assert.equal(quickCreateWidth(slot, 1440, false), 448);
  for (const anchor of [slot, { ...slot, left: 356, right: 472 }]) {
    const width = quickCreateWidth(anchor, 884, true);
    const { left } = anchoredPopoverPosition(anchor, width, 502, { width: 884, height: 658 });
    assert.equal(width, 384);
    assert.ok(left + width <= anchor.left || left >= anchor.right);
  }
});

test("event details center over the calendar when neither side fits and stay inside the viewport", () => {
  const day = { left: 334, top: 364, right: 2458, bottom: 398, width: 2124, height: 34 };
  const desktop = { width: 2560, height: 1197, panel: { left: 256, right: 2488 } };
  assert.deepEqual(anchoredPopoverPosition(day, 496, 367, desktop), { left: 1124, top: 364 });
  const late = { left: 312, top: 730, right: 1416, bottom: 774, width: 1104, height: 44 };
  const compact = { width: 1440, height: 900, panel: { left: 256, right: 1424 } };
  assert.deepEqual(anchoredPopoverPosition(late, 496, 316, compact), { left: 592, top: 568 });
  assert.deepEqual(anchoredPopoverPosition(late, 496, 432, compact), { left: 592, top: 452 });
  const narrow = { ...late, right: 460, width: 148 };
  assert.deepEqual(anchoredPopoverPosition(narrow, 496, 316, compact), { left: 472, top: 568 });
  assert.deepEqual(anchoredPopoverPosition({ ...day, top: -40 }, 496, 367, { ...desktop, panel: { left: 0, right: 400 } }),
    { left: 16, top: 16 });
});

test("an all-day event keeps its dates whatever the viewer's zone, and a timed one sits on that zone's wall clock", () => {
  const week = daysOf({ view: "week", date: "2026-11-20" }, 7);
  const offsite: Placed = { id: "offsite", start: "2026-11-20T05:00:00.000Z", end: "2026-11-23T05:00:00.000Z", time: { kind: "allDay", start: "2026-11-20", end: "2026-11-23" } };
  for (const toLocal of [inNewYork, inTokyo]) {
    const { bars } = layOut([offsite], week, toLocal);
    assert.deepEqual(bars.map((bar) => [bar.first, bar.span]), [[5, 2]], "Friday and Saturday of this week; Sunday is the next week's");
  }
  const call = timed("call", "2026-11-20T14:00:00.000Z", "2026-11-20T15:30:00.000Z");
  assert.deepEqual(layOut([call], week, inNewYork).blocks.map((block) => [block.day, block.top, block.bottom]), [["2026-11-20", 540, 630]]);
  assert.deepEqual(layOut([call], week, inTokyo).blocks.map((block) => [block.day, block.top, block.bottom]), [["2026-11-20", 1380, 1440], ["2026-11-21", 0, 30]]);
  assert.deepEqual(layOut([call], week, inTokyo).blocks.map((block) => [block.continues, block.continued]), [[true, false], [false, true]]);
});

test("overlapping blocks share the day's width, and the ones after them have it again", () => {
  const day = ["2026-11-20"];
  const { blocks } = layOut([
    timed("a", "2026-11-20T09:00:00.000Z", "2026-11-20T11:00:00.000Z"), timed("b", "2026-11-20T10:00:00.000Z", "2026-11-20T10:30:00.000Z"),
    timed("c", "2026-11-20T10:30:00.000Z", "2026-11-20T12:00:00.000Z"), timed("d", "2026-11-20T13:00:00.000Z", "2026-11-20T13:05:00.000Z"),
  ], day, (at) => time.toLocal(at, "UTC"));
  assert.deepEqual(blocks.map((block) => [block.occurrence.id, block.column, block.columns, block.bottom - block.top]),
    [["a", 0, 2, 120], ["b", 1, 2, 30], ["c", 1, 2, 90], ["d", 0, 1, 15]]);
});

test("overlapping deadline labels share columns with events without changing event times", () => {
  const day = "2026-11-20";
  const event = timed("review", "2026-11-20T10:00:00Z", "2026-11-20T11:00:00Z");
  const { blocks, labels } = layOut([event], [day], at => time.toLocal(at, "UTC"), [
    { day, top: 587, bottom: 614 }, { day, top: 600, bottom: 627 }, { day, top: 660, bottom: 687 },
  ]);
  assert.deepEqual(blocks.map(block => [block.top, block.bottom, block.column, block.columns]), [[600, 660, 1, 3]]);
  assert.deepEqual(labels.map(label => [label.column, label.columns]), [[0, 3], [2, 3], [0, 1]]);
});

test("a month's cell lists the all-day events covering it first, then the timed ones starting on it", () => {
  const items: Placed[] = [timed("late", "2026-11-20T20:00:00.000Z", "2026-11-20T21:00:00.000Z"),
    { id: "trip", start: "2026-11-19T00:00:00.000Z", end: "2026-11-22T00:00:00.000Z", time: { kind: "allDay", start: "2026-11-19", end: "2026-11-22" } }];
  assert.deepEqual(onDate(items, "2026-11-20", inNewYork).map((item) => item.id), ["trip", "late"]);
  assert.deepEqual(onDate(items, "2026-11-21", inTokyo).map((item) => item.id), ["trip", "late"]);
  assert.deepEqual(onDate(items, "2026-11-22", inNewYork).map((item) => item.id), []);
});

test("the repetition menu names Google Calendar's choices for the day an event starts", () => {
  assert.deepEqual(repeatChoices("2026-11-26").map((choice) => choice.rule), [null, "FREQ=DAILY", "FREQ=WEEKLY;BYDAY=TH", "FREQ=MONTHLY;BYDAY=4TH", "FREQ=MONTHLY", "FREQ=YEARLY", "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"]);
  assert.deepEqual(repeatChoices("2026-11-26", true).slice(1, 3).map(choice => choice.rule), ["FREQ=MINUTELY", "FREQ=HOURLY"]);
  assert.equal(repeatChoices("2026-11-30")[3].rule, "FREQ=MONTHLY;BYDAY=-1MO");
  assert.equal(editableRepeat("FREQ=WEEKLY;INTERVAL=3;BYDAY=TH")?.base, "FREQ=WEEKLY;BYDAY=TH");
  assert.equal(editableRepeat("FREQ=MONTHLY;COUNT=4;INTERVAL=2")?.parsed.count, 4);
  assert.equal(editableRepeat("FREQ=SECONDLY"), undefined);
});

test("an event planned in another zone names its own time there, and only then (G7)", async () => {
  const { ownTimeText } = await import("./format.ts");
  const zoned = { time: { kind: "zoned" as const, start: "2026-12-03T09:00:00", end: "2026-12-03T10:00:00", timeZone: "Asia/Shanghai", dst: { skipped: "shiftForward" as const, repeated: "earlier" as const } }, start: "2026-12-03T01:00:00.000Z", end: "2026-12-03T02:00:00.000Z" };
  assert.match((ownTimeText(zoned, "America/New_York", "en-US") ?? "").replace(/[  ]/g, " "), /Thursday, December 3.*9:00\s*–\s*10:00 AM GMT\+8/);
  assert.equal(ownTimeText(zoned, "Asia/Shanghai", "en-US"), undefined, "the viewer's own zone");
  assert.equal(ownTimeText(zoned, "Asia/Singapore", "en-US"), undefined, "another zone on the same clock");
  assert.equal(ownTimeText({ time: { kind: "allDay", start: "2026-12-03", end: "2026-12-04" }, start: zoned.start, end: zoned.end }, "America/New_York", "en-US"), undefined, "a date has no zone");
});
