import assert from "node:assert/strict";
import { test } from "node:test";
import { monthLanes, onProjectDay, projectMonth, scheduleSpan } from "./project-month.ts";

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
  const index = month.days.indexOf(day);
  assert.deepEqual(scheduleSpan({ start: day.start, end: day.end }, month.days),
    { first: index, last: index, continued: false, continues: false });
  assert.equal(scheduleSpan({ start: day.end }, month.days)?.first, index + 1);
  const first = month.days[0].start, last = month.days.at(-1)!.end;
  assert.deepEqual(scheduleSpan({ start: first - 500, end: last + 500 }, month.days),
    { first: 0, last: month.days.length - 1, continued: true, continues: true });
  assert.equal(scheduleSpan({ start: first - 500, end: first }, month.days), undefined);
  assert.equal(scheduleSpan({ start: last }, month.days), undefined);
  assert.equal(scheduleSpan({}, month.days), undefined);
  assert.equal(projectMonth("Asia/Shanghai", 7, 1, Date.parse("2026-12-31T15:00:00Z")).month, "2027-01-01");
});

test("the month reserves continuous lanes and exposes hidden items on every affected day", () => {
  const { days } = projectMonth("Asia/Tokyo", 1, 0, Date.parse("2026-12-01T12:00:00Z"));
  const span = { start: days[4].start, end: days[8].end };
  const overlap = { start: days[5].start, end: days[6].end };
  const { dates, weeks } = monthLanes([overlap, span, { start: days[8].end }], days, 1);
  assert.deepEqual(weeks[0].bars, [{ item: span, first: 4, last: 6, lane: 0, continued: false, continues: true }]);
  assert.equal(weeks[1].bars[0].continued, true);
  assert.equal(weeks[1].bars[1].lane, 0);
  assert.equal(dates[5].hidden, 1);
  assert.deepEqual(dates[6].entries, [span, overlap]);
  assert.equal(dates[7].hidden, 0);
});
