import assert from "node:assert/strict";
import { test } from "node:test";
import { createTimeService } from "@open-workspace/intl/time";
import { dueMarks, extractSelectionAnchor, movedBlock, movedDue, positionBetween, snapped, tasksPlace } from "./tasks-layout.ts";
import type { Todo } from "./todos.ts";

const time = createTimeService();
const todo = (id: string, change: Partial<Todo>): Todo => ({
  id, list: "primary:grace", owner: { id: "grace" }, title: id, state: "open", overdue: false, busy: true, starred: false, position: 0, steps: { total: 0, done: 0 }, related: [],
  membersCanEdit: false, createdBy: { kind: "person", id: "grace" }, version: 1, access: "manage", ...change,
});
const week = ["2026-11-22", "2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28"];

test("the Tasks view has its own address, and a to-do opened in it", () => {
  assert.deepEqual(tasksPlace("/tasks"), {});
  assert.deepEqual(tasksPlace("/tasks/item/abc"), { item: "abc" });
  assert.deepEqual(tasksPlace("/tasks?task=abc&list=list-1&anchor=1"), { item: "abc", list: "list-1", anchor: true });
  assert.deepEqual(tasksPlace("/tasks/item/%ZZ"), {});
  assert.deepEqual(tasksPlace("/calendar/tasks"), {});
  assert.deepEqual(tasksPlace("/calendar/tasks/item/abc"), { item: "abc" });
  assert.deepEqual(tasksPlace("/calendar/tasks/item/%ZZ"), {});
  assert.equal(tasksPlace("/calendar/week/2026-11-20"), undefined);
});

test("a due date is a mark in its day's all-day row wherever the viewer is; a due time sits at its instant on the viewer's clock (CAL-020, CAL-024)", () => {
  const friday = todo("friday", { due: { date: "2026-11-27" } });
  const five = todo("five", { due: { date: "2026-11-27", time: "17:00:00", timeZone: "Asia/Tokyo", at: "2026-11-27T08:00:00.000Z" } });
  const inTokyo = dueMarks([friday, five], week, (at) => time.toLocal(at, "Asia/Tokyo"));
  assert.deepEqual(inTokyo.dates.map((mark) => [mark.todo.id, mark.column]), [["friday", 5]]);
  assert.deepEqual(inTokyo.times.map((mark) => [mark.todo.id, mark.day, mark.minutes]), [["five", "2026-11-27", 17 * 60]]);
  // In London the date stays Friday; the time is Friday 08:00 there.
  const inLondon = dueMarks([friday, five], week, (at) => time.toLocal(at, "Europe/London"));
  assert.deepEqual(inLondon.dates.map((mark) => mark.column), [5]);
  assert.deepEqual(inLondon.times.map((mark) => [mark.day, mark.minutes]), [["2026-11-27", 8 * 60]]);
  assert.deepEqual(dueMarks([todo("later", { due: { date: "2026-12-04" } })], week, (at) => time.toLocal(at, "UTC")), { dates: [], times: [] });
});

test("dragging a block moves only the planned time, in the block's own zone; stretching moves its end (LAT-03)", () => {
  const planned = { start: "2026-11-26T14:00:00", end: "2026-11-26T15:00:00", timeZone: "Asia/Tokyo", startAt: "2026-11-26T05:00:00.000Z", endAt: "2026-11-26T06:00:00.000Z", afterDue: false };
  // Thursday 14:00 to Wednesday 10:00: a day back and four hours earlier on the viewer's clock.
  assert.deepEqual(movedBlock(time, planned, "Asia/Tokyo", { days: -1, minutes: -240 }), { start: "2026-11-25T10:00", end: "2026-11-25T11:00", timeZone: "Asia/Tokyo" });
  assert.deepEqual(movedBlock(time, planned, "Asia/Tokyo", { endMinutes: 60 }), { start: "2026-11-26T14:00", end: "2026-11-26T16:00", timeZone: "Asia/Tokyo" });
  // A viewer in London moves it by an hour on their own clock: the block keeps its zone.
  assert.deepEqual(movedBlock(time, planned, "Europe/London", { minutes: 60 }), { start: "2026-11-26T15:00", end: "2026-11-26T16:00", timeZone: "Asia/Tokyo" });
  // Never shorter than a quarter of an hour.
  assert.deepEqual(movedBlock(time, planned, "Asia/Tokyo", { endMinutes: -90 }).end, "2026-11-26T14:15");
});

test("dragging a due mark moves only the due date, or the due time in its zone", () => {
  assert.deepEqual(movedDue(time, { date: "2026-11-27" }, "Asia/Tokyo", { days: -2 }), { due: "2026-11-25" });
  const due = { date: "2026-11-27", time: "17:00:00", timeZone: "Asia/Tokyo", at: "2026-11-27T08:00:00.000Z" };
  assert.deepEqual(movedDue(time, due, "Europe/London", { days: -1, minutes: 30 }), { due: "2026-11-26T17:30", dueTimeZone: "Asia/Tokyo" });
});

test("drags snap to the quarter hour, and a dropped to-do takes the place between its neighbours", () => {
  assert.deepEqual([snapped(7), snapped(8), snapped(-22)], [0, 15, -15]);
  assert.deepEqual([positionBetween(undefined, undefined), positionBetween(undefined, 0), positionBetween(2, undefined), positionBetween(1, 2)], [0, -1, 3, 1.5]);
});

test("Part T extractSelectionAnchor handles Univer Docs, Slides, and Sheets selections", () => {
  // Univer Docs: non-empty range produces anchor; collapsed caret produces undefined.
  assert.equal(extractSelectionAnchor({ start: 10, end: 42 }), "doc:10-42");
  assert.equal(extractSelectionAnchor({ start: 5, end: 18, segment: "header-1" }), "doc:header-1:5-18");
  assert.equal(extractSelectionAnchor({ start: 10, end: 10 }), undefined);
  // Univer Slides: slide alone or slide + element.
  assert.equal(extractSelectionAnchor({ slide: "s-3" }), "slide:s-3");
  assert.equal(extractSelectionAnchor({ slide: "s-3", element: "el-9" }), "slide:s-3:el-9");
  // Univer Sheets: sheet + range or bare range.
  assert.equal(extractSelectionAnchor({ sheet: "Budget", range: "B2:D10" }), "Budget!B2:D10");
  assert.equal(extractSelectionAnchor({ range: "A1:C3" }), "A1:C3");
});
