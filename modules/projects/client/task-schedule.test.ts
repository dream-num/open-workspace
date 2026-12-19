import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProjectItem } from "./project-sources.ts";
import { orderDiscussions, shiftBlock } from "./task-schedule.ts";

const task: ProjectItem = {
  kind: "task", id: "test", title: "Review", href: "", timeZone: "America/New_York",
  start: Date.parse("2026-03-07T14:00:00Z"), end: Date.parse("2026-03-07T22:00:00Z"),
};

test("the task preview prefers live meetings, then the next date, then the most recent completed event or room", () => {
  const event = (start: number, end: number): ProjectItem => ({ kind: "event", id: "weekly", title: "Review", href: "", start, end });
  const dates = [event(1, 2), event(5, 6), event(9, 10), event(14, 15)];
  const room: ProjectItem = { kind: "meeting", id: "room", title: "Follow up", href: "", start: 12 };
  const order = (now: number) => orderDiscussions([...dates, room], now).map(item => item.start);
  assert.deepEqual(order(14), [14, 12, 9, 5, 1]);
  assert.deepEqual(order(15), [14, 12, 9, 5, 1]);
  assert.deepEqual(orderDiscussions([...dates.slice(0, 3), room], 13).map(item => item.start), [12, 9, 5, 1]);
  assert.deepEqual(orderDiscussions(dates, 5).map(item => item.start), [5, 9, 14, 1]);
  assert.deepEqual(orderDiscussions(dates, 6).map(item => item.start), [9, 14, 5, 1]);
  assert.deepEqual(orderDiscussions([], 6), []);
});

test("dragging a task across the spring DST boundary preserves its local work hours", () => {
  const block = shiftBlock(task, 1, "move", "Asia/Shanghai");
  assert.equal(block?.start?.slice(0, 16), "2026-03-08T09:00");
  assert.equal(block?.end?.slice(0, 16), "2026-03-08T17:00");
  assert.equal(block?.timeZone, task.timeZone);
});

test("a resize preserves the other end, rejects reversed spans and leaves a date-only deadline untimed", () => {
  assert.equal(shiftBlock(task, 1, "start", "UTC"), undefined);
  assert.equal(shiftBlock(task, -1, "end", "UTC"), undefined);
  assert.equal(shiftBlock(task, 2, "end", "UTC")?.start?.slice(0, 16), "2026-03-07T09:00");
  assert.deepEqual(shiftBlock({ ...task, end: undefined, dueDate: "2026-03-07" }, 2, "move", "UTC"), { due: "2026-03-09" });
});
