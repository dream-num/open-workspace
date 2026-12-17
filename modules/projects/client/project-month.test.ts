import assert from "node:assert/strict";
import { test } from "node:test";
import { onProjectDay, projectMonth } from "./project-month.ts";

test("the month range follows local weeks, including a short day, exclusive ends and milestones", () => {
  const month = projectMonth("America/New_York", 1, 0, Date.parse("2026-03-31T12:00:00Z"));
  assert.equal(month.days[0].date, "2026-02-23");
  assert.equal(month.range.from, "2026-02-23T05:00:00.000Z");
  assert.equal(month.range.to, "2026-04-06T04:00:00.000Z");
  const day = month.days.find(cell => cell.date === "2026-03-08")!;
  assert.equal(day.end - day.start, 23 * 3_600_000);
  assert.equal(onProjectDay({ start: day.start - 1, end: day.start }, day), false);
  assert.equal(onProjectDay({ start: day.start - 1, end: day.end + 1 }, day), true);
  assert.equal(onProjectDay({ start: day.start }, day), true);
  assert.equal(onProjectDay({ start: day.end }, day), false);
  assert.equal(onProjectDay({}, day), false);
  assert.equal(projectMonth("Asia/Shanghai", 7, 1, Date.parse("2026-12-31T15:00:00Z")).month, "2027-01-01");
});
