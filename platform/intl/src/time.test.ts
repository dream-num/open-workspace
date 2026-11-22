import assert from "node:assert/strict";
import { test } from "node:test";
import { Temporal as Polyfill } from "temporal-polyfill/implementation";
import { WorkspaceError } from "@open-workspace/core/errors";
import { automationDstPolicy, type DstPolicy } from "@open-workspace/core/localization";
import { occurrenceKey, type BusinessCalendar, type WorkingDayDeadline } from "@open-workspace/core/time";
import { addWorkingDays, businessCalendarProblems, deadlineEffects, isWorkingDay } from "./business.ts";
import { addDays, addMonths, daysBetween, startOfWeek, weekDayOf } from "./days.ts";
import { expand, formatRule, parseRule } from "./recurrence.ts";
import { dueOccurrences, nextOccurrence, plannedOccurrences, recalculate, type IdentifiedSchedule } from "./schedule.ts";
import { createTimeService, manualClock, time, type TimeService } from "./time.ts";

/*
 * Time and calendars (G4) on every implementation this runtime has: the polyfill always, and the runtime's own
 * Temporal where there is one (decision 0047). The browsers' native one is run by the end-to-end tests.
 */

const implementations: [string, TimeService][] = [["polyfill", createTimeService(Polyfill, "polyfill")]];
const native = (globalThis as { Temporal?: typeof Polyfill }).Temporal;
if (native) implementations.push(["native", createTimeService(native, "native")]);

const refusal = (run: () => unknown) => {
  try { run(); } catch (error) { if (error instanceof WorkspaceError) return { code: error.code, message: error.message }; throw error; }
  return assert.fail("it was not refused");
};
const person: DstPolicy = { skipped: "shiftForward", repeated: "earlier" };

for (const [name, service] of implementations) {
  test(`${name}: GAT-13 instants, dates and local times keep their type and value, and display strings are refused`, () => {
    assert.equal(service.instant("2026-11-20T03:00:00Z"), "2026-11-20T03:00:00.000Z");
    assert.equal(service.instant("2026-11-20T03:00:00.000Z"), "2026-11-20T03:00:00.000Z");
    assert.equal(service.plainDate("2026-11-20"), "2026-11-20");
    assert.equal(service.localDateTime("2026-11-20T09:00"), "2026-11-20T09:00:00");
    for (const shown of ["11/20/2026", "20.11.2026", "Nov 20, 2026", "2026-11-20 09:00", "2026-11-20T09:00+09:00", "2026-02-30", "2026-11-20T24:00"]) {
      assert.equal(refusal(() => service.localDateTime(shown)).code, "invalid_input", shown);
    }
    for (const shown of ["2026-11-20T09:00", "2026-11-20T09:00:00+09:00", "1763607600000"]) assert.equal(refusal(() => service.instant(shown)).code, "invalid_input", shown);
    // The same instant shows two days in two zones; the instant itself is one value.
    assert.equal(service.toLocal("2026-11-20T03:00:00.000Z", "Asia/Tokyo"), "2026-11-20T12:00:00");
    assert.equal(service.toLocal("2026-11-20T03:00:00.000Z", "America/New_York"), "2026-11-19T22:00:00");
    assert.equal(service.offsetOf("2026-11-20T03:00:00.000Z", "Asia/Kolkata"), "+05:30");
    assert.equal(service.toInstant("2026-11-20T12:00:00", "Asia/Tokyo", person), "2026-11-20T03:00:00.000Z");
    assert.equal(service.environment().implementation, name);
  });

  test(`${name}: GAT-14 a plain date is the same day in Tokyo and New York, and a day's first instant follows its zone`, () => {
    // A birthday is a date: nothing about it changes with the zone it is read in.
    const birthday = expand({ start: "2024-02-29", rules: ["FREQ=YEARLY"] }, { to: "2033-01-01", time: service });
    assert.deepEqual(birthday, ["2024-02-29", "2028-02-29", "2032-02-29"], "a day that does not exist that year is not moved to another (RFC 5545)");
    const allDay = expand({ start: "2026-11-20", rules: ["FREQ=WEEKLY;COUNT=3"] }, { to: "2027-01-01", time: service });
    assert.deepEqual(allDay, ["2026-11-20", "2026-11-27", "2026-12-04"]);
    assert.equal(service.startOfDay("2026-11-20", "Asia/Tokyo"), "2026-11-19T15:00:00.000Z");
    assert.equal(service.startOfDay("2026-11-20", "America/New_York"), "2026-11-20T05:00:00.000Z");
    // A day that starts at one in the morning, because midnight was skipped (Santiago, 2026-09-06).
    assert.equal(service.toLocal(service.startOfDay("2026-09-06", "America/Santiago"), "America/Santiago"), "2026-09-06T01:00:00");
  });

  test(`${name}: GAT-15 a skipped and a repeated local time are named, and each policy's choice can be explained`, () => {
    const skipped = service.resolve("2026-03-08T02:30", "America/New_York");
    assert.equal(skipped.kind, "skipped");
    assert.equal(skipped.instant, undefined);
    assert.deepEqual(skipped.candidates, ["2026-03-08T06:30:00.000Z", "2026-03-08T07:30:00.000Z"]);
    const moved = service.resolve("2026-03-08T02:30", "America/New_York", person);
    assert.deepEqual([moved.instant, moved.shown, moved.offset], ["2026-03-08T07:30:00.000Z", "2026-03-08T03:30:00", "-04:00"]);
    assert.equal(service.toInstant("2026-03-08T02:30", "America/New_York", automationDstPolicy), undefined, "automation skips a time that does not exist");
    const twice = service.resolve("2026-11-01T01:30", "America/New_York");
    assert.equal(twice.kind, "repeated");
    assert.deepEqual(twice.candidates, ["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"]);
    assert.equal(service.toInstant("2026-11-01T01:30", "America/New_York", automationDstPolicy), "2026-11-01T05:30:00.000Z", "automation takes the earlier");
    assert.equal(service.toInstant("2026-11-01T01:30", "America/New_York", { skipped: "reject", repeated: "later" }), "2026-11-01T06:30:00.000Z");
    const asked = refusal(() => service.toInstant("2026-11-01T01:30", "America/New_York", { skipped: "reject", repeated: "reject" }));
    assert.equal(asked.code, "precondition_failed");
    assert.match(asked.message, /earlier.*later/);
    assert.match(refusal(() => service.toInstant("2026-03-08T02:30", "America/New_York", { skipped: "reject", repeated: "reject" })).message, /shiftForward/);
    // Europe changes at one in the morning UTC; a half-hour zone changes too; a zone without daylight saving time never does.
    assert.equal(service.resolve("2026-03-29T02:30", "Europe/Berlin").kind, "skipped");
    assert.equal(service.resolve("2026-10-04T02:15", "Australia/Adelaide").kind, "skipped");
    assert.equal(service.resolve("2026-04-05T02:30", "Australia/Adelaide").kind, "repeated");
    assert.equal(service.resolve("2026-03-08T02:30", "Asia/Tokyo").kind, "exact");
  });

  test(`${name}: GAT-16 a weekly meeting at nine in New York stays at nine across the change, and an occurrence runs once`, () => {
    const meeting: IdentifiedSchedule = { id: "weekly", version: 1, start: "2026-10-26T09:00", timeZone: "America/New_York", recurrence: "FREQ=WEEKLY;BYDAY=MO", dst: automationDstPolicy };
    const planned = plannedOccurrences(meeting, "2026-10-25T00:00:00.000Z", "2026-11-10T00:00:00.000Z", service);
    assert.deepEqual(planned.map((entry) => [entry.local, entry.instant]), [
      ["2026-10-26T09:00:00", "2026-10-26T13:00:00.000Z"], ["2026-11-02T09:00:00", "2026-11-02T14:00:00.000Z"], ["2026-11-09T09:00:00", "2026-11-09T14:00:00.000Z"],
    ]);
    assert.equal(planned[1].key, occurrenceKey("weekly", "2026-11-02T09:00:00"));
    // Retried after a failure and recovered after a restart: what ran is not due again, whatever the clock says.
    const done = new Set([planned[0].key]);
    const due = dueOccurrences(meeting, { since: "2026-10-25T00:00:00.000Z", now: "2026-11-02T14:00:30.000Z", done, missed: "runAll", time: service });
    assert.deepEqual(due.map((entry) => entry.local), ["2026-11-02T09:00:00"]);
    done.add(due[0].key);
    assert.deepEqual(dueOccurrences(meeting, { since: "2026-10-25T00:00:00.000Z", now: "2026-11-02T15:00:00.000Z", done, missed: "runAll", time: service }), []);
    // After a week down, missed occurrences follow the schedule's policy, never a silent catch-up.
    const later = { since: "2026-10-25T00:00:00.000Z", now: "2026-11-16T14:00:10.000Z", done: new Set<string>(), time: service };
    assert.deepEqual(dueOccurrences(meeting, { ...later, missed: "runAll" }).map((entry) => entry.local.slice(0, 10)), ["2026-10-26", "2026-11-02", "2026-11-09", "2026-11-16"]);
    assert.deepEqual(dueOccurrences(meeting, { ...later, missed: "runLatest" }).map((entry) => entry.local.slice(0, 10)), ["2026-11-09", "2026-11-16"]);
    assert.deepEqual(dueOccurrences(meeting, { ...later, missed: "skip" }).map((entry) => entry.local.slice(0, 10)), ["2026-11-16"]);
    // A new version of the rule keeps the keys of the times both versions plan, so the one that ran is still done.
    const moved = { ...meeting, version: 2, recurrence: "FREQ=WEEKLY;BYDAY=MO,WE" };
    const again = plannedOccurrences(moved, "2026-11-02T00:00:00.000Z", "2026-11-05T00:00:00.000Z", service);
    assert.deepEqual(again.map((entry) => [entry.version, entry.key]), [[2, planned[1].key], [2, occurrenceKey("weekly", "2026-11-04T09:00:00")]]);
    assert.equal(nextOccurrence(meeting, "2026-11-02T14:00:00.000Z", service)?.local, "2026-11-09T09:00:00");
    // At half past two on the night clocks spring forward, a daily schedule skips that night by default.
    const nightly: IdentifiedSchedule = { id: "nightly", version: 1, start: "2026-03-06T02:30", timeZone: "America/New_York", recurrence: "FREQ=DAILY", dst: automationDstPolicy };
    const nights = plannedOccurrences(nightly, "2026-03-07T00:00:00.000Z", "2026-03-10T00:00:00.000Z", service);
    assert.deepEqual(nights.map((entry) => [entry.local.slice(0, 10), entry.kind, Boolean(entry.instant)]), [
      ["2026-03-07", "exact", true], ["2026-03-08", "skipped", false], ["2026-03-09", "exact", true],
    ]);
  });

  test(`${name}: GAT-18 future local times are worked out again on new rules, past instants stay, and an unknown zone stops the work`, () => {
    // Instants stored under older rules: one past, one future that the current rules put an hour later.
    const kept = [
      { key: "past", local: "2026-01-05T09:00:00", timeZone: "America/New_York", instant: "2026-01-05T15:00:00.000Z", dst: person },
      { key: "future", local: "2026-12-07T09:00:00", timeZone: "America/New_York", instant: "2026-12-07T13:00:00.000Z", dst: person },
      { key: "same", local: "2026-12-08T09:00:00", timeZone: "America/New_York", instant: "2026-12-08T14:00:00.000Z", dst: person },
    ];
    assert.deepEqual(recalculate(kept, "2026-11-22T00:00:00.000Z", service), [{ key: "future", before: "2026-12-07T13:00:00.000Z", after: "2026-12-07T14:00:00.000Z" }]);
    assert.equal(refusal(() => service.resolve("2026-12-07T09:00", "Mars/Olympus_Mons")).code, "unsupported");
    assert.equal(refusal(() => recalculate([{ ...kept[1], timeZone: "Mars/Olympus_Mons" }], "2026-11-22T00:00:00.000Z", service)).code, "unsupported");
    assert.ok(service.environment().zones > 300);
    assert.equal(service.zone("Asia/Calcutta"), service.zone("Asia/Calcutta"));
  });
}

test("the runtime's service is native where the runtime has Temporal and the polyfill elsewhere, and tells its database version in Node", () => {
  assert.equal(time.implementation, native ? "native" : "polyfill");
  assert.equal(time.environment().timeZoneDatabase, process.versions.tz);
  const clock = manualClock("2026-11-20T03:00:00.000Z");
  clock.advance(60_000);
  assert.equal(clock.now(), "2026-11-20T03:01:00.000Z");
});

test("recurrence rules: monthly by weekday and position, the last working day, intervals, ends and exceptions", () => {
  const third = expand({ start: "2026-11-20T09:00", rules: ["FREQ=MONTHLY;BYDAY=3FR;COUNT=4"] }, { to: "2028-01-01T00:00" });
  assert.deepEqual(third, ["2026-11-20T09:00:00", "2026-12-18T09:00:00", "2027-01-15T09:00:00", "2027-02-19T09:00:00"]);
  const last = expand({ start: "2026-11-30T17:00", rules: ["FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1"] }, { to: "2027-03-01T00:00" });
  assert.deepEqual(last.map((entry) => entry.slice(0, 10)), ["2026-11-30", "2026-12-31", "2027-01-29", "2027-02-26"]);
  const weekdays = expand({ start: "2026-11-20T08:30", rules: ["FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"], exdates: ["2026-11-24T08:30"], rdates: ["2026-11-22T10:00"] }, { from: "2026-11-21T00:00", to: "2026-11-27T00:00" });
  assert.deepEqual(weekdays, ["2026-11-22T10:00:00", "2026-11-23T08:30:00", "2026-11-25T08:30:00", "2026-11-26T08:30:00"]);
  assert.deepEqual(expand({ start: "2026-01-31", rules: ["FREQ=MONTHLY;COUNT=3"] }, { to: "2027-01-01" }), ["2026-01-31", "2026-03-31", "2026-05-31"]);
  assert.deepEqual(expand({ start: "2026-01-31", rules: ["FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=3"] }, { to: "2027-01-01" }), ["2026-01-31", "2026-02-28", "2026-03-31"]);
  assert.deepEqual(expand({ start: "2026-11-20T09:00", rules: ["FREQ=DAILY;INTERVAL=3;UNTIL=20261129T140000Z"] }, { to: "2027-01-01T00:00", timeZone: "America/New_York" }),
    ["2026-11-20T09:00:00", "2026-11-23T09:00:00", "2026-11-26T09:00:00", "2026-11-29T09:00:00"]);
  assert.deepEqual(expand({ start: "2026-11-20T09:00", rules: ["FREQ=DAILY;INTERVAL=3;UNTIL=20261129T135959Z"] }, { to: "2027-01-01T00:00", timeZone: "America/New_York" }).length, 3);
  assert.deepEqual(expand({ start: "2026-11-20T09:00", rules: ["FREQ=YEARLY;BYMONTH=11;BYDAY=4TH;COUNT=2"] }, { to: "2030-01-01T00:00" }), ["2026-11-20T09:00:00", "2026-11-26T09:00:00"]);
  assert.deepEqual(expand({ start: "2026-11-20T09:00", rules: ["FREQ=HOURLY;INTERVAL=4;BYHOUR=9,13,17"] }, { to: "2026-11-21T12:00" }), ["2026-11-20T09:00:00", "2026-11-20T13:00:00", "2026-11-20T17:00:00", "2026-11-21T09:00:00"]);
  assert.deepEqual(expand({ start: "2026-11-20T09:00", rules: ["FREQ=WEEKLY;BYDAY=FR"] }, { from: "2036-11-20T00:00", to: "2036-11-29T00:00" }), ["2036-11-21T09:00:00", "2036-11-28T09:00:00"], "a series without end reaches ten years ahead");
  assert.equal(formatRule(parseRule("RRULE:freq=monthly;byday=-1fr;interval=2")), "FREQ=MONTHLY;INTERVAL=2;BYDAY=-1FR");
  assert.equal(refusal(() => parseRule("FREQ=YEARLY;BYWEEKNO=20")).code, "unsupported");
  assert.equal(refusal(() => parseRule("FREQ=WEEKLY;BYDAY=2MO")).code, "invalid_input");
  assert.equal(refusal(() => parseRule("FREQ=DAILY;COUNT=2;UNTIL=20261231")).code, "invalid_input");
  assert.equal(refusal(() => expand({ start: "2026-11-20", rules: [] }, { to: "2026-12-01T00:00" })).code, "invalid_input", "a window of another kind is refused");
});

test("days: weekdays, weeks and months on the ISO calendar without a zone", () => {
  assert.equal(weekDayOf("2026-11-20"), 5);
  assert.equal(weekDayOf("1970-01-01"), 4);
  assert.equal(startOfWeek("2026-11-20", 7), "2026-11-15");
  assert.equal(startOfWeek("2026-11-20", 1), "2026-11-16");
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addMonths("2026-01-31", 1), "2026-02-28");
  assert.equal(daysBetween("2026-11-20", "2027-11-20"), 365);
});

test("GAT-17 a calendar of shifted working days changes, and working-day deadlines on it are listed, not rewritten", () => {
  const first: BusinessCalendar = {
    id: "acme", name: "Acme Shanghai", version: 1, timeZone: "Asia/Shanghai", weekdays: [1, 2, 3, 4, 5], hours: [{ start: "09:00", end: "12:00" }, { start: "13:00", end: "18:00" }],
    holidays: [{ date: "2026-10-01", name: "National Day", source: "provider" }, { date: "2026-10-02", name: "National Day", source: "provider" }],
    workdays: [{ date: "2026-09-27", name: "Shifted working day" }], source: { provider: "manual" },
  };
  assert.deepEqual(businessCalendarProblems(first), []);
  assert.equal(isWorkingDay(first, "2026-09-27"), true, "a Sunday made a working day");
  assert.equal(isWorkingDay(first, "2026-10-01"), false);
  const deadlines: WorkingDayDeadline[] = [addWorkingDays(first, "2026-09-25", 3), addWorkingDays(first, "2026-09-28", 2), addWorkingDays(first, "2026-11-02", 5)];
  assert.deepEqual(deadlines.map((entry) => [entry.date, entry.calendar]), [["2026-09-29", { id: "acme", version: 1 }], ["2026-09-30", { id: "acme", version: 1 }], ["2026-11-09", { id: "acme", version: 1 }]]);
  // The company adds a day off and moves the shifted working day: version 2.
  const second: BusinessCalendar = { ...first, version: 2, holidays: [...first.holidays, { date: "2026-09-29", name: "Company day" }], workdays: [{ date: "2026-10-11", name: "Shifted working day" }] };
  const effects = deadlineEffects(second, deadlines);
  assert.deepEqual(effects.map((effect) => [effect.deadline.date, effect.recalculated.date, effect.recalculated.calendar.version, effect.changed]), [
    ["2026-09-29", "2026-10-05", 2, true], ["2026-09-30", "2026-10-05", 2, true], ["2026-11-09", "2026-11-09", 2, false],
  ]);
  assert.equal(deadlines[0].date, "2026-09-29", "the result given before is unchanged");
  assert.equal(addWorkingDays(second, "2026-10-08", -3).date, "2026-10-05");
  assert.deepEqual(businessCalendarProblems({ ...first, weekdays: [], hours: [{ start: "18:00", end: "09:00" }] }).length, 2);
});
