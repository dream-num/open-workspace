import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  addWorkingDays, businessCalendarRulesSchema, calendarChanges, checkedRules, dayStatus, deadline, deadlineEffects, isWorkingDay, workingDaysBetween, type BusinessCalendarRules,
} from "./business.ts";
import { createTimeService } from "./time.ts";

/* Working days, holidays and shifted working days as data, and what a change of them moves (GLB-033; GAT-17). */

const refused = (code: string, text?: RegExp) => (error: unknown) => error instanceof WorkspaceError && error.code === code && (!text || text.test(error.message));
const isZone = createTimeService().isZone;

/*
 * A company in Shanghai around the National Day holiday of 2026, as such calendars are made: 1 to 7 October off,
 * and two weekend days worked in exchange. The days are test data that has the shape of the real arrangement; the
 * point is that they are written down, with their source, and not derived from the country.
 */
const week = { timeZone: "Asia/Shanghai", workingDays: [1, 2, 3, 4, 5], hours: [{ start: "09:00", end: "12:00" }, { start: "13:00", end: "18:00" }] } as const;
const first: BusinessCalendarRules = checkedRules({
  ...week, workingDays: [...week.workingDays], hours: [...week.hours],
  holidays: ["01", "02", "03", "04", "05", "06", "07"].map((day) => ({ date: `2026-10-${day}`, name: "National Day" })),
  holidaySource: { provider: "State Council notice", version: "2026" },
  exceptions: [{ date: "2026-09-27", working: true, reason: "Worked in exchange for 5 October" }, { date: "2026-10-10", working: true, reason: "Worked in exchange for 6 October" }],
}, isZone);
// The company then gives the Sunday back and works the Saturday before instead.
const second: BusinessCalendarRules = checkedRules({
  ...first, exceptions: [{ date: "2026-09-26", working: true, reason: "Worked in exchange for 5 October" }, { date: "2026-10-10", working: true, reason: "Worked in exchange for 6 October" }],
}, isZone);

test("GAT-17: a day is worked because the calendar says so, and the answer names the rule", () => {
  assert.deepEqual(dayStatus(first, "2026-09-25"), { date: "2026-09-25", working: true, rule: "week", hours: first.hours });
  assert.deepEqual(dayStatus(first, "2026-09-26"), { date: "2026-09-26", working: false, rule: "week", hours: [] });
  // A Sunday that is worked: the organization's own exception wins over the week.
  assert.deepEqual(dayStatus(first, "2026-09-27"), { date: "2026-09-27", working: true, rule: "exception", name: "Worked in exchange for 5 October", hours: first.hours });
  // A Thursday that is a holiday.
  assert.deepEqual(dayStatus(first, "2026-10-01"), { date: "2026-10-01", working: false, rule: "holiday", name: "National Day", hours: [] });
  // Nothing is inferred from the zone or a country: the same week without the holiday data works on 1 October.
  const bare = checkedRules({ ...week, workingDays: [...week.workingDays], hours: [...week.hours], holidays: [], exceptions: [] }, isZone);
  assert.equal(isWorkingDay(bare, "2026-10-01"), true);
  assert.equal(isWorkingDay(bare, "2026-09-27"), false);
  // An exception can carry hours of its own, and can make a holiday a working day.
  const halfDay = checkedRules({ ...first, exceptions: [...first.exceptions, { date: "2026-10-07", working: true, hours: [{ start: "09:00", end: "12:00" }] }] }, isZone);
  assert.deepEqual(dayStatus(halfDay, "2026-10-07"), { date: "2026-10-07", working: true, rule: "exception", hours: [{ start: "09:00:00", end: "12:00:00" }] });
  // Rules hold from a day to a day; outside them nothing is a working day.
  const dated = checkedRules({ ...bare, effectiveFrom: "2026-01-01", effectiveUntil: "2027-01-01" }, isZone);
  assert.deepEqual([dayStatus(dated, "2025-12-31").rule, dayStatus(dated, "2026-01-02").rule, dayStatus(dated, "2027-01-04").rule], ["outside", "week", "outside"]);
});

test("GAT-17: working days are counted through holidays and shifted days, forwards and backwards", () => {
  // Five working days after Friday 25 September: Sunday 27 (worked), 28, 29, 30, then 8 October after the holiday.
  assert.equal(addWorkingDays(first, "2026-09-25", 5), "2026-10-08");
  assert.equal(addWorkingDays(first, "2026-09-25", 1), "2026-09-27");
  assert.equal(addWorkingDays(first, "2026-10-08", -5), "2026-09-25");
  // Zero is the day itself when it is worked, otherwise the next that is.
  assert.equal(addWorkingDays(first, "2026-09-30", 0), "2026-09-30");
  assert.equal(addWorkingDays(first, "2026-10-03", 0), "2026-10-08");
  assert.equal(workingDaysBetween(first, "2026-09-25", "2026-10-08"), 5);
  assert.equal(workingDaysBetween(first, "2026-10-08", "2026-09-25"), -5);
  assert.equal(workingDaysBetween(first, "2026-10-01", "2026-10-07"), 0);
  // The Saturday after the holiday is worked.
  assert.equal(addWorkingDays(first, "2026-10-09", 1), "2026-10-10");
  assert.throws(() => addWorkingDays(first, "2026-09-25", 1.5), refused("invalid_input"));
  const never = checkedRules({ ...first, workingDays: [], exceptions: [] }, isZone);
  assert.throws(() => addWorkingDays(never, "2026-09-25", 1), refused("precondition_failed", /no such working day/));
});

test("GAT-17: a change of the calendar lists the days and the deadlines it moves, and rewrites none", () => {
  const made = deadline(first, { id: "company", version: 1 }, "2026-09-25", 5);
  assert.deepEqual(made, { start: "2026-09-25", workingDays: 5, due: "2026-10-08", calendar: { id: "company", version: 1 } });
  const other = deadline(first, { id: "company", version: 1 }, "2026-10-08", 2);
  assert.equal(other.due, "2026-10-10");
  const kept = structuredClone([made, other]);

  // The days whose answer differs between the two versions, each with both answers and their rules.
  const changes = calendarChanges(first, second, "2026-09-01", "2026-11-01");
  assert.deepEqual(changes.map(({ date, was, now }) => [date, was.working, was.rule, now.working, now.rule]),
    [["2026-09-26", false, "week", true, "exception"], ["2026-09-27", true, "exception", false, "week"]]);
  // What the new version would make of each deadline: the first is untouched in its result, though its path changed.
  const effects = deadlineEffects([made, other], second, { id: "company", version: 2 });
  assert.deepEqual(effects.map(({ deadline: entry, due, changed }) => [entry.start, entry.due, due, changed]),
    [["2026-09-25", "2026-10-08", "2026-10-08", false], ["2026-10-08", "2026-10-10", "2026-10-10", false]]);
  // A deadline that started on the Friday and ran one day is moved: Sunday under the old version, Saturday under the new.
  const short = deadline(first, { id: "company", version: 1 }, "2026-09-25", 1);
  const [moved] = deadlineEffects([short], second, { id: "company", version: 2 });
  assert.deepEqual([moved.deadline.due, moved.due, moved.changed], ["2026-09-27", "2026-09-26", true]);
  // Listing changed nothing: every deadline still says the date and the version it was worked out with.
  assert.deepEqual([made, other], kept);
  assert.deepEqual(short.calendar, { id: "company", version: 1 });
  // Deadlines of another calendar are not this change's to speak of.
  assert.deepEqual(deadlineEffects([{ ...made, calendar: { id: "plant", version: 3 } }], second, { id: "company", version: 2 }), []);
  assert.deepEqual(calendarChanges(first, first, "2026-01-01", "2027-01-01"), []);
});

test("rules are checked when they are taken in: zones, days, hours and dates", () => {
  const base = { timeZone: "Asia/Shanghai", workingDays: [1, 2, 3, 4, 5] as (1 | 2 | 3 | 4 | 5 | 6 | 7)[], hours: [{ start: "09:00", end: "18:00" }], holidays: [], exceptions: [] };
  assert.deepEqual(checkedRules({ ...base, workingDays: [5, 1, 1, 3] }, isZone).workingDays, [1, 3, 5]);
  assert.deepEqual(checkedRules({ ...base, hours: [{ start: "13:00", end: "18:00" }, { start: "09:00", end: "12:00" }] }, isZone).hours,
    [{ start: "09:00:00", end: "12:00:00" }, { start: "13:00:00", end: "18:00:00" }]);
  assert.throws(() => checkedRules({ ...base, timeZone: "China" }, isZone), refused("invalid_input", /time zone/));
  assert.throws(() => checkedRules({ ...base, hours: [{ start: "18:00", end: "09:00" }] }, isZone), refused("invalid_input", /end after they start/));
  assert.throws(() => checkedRules({ ...base, hours: [{ start: "09:00", end: "13:00" }, { start: "12:00", end: "18:00" }] }, isZone), refused("invalid_input", /overlap/));
  assert.throws(() => checkedRules({ ...base, holidays: [{ date: "2026-02-30", name: "Never" }] }, isZone), refused("invalid_input"));
  assert.throws(() => checkedRules({ ...base, holidays: [{ date: "2026-10-01", name: "A" }, { date: "2026-10-01", name: "B" }] }, isZone), refused("invalid_input", /named twice/));
  assert.throws(() => checkedRules({ ...base, effectiveFrom: "2026-06-01", effectiveUntil: "2026-06-01" }, isZone), refused("invalid_input"));
  assert.throws(() => checkedRules({ ...base, workingDays: [0 as 1] }, isZone), refused("invalid_input"));
  // The schema names every field the rules have.
  assert.deepEqual(Object.keys(businessCalendarRulesSchema.properties as object).sort(),
    ["effectiveFrom", "effectiveUntil", "exceptions", "holidaySource", "holidays", "hours", "timeZone", "workingDays"]);
});
