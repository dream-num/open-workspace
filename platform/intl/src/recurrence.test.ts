import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkspaceError } from "@open-workspace/core/errors";
import { automationDstPolicy, type DstPolicy } from "@open-workspace/core/localization";
import {
  cronOccurrences, expandSeries, formatRecurrence, localOccurrences, nextCron, overrideOccurrence, parseCron, parseRecurrence, planOccurrence, splitSeries, zonedOccurrences,
  type EventSeries, type LocalSeries,
} from "./recurrence.ts";
import { createTimeService, fixedClock, intlZoneRules, withZoneChange } from "./time.ts";

/* What repeats, by its local intent: RRULE, cron, exceptions and series (GLB-031, GLB-032; GAT-14 to GAT-16, GAT-18). */

const time = createTimeService({ clock: fixedClock("2026-02-20T00:00:00.000Z") });
const refused = (code: string, text?: RegExp) => (error: unknown) => error instanceof WorkspaceError && error.code === code && (!text || text.test(error.message));
const take = <T,>(values: Iterable<T>, count: number): T[] => { const out: T[] = []; for (const value of values) { if (out.length >= count) break; out.push(value); } return out; };
const local = (series: LocalSeries, count = 20) => take(localOccurrences(series), count);
const days = (series: LocalSeries, count = 20) => local(series, count).map((value) => value.slice(0, 10));
const NEW_YORK = "America/New_York";

test("a single event keeps normalized times, DST choices, exclusions and the half-open range", () => {
  const series: EventSeries = { uid: "one", time: {
    kind: "zoned", start: "2026-11-01T01:30:00", end: "2026-11-01T02:15", timeZone: NEW_YORK,
    dst: { repeated: "later", skipped: "shiftForward" },
  } };
  const range = { from: "2026-11-01T06:00:00Z", to: "2026-11-01T08:00:00Z", viewerZone: "UTC" };
  const [occurrence] = expandSeries(time, series, range);
  assert.equal(occurrence.start, "2026-11-01T06:30:00.000Z");
  assert.equal(occurrence.time.end, "2026-11-01T02:15:00");
  assert.equal(occurrence.applied, "later");
  assert.deepEqual(expandSeries(time, series, { ...range, to: occurrence.start }), []);
  assert.deepEqual(expandSeries(time, series, { ...range, from: occurrence.end }), []);
  assert.deepEqual(expandSeries(time, { ...series, exdates: ["2026-11-01T01:30"] }, range), []);
  assert.deepEqual(expandSeries(time, { ...series, recurrence: "FREQ=DAILY;COUNT=1" }, range), [occurrence]);
});

test("GAT-16: a weekly meeting at 9 in New York stays at 9 when the clocks change, and its instants follow", () => {
  const meeting = { start: "2026-02-23T09:00", recurrence: "FREQ=WEEKLY;BYDAY=MO", timeZone: NEW_YORK, dst: automationDstPolicy };
  const planned = take(zonedOccurrences(time, meeting), 5);
  assert.deepEqual(planned.map(({ occurrence }) => occurrence), ["2026-02-23T09:00:00", "2026-03-02T09:00:00", "2026-03-09T09:00:00", "2026-03-16T09:00:00", "2026-03-23T09:00:00"]);
  // The clocks go forward on 8 March: 9 o'clock is 14:00 UTC before and 13:00 UTC after. A fixed period would drift.
  assert.deepEqual(planned.map(({ at }) => at), ["2026-02-23T14:00:00.000Z", "2026-03-02T14:00:00.000Z", "2026-03-09T13:00:00.000Z", "2026-03-16T13:00:00.000Z", "2026-03-23T13:00:00.000Z"]);
  assert.ok(planned.every(({ applied }) => applied === "exact"));
  // And back in the autumn.
  const autumn = take(zonedOccurrences(time, { ...meeting, start: "2026-10-26T09:00" }), 2);
  assert.deepEqual(autumn.map(({ at }) => at), ["2026-10-26T13:00:00.000Z", "2026-11-02T14:00:00.000Z"]);
  // The same rule in a zone without daylight saving time never moves.
  assert.deepEqual(take(zonedOccurrences(time, { ...meeting, timeZone: "Asia/Tokyo" }), 3).map(({ at }) => at), ["2026-02-23T00:00:00.000Z", "2026-03-02T00:00:00.000Z", "2026-03-09T00:00:00.000Z"]);
});

test("recurrence rules of RFC 5545 expand on the wall clock: intervals, days, months, positions and ends", () => {
  assert.deepEqual(days({ start: "2026-01-30T10:00", recurrence: "FREQ=DAILY;COUNT=3" }), ["2026-01-30", "2026-01-31", "2026-02-01"]);
  assert.deepEqual(days({ start: "2026-03-02T09:00", recurrence: "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;COUNT=5" }), ["2026-03-02", "2026-03-04", "2026-03-16", "2026-03-18", "2026-03-30"]);
  // The last Friday of each month.
  assert.deepEqual(days({ start: "2026-01-30T15:00", recurrence: "FREQ=MONTHLY;BYDAY=-1FR;COUNT=3" }), ["2026-01-30", "2026-02-27", "2026-03-27"]);
  // On the 31st: months without one are passed over, as RFC 5545 says, not moved to the 30th.
  assert.deepEqual(days({ start: "2026-01-31T09:00", recurrence: "FREQ=MONTHLY;COUNT=4" }), ["2026-01-31", "2026-03-31", "2026-05-31", "2026-07-31"]);
  // The last day of each month is said as such.
  assert.deepEqual(days({ start: "2026-01-31T09:00", recurrence: "FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=3" }), ["2026-01-31", "2026-02-28", "2026-03-31"]);
  // The last working day of the week in each month.
  assert.deepEqual(days({ start: "2026-01-30T17:00", recurrence: "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=3" }), ["2026-01-30", "2026-02-27", "2026-03-31"]);
  // 29 February comes every four years.
  assert.deepEqual(days({ start: "2024-02-29T09:00", recurrence: "FREQ=YEARLY;COUNT=3" }), ["2024-02-29", "2028-02-29", "2032-02-29"]);
  // The fourth Thursday of November.
  assert.deepEqual(days({ start: "2026-11-26T12:00", recurrence: "FREQ=YEARLY;BYMONTH=11;BYDAY=4TH;COUNT=2" }), ["2026-11-26", "2027-11-25"]);
  // A week that starts on Sunday puts a fortnightly Sunday and Tuesday in the same week.
  assert.deepEqual(days({ start: "2026-03-03T09:00", recurrence: "FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,SU;WKST=SU;COUNT=4" }), ["2026-03-03", "2026-03-15", "2026-03-17", "2026-03-29"]);
  assert.deepEqual(days({ start: "2026-03-03T09:00", recurrence: "FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,SU;COUNT=4" }), ["2026-03-03", "2026-03-08", "2026-03-17", "2026-03-22"]);
  // Ends: through a date, at a local time, and never without one.
  assert.deepEqual(days({ start: "2026-01-01T09:00", recurrence: "FREQ=DAILY;UNTIL=20260103" }), ["2026-01-01", "2026-01-02", "2026-01-03"]);
  assert.deepEqual(days({ start: "2026-01-01T09:00", recurrence: "FREQ=DAILY;UNTIL=20260103T085959" }), ["2026-01-01", "2026-01-02"]);
  assert.equal(local({ start: "2026-01-01T09:00", recurrence: "FREQ=DAILY" }, 400).length, 400);
  // The start is the first occurrence even when the rule would not have picked it, and it counts.
  assert.deepEqual(days({ start: "2026-03-02T09:00", recurrence: "FREQ=WEEKLY;BYDAY=TU;COUNT=3" }), ["2026-03-02", "2026-03-03", "2026-03-10"]);
  // Without a rule a series is its start.
  assert.deepEqual(local({ start: "2026-03-02T09:00" }), ["2026-03-02T09:00:00"]);
  // A rule that names a day that never comes ends instead of running for ever.
  assert.deepEqual(days({ start: "2026-01-15T09:00", recurrence: "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30" }), ["2026-01-15"]);
});

test("occurrences taken out and added keep their names, and a rule that ends at an instant asks its zone", () => {
  const series: LocalSeries = { start: "2026-03-02T09:00", recurrence: "FREQ=WEEKLY;COUNT=4", exdates: ["2026-03-09T09:00"], rdates: ["2026-03-11T14:00", "2026-03-02T09:00"] };
  assert.deepEqual(local(series), ["2026-03-02T09:00:00", "2026-03-11T14:00:00", "2026-03-16T09:00:00", "2026-03-23T09:00:00"]);
  // UNTIL in UTC: 14:00Z on 3 January is 09:00 in New York, so that day is still in.
  const zoned = { start: "2026-01-01T09:00", recurrence: "FREQ=DAILY;UNTIL=20260103T140000Z", timeZone: NEW_YORK, dst: automationDstPolicy };
  assert.deepEqual(take(zonedOccurrences(time, zoned), 9).map(({ occurrence }) => occurrence.slice(0, 10)), ["2026-01-01", "2026-01-02", "2026-01-03"]);
  // In Los Angeles 09:00 is 17:00Z, after the end: the same rule gives one occurrence fewer there.
  assert.deepEqual(take(zonedOccurrences(time, { ...zoned, timeZone: "America/Los_Angeles" }), 9).map(({ occurrence }) => occurrence.slice(0, 10)), ["2026-01-01", "2026-01-02"]);
  assert.throws(() => local({ start: "2026-01-01T09:00", recurrence: "FREQ=DAILY;UNTIL=20260103T140000Z" }), refused("invalid_input", /needs its time zone/));
});

test("a rule is read strictly, written back the same, and never run as something simpler than it says", () => {
  for (const rule of ["FREQ=WEEKLY;INTERVAL=2;COUNT=5;BYDAY=MO,WE", "FREQ=MONTHLY;BYDAY=-1FR", "FREQ=YEARLY;UNTIL=20301231;BYMONTH=11;BYDAY=4TH", "FREQ=DAILY;UNTIL=20260103T140000Z",
    "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1", "FREQ=WEEKLY;BYDAY=TU,SU;WKST=SU", "FREQ=DAILY;BYHOUR=9,17;BYMINUTE=0,30"]) {
    assert.equal(formatRecurrence(parseRecurrence(rule)), rule);
  }
  assert.equal(formatRecurrence(parseRecurrence("RRULE:freq=weekly;byday=mo")), "FREQ=WEEKLY;BYDAY=MO");
  for (const rule of ["FREQ=YEARLY;BYWEEKNO=20", "FREQ=YEARLY;BYYEARDAY=100", "FREQ=SECONDLY", "FREQ=YEARLY;BYDAY=20MO", "FREQ=DAILY;BYSECOND=30"]) {
    assert.throws(() => parseRecurrence(rule), refused("unsupported"), rule);
  }
  for (const rule of ["", "WEEKLY", "FREQ=FORTNIGHTLY", "FREQ=DAILY;COUNT=2;UNTIL=20260101", "FREQ=DAILY;INTERVAL=0", "FREQ=WEEKLY;BYDAY=2MO", "FREQ=WEEKLY;BYDAY=XX", "FREQ=DAILY;FREQ=WEEKLY",
    "FREQ=DAILY;UNTIL=tomorrow", "FREQ=DAILY;UNTIL=20260230", "FREQ=DAILY;BYSETPOS=1", "FREQ=DAILY;COLOR=RED", "FREQ=MONTHLY;BYMONTHDAY=0", "FREQ=WEEKLY;BYMONTHDAY=1"]) {
    assert.throws(() => parseRecurrence(rule), refused("invalid_input"), rule);
  }
});

test("cron's five fields name local times: lists, ranges, steps, names, and either day when both are given", () => {
  const next = (expression: string, after: string) => nextCron(parseCron(expression), after);
  // Weekdays at nine: from Friday at nine, the next is Monday.
  assert.equal(next("0 9 * * 1-5", "2026-11-20T08:59"), "2026-11-20T09:00:00");
  assert.equal(next("0 9 * * 1-5", "2026-11-20T09:00"), "2026-11-23T09:00:00");
  assert.equal(next("0 9 * * MON-FRI", "2026-11-20T09:00"), "2026-11-23T09:00:00");
  assert.equal(next("*/15 * * * *", "2026-11-20T10:07"), "2026-11-20T10:15:00");
  assert.equal(next("*/15 * * * *", "2026-12-31T23:50"), "2027-01-01T00:00:00");
  assert.equal(next("5,35 8-10/2 * * *", "2026-11-20T08:35"), "2026-11-20T10:05:00");
  // The 1st and the 15th, and every Monday: a day that fits either is taken, as cron has always read it.
  const either = parseCron("0 0 1,15 * 1");
  assert.deepEqual([nextCron(either, "2026-11-20T00:00"), nextCron(either, "2026-11-23T00:00"), nextCron(either, "2026-11-30T00:00")], ["2026-11-23T00:00:00", "2026-11-30T00:00:00", "2026-12-01T00:00:00"]);
  assert.equal(next("0 9 * JAN MON", "2026-11-20T00:00"), "2027-01-04T09:00:00");
  // Sunday is 0 and 7.
  assert.deepEqual(parseCron("0 0 * * 7").daysOfWeek, [0]);
  assert.equal(next("0 0 * * SUN", "2026-11-20T00:00"), "2026-11-22T00:00:00");
  assert.equal(next("@daily", "2026-11-20T00:00"), "2026-11-21T00:00:00");
  assert.equal(next("@hourly", "2026-11-20T00:00"), "2026-11-20T01:00:00");
  // 29 February is found; 30 February never comes.
  assert.equal(next("0 12 29 2 *", "2026-11-20T00:00"), "2028-02-29T12:00:00");
  assert.equal(next("0 0 30 2 *", "2026-11-20T00:00"), undefined);
  for (const wrong of ["", "0 9 * *", "0 9 * * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "* * * * 8", "*/0 * * * *", "5-1 * * * *", "a * * * *", "0 9 * * MONDAY", "1-2-3 * * * *"]) {
    assert.throws(() => parseCron(wrong), refused("invalid_input", /cron expression/), wrong);
  }
});

test("GAT-15: a schedule's run on a skipped or repeated hour follows its policy, and what did not run is listed", () => {
  const at = (expression: string, after: string, policy: DstPolicy, count: number) => take(cronOccurrences(time, parseCron(expression), NEW_YORK, policy, after), count);
  // 02:30 every night. On 8 March there is no 02:30 in New York.
  const byDefault = at("30 2 * * *", "2026-03-07T00:00", automationDstPolicy, 3);
  assert.deepEqual(byDefault, [
    { occurrence: "2026-03-07T02:30:00", at: "2026-03-07T07:30:00.000Z", applied: "exact" },
    { occurrence: "2026-03-08T02:30:00", applied: "skip" },
    { occurrence: "2026-03-09T02:30:00", at: "2026-03-09T06:30:00.000Z", applied: "exact" },
  ]);
  // Chosen explicitly, the run that night happens at 03:30 on the wall clock.
  assert.deepEqual(at("30 2 * * *", "2026-03-08T00:00", { skipped: "shiftForward", repeated: "earlier" }, 1),
    [{ occurrence: "2026-03-08T02:30:00", at: "2026-03-08T07:30:00.000Z", applied: "shiftForward", shownAs: "2026-03-08T03:30:00" }]);
  // 01:30 every night. On 1 November it comes twice: the default runs at the first, `later` at the second, never both.
  assert.deepEqual(at("30 1 * * *", "2026-11-01T00:00", automationDstPolicy, 1), [{ occurrence: "2026-11-01T01:30:00", at: "2026-11-01T05:30:00.000Z", applied: "earlier" }]);
  assert.deepEqual(at("30 1 * * *", "2026-11-01T00:00", { skipped: "skip", repeated: "later" }, 1), [{ occurrence: "2026-11-01T01:30:00", at: "2026-11-01T06:30:00.000Z", applied: "later" }]);
  // Every half hour through that night: each local time once, in order, so the repeated hour is not run twice.
  const night = at("*/30 * * * *", "2026-11-01T00:00", automationDstPolicy, 5);
  assert.deepEqual(night.map(({ occurrence, at: instant }) => [occurrence.slice(11, 16), instant]), [
    ["00:30", "2026-11-01T04:30:00.000Z"], ["01:00", "2026-11-01T05:00:00.000Z"], ["01:30", "2026-11-01T05:30:00.000Z"], ["02:00", "2026-11-01T07:00:00.000Z"], ["02:30", "2026-11-01T07:30:00.000Z"],
  ]);
  // An hourly rule from RFC 5545 meets the same gap.
  const hourly = take(zonedOccurrences(time, { start: "2026-03-07T20:00", recurrence: "FREQ=HOURLY;INTERVAL=6;COUNT=4", timeZone: NEW_YORK, dst: automationDstPolicy }), 9);
  assert.deepEqual(hourly.map(({ occurrence, applied }) => [occurrence, applied]),
    [["2026-03-07T20:00:00", "exact"], ["2026-03-08T02:00:00", "skip"], ["2026-03-08T08:00:00", "exact"], ["2026-03-08T14:00:00", "exact"]]);
});

const standup: EventSeries = {
  uid: "standup", recurrence: "FREQ=WEEKLY;BYDAY=MO",
  time: { kind: "zoned", start: "2026-02-23T09:00:00", end: "2026-02-23T09:30:00", timeZone: NEW_YORK, dst: { skipped: "shiftForward", repeated: "earlier" } },
};

test("GAT-16: one changed and one cancelled occurrence of a meeting; ids that are the same for everyone", () => {
  let series = overrideOccurrence(standup, {
    recurrenceId: "2026-03-09T09:00:00", time: { kind: "zoned", start: "2026-03-09T10:00:00", end: "2026-03-09T10:30:00", timeZone: NEW_YORK, dst: { skipped: "shiftForward", repeated: "earlier" } },
  });
  series = overrideOccurrence(series, { recurrenceId: "2026-03-16T09:00:00", cancelled: true });
  const range = { from: "2026-02-22T00:00:00.000Z", to: "2026-03-31T00:00:00.000Z" };
  const inTokyo = expandSeries(time, series, { ...range, viewerZone: "Asia/Tokyo" });
  assert.deepEqual(inTokyo.map(({ id, start, end, changed }) => [id, start, end, changed]), [
    ["standup/2026-02-23T09:00:00", "2026-02-23T14:00:00.000Z", "2026-02-23T14:30:00.000Z", undefined],
    ["standup/2026-03-02T09:00:00", "2026-03-02T14:00:00.000Z", "2026-03-02T14:30:00.000Z", undefined],
    // Moved to ten o'clock, after the clocks changed: 14:00 UTC again, under the name of the occurrence it replaces.
    ["standup/2026-03-09T09:00:00", "2026-03-09T14:00:00.000Z", "2026-03-09T14:30:00.000Z", true],
    ["standup/2026-03-23T09:00:00", "2026-03-23T13:00:00.000Z", "2026-03-23T13:30:00.000Z", undefined],
    ["standup/2026-03-30T09:00:00", "2026-03-30T13:00:00.000Z", "2026-03-30T13:30:00.000Z", undefined],
  ]);
  // The event keeps its own zone and local time for every reader: only how each shows the instant differs.
  assert.deepEqual(expandSeries(time, series, { ...range, viewerZone: NEW_YORK }), inTokyo);
  assert.equal(time.toLocal(inTokyo[0].start, "Asia/Tokyo"), "2026-02-23T23:00:00");
  assert.equal(inTokyo[0].time.kind === "zoned" && inTokyo[0].time.start, "2026-02-23T09:00:00");
  // An override keeps the kind of time its series has.
  assert.throws(() => overrideOccurrence(standup, { recurrenceId: "2026-03-09T09:00:00", time: { kind: "allDay", start: "2026-03-09", end: "2026-03-10" } }), refused("invalid_input"));
  // A range is honoured at both ends, and a limit cuts the list.
  assert.deepEqual(expandSeries(time, standup, { from: "2026-03-02T14:30:00.000Z", to: "2026-03-09T13:00:00.000Z", viewerZone: "UTC" }), []);
  assert.equal(expandSeries(time, standup, { from: "2026-03-02T14:29:00.000Z", to: "2026-03-09T13:00:01.000Z", viewerZone: "UTC" }).length, 2);
  assert.equal(expandSeries(time, standup, { from: "2026-01-01T00:00:00.000Z", to: "2030-01-01T00:00:00.000Z", viewerZone: "UTC", limit: 7 }).length, 7);
});

test("GAT-16: this and following events split a series in two, each with its own exceptions", () => {
  let series = overrideOccurrence(standup, { recurrenceId: "2026-03-02T09:00:00", cancelled: true });
  series = overrideOccurrence(series, { recurrenceId: "2026-03-16T09:00:00", cancelled: true });
  const { before, following } = splitSeries(series, "2026-03-09T09:00:00", "standup-2");
  assert.equal(before.recurrence, "FREQ=WEEKLY;UNTIL=20260309T085959;BYDAY=MO");
  assert.equal(following.recurrence, "FREQ=WEEKLY;BYDAY=MO");
  assert.deepEqual([before.uid, following.uid], ["standup", "standup-2"]);
  assert.deepEqual(following.time, { ...standup.time, start: "2026-03-09T09:00:00", end: "2026-03-09T09:30:00" });
  assert.deepEqual(before.overrides?.map(({ recurrenceId }) => recurrenceId), ["2026-03-02T09:00:00"]);
  assert.deepEqual(following.overrides?.map(({ recurrenceId }) => recurrenceId), ["2026-03-16T09:00:00"]);
  const range = { from: "2026-02-22T00:00:00.000Z", to: "2026-03-31T00:00:00.000Z", viewerZone: "UTC" };
  assert.deepEqual(expandSeries(time, before, range).map(({ id }) => id), ["standup/2026-02-23T09:00:00"]);
  assert.deepEqual(expandSeries(time, following, range).map(({ id }) => id), ["standup-2/2026-03-09T09:00:00", "standup-2/2026-03-23T09:00:00", "standup-2/2026-03-30T09:00:00"]);
  assert.throws(() => splitSeries(standup, "2026-02-23T09:00:00", "x"), refused("invalid_input", /after its first/));
  assert.throws(() => splitSeries({ ...standup, recurrence: "FREQ=WEEKLY;COUNT=10" }, "2026-03-09T09:00:00", "x"), refused("unsupported"));
  assert.throws(() => splitSeries({ uid: "once", time: standup.time }, "2026-03-09T09:00:00", "x"), refused("invalid_input", /repeats/));
});

test("GAT-14: a birthday every year and an all-day event are the same dates for readers in Tokyo and New York", () => {
  const birthday: EventSeries = { uid: "birthday", time: { kind: "allDay", start: "1990-03-08", end: "1990-03-09" }, recurrence: "FREQ=YEARLY" };
  const range = { from: "2026-03-06T00:00:00.000Z", to: "2026-03-10T00:00:00.000Z" };
  const [inTokyo] = expandSeries(time, birthday, { ...range, viewerZone: "Asia/Tokyo" });
  const [inNewYork] = expandSeries(time, birthday, { ...range, viewerZone: NEW_YORK });
  // One id, one date, an exclusive end; neither reader is a day early or late.
  assert.deepEqual([inTokyo.id, inTokyo.time], ["birthday/2026-03-08", { kind: "allDay", start: "2026-03-08", end: "2026-03-09" }]);
  assert.deepEqual([inNewYork.id, inNewYork.time], [inTokyo.id, inTokyo.time]);
  // Each sees it over their own day: the instants differ, the date does not.
  assert.deepEqual([inTokyo.start, inTokyo.end], ["2026-03-07T15:00:00.000Z", "2026-03-08T15:00:00.000Z"]);
  assert.deepEqual([inNewYork.start, inNewYork.end], ["2026-03-08T05:00:00.000Z", "2026-03-09T04:00:00.000Z"]);
  // Two days over a weekend, with one occurrence taken out by its date.
  const retreat: EventSeries = { uid: "retreat", time: { kind: "allDay", start: "2026-03-07", end: "2026-03-09" }, recurrence: "FREQ=MONTHLY;COUNT=3", exdates: ["2026-04-07"] };
  const all = { from: "2026-01-01T00:00:00.000Z", to: "2027-01-01T00:00:00.000Z" };
  for (const viewerZone of ["Asia/Tokyo", NEW_YORK, "Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
    assert.deepEqual(expandSeries(time, retreat, { ...all, viewerZone }).map(({ time: at }) => at),
      [{ kind: "allDay", start: "2026-03-07", end: "2026-03-09" }, { kind: "allDay", start: "2026-05-07", end: "2026-05-09" }], viewerZone);
  }
  // A floating time is the same hour on the wall for each reader, so a different instant.
  const lunch: EventSeries = { uid: "lunch", time: { kind: "floating", start: "2026-03-10T12:00:00", end: "2026-03-10T13:00:00" } };
  assert.equal(expandSeries(time, lunch, { ...all, viewerZone: "Asia/Tokyo" })[0].start, "2026-03-10T03:00:00.000Z");
  assert.equal(expandSeries(time, lunch, { ...all, viewerZone: NEW_YORK })[0].start, "2026-03-10T16:00:00.000Z");
  // An event kept in UTC repeats by the clock of UTC and is the same instant everywhere.
  const sync: EventSeries = { uid: "sync", time: { kind: "instant", start: "2026-03-07T14:00:00.000Z", end: "2026-03-07T14:15:00.000Z" }, recurrence: "FREQ=DAILY;COUNT=3" };
  assert.deepEqual(expandSeries(time, sync, { ...all, viewerZone: NEW_YORK }).map(({ id, start }) => [id, start]), [
    ["sync/2026-03-07T14:00:00.000Z", "2026-03-07T14:00:00.000Z"], ["sync/2026-03-08T14:00:00.000Z", "2026-03-08T14:00:00.000Z"], ["sync/2026-03-09T14:00:00.000Z", "2026-03-09T14:00:00.000Z"],
  ]);
});

test("GAT-18: after a change of a zone's rules an occurrence keeps its name and gets its new instant", () => {
  const upgraded = createTimeService({ rules: withZoneChange(intlZoneRules, "2027a", [{ zone: NEW_YORK, from: "2027-01-01T05:00:00Z", offsetSeconds: -18_000 }]) });
  const was = planOccurrence(time, "2027-07-05T09:00", NEW_YORK, automationDstPolicy);
  const now = planOccurrence(upgraded, "2027-07-05T09:00", NEW_YORK, automationDstPolicy);
  assert.deepEqual(was, { occurrence: "2027-07-05T09:00:00", at: "2027-07-05T13:00:00.000Z", applied: "exact" });
  assert.deepEqual(now, { occurrence: "2027-07-05T09:00:00", at: "2027-07-05T14:00:00.000Z", applied: "exact" });
  // The series gives the same occurrences under both: what is recalculated is when, never which.
  const meeting = { start: "2027-06-28T09:00", recurrence: "FREQ=WEEKLY;COUNT=3", timeZone: NEW_YORK, dst: automationDstPolicy };
  assert.deepEqual(take(zonedOccurrences(upgraded, meeting), 9).map(({ occurrence }) => occurrence), take(zonedOccurrences(time, meeting), 9).map(({ occurrence }) => occurrence));
  // What already happened is the same instant and the same wall clock under both.
  assert.deepEqual(planOccurrence(upgraded, "2026-07-06T09:00", NEW_YORK, automationDstPolicy), planOccurrence(time, "2026-07-06T09:00", NEW_YORK, automationDstPolicy));
});
