import assert from "node:assert/strict";
import { test } from "node:test";
import { scheduleAt, type Entry } from "./schedule-history.ts";

test("a report sees only a schedule already recorded at that instant and never fills gaps", () => {
  const first: Entry = {
    revision: 1, validFrom: 3, validTo: null, recordedAt: 3, supersededAt: 10,
    schedule: { time: { kind: "allDay", start: "2026-10-16", end: "2026-10-17" } },
  };
  const moved: Entry = {
    revision: 2, validFrom: 8, validTo: null, recordedAt: 10, supersededAt: null,
    schedule: { time: { kind: "allDay", start: "2026-10-21", end: "2026-10-22" } },
  };
  assert.equal(scheduleAt([first, moved], 2, 2), undefined);
  assert.equal(scheduleAt([first, moved], 9, 2), first);
  assert.equal(scheduleAt([first, moved], 10, 2), moved);
  assert.equal(scheduleAt([first], 8, 2), undefined);
  assert.equal(scheduleAt([first, moved], 14, 3), undefined);
  assert.equal(scheduleAt([{ ...moved, validTo: 13 }], 13, 2), undefined);
});
