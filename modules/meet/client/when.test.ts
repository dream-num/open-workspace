import assert from "node:assert/strict";
import { test } from "node:test";
import { dayIn, meetingDay, meetingTime, weekOf } from "./when.ts";

/* G7 (GLB-028, GLB-050): a meeting on each reader's own clock and days, with its own zone named where it differs. */

const shanghai = { start: Date.parse("2026-12-03T01:00:00Z"), end: Date.parse("2026-12-03T02:00:00Z"), timeZone: "Asia/Shanghai" };

test("a meeting falls on each reader's own day", () => {
  assert.equal(meetingDay(shanghai, "Asia/Shanghai"), "2026-12-03");
  assert.equal(meetingDay(shanghai, "America/New_York"), "2026-12-02", "01:00 UTC is the evening before in New York");
  assert.equal(meetingDay({ timeZone: "UTC" }, "UTC"), undefined, "an instant meeting has no day of its own");
  assert.equal(dayIn(Date.parse("2026-12-31T23:30:00Z"), "Asia/Tokyo"), "2027-01-01");
});

test("a recurring meeting is shown at the occurrence the server named, not at its first", () => {
  const weekly = { ...shanghai, occurrence: { start: "2026-12-10T01:00:00.000Z", end: "2026-12-10T02:00:00.000Z", local: "2026-12-10T09:00:00" } };
  assert.equal(meetingDay(weekly, "Asia/Shanghai"), "2026-12-10");
});

test("the reader's time comes first, and the meeting's own is named only where it reads differently", () => {
  assert.deepEqual(meetingTime(shanghai, "Asia/Shanghai", "en-US"), { time: "9:00 AM" });
  const read = meetingTime(shanghai, "America/New_York", "en-US")!;
  assert.equal(read.time, "8:00 PM");
  assert.match(read.own ?? "", /^Thu,? 9:00 AM GMT\+8$/);
  assert.deepEqual(meetingTime({ ...shanghai, timeZone: "Asia/Singapore" }, "Asia/Shanghai", "en-US"), { time: "9:00 AM" }, "two zones on the same clock need no second reading");
  assert.equal(meetingTime(shanghai, "Asia/Shanghai", "zh-CN")?.time, "9:00");
});

test("the week is the reader's, Sunday first", () => {
  assert.deepEqual(weekOf("2026-12-03"), ["2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05"]);
  assert.equal(weekOf("2026-11-29")[0], "2026-11-29");
});
