import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { LocalizationContext } from "@open-workspace/core/localization";
import type { TimeMention } from "@open-workspace/copilot-contracts";
import type { BusinessCalendarRules } from "@open-workspace/intl/business";
import { createTimeService, fixedClock } from "@open-workspace/intl/time";
import { clarify, frameOf, readTimes, timeBlock, waitingFor } from "./time.ts";

/*
 * Time in natural language (G8, GAT-28): every expression is worked out under an explicit frame, a zone, a week rule
 * and a business calendar, into a typed value; where people read a phrase two ways, both readings are kept and asked
 * about. The clock stands still, so each answer is the one a person would give on that day.
 */

const localization = (timeZone: string, firstDayOfWeek: 1 | 7, uiLocale = "en-US"): LocalizationContext => ({
  schemaVersion: 1, uiLocale, formatLocale: uiLocale, timeZone, calendar: "gregory", numberingSystem: "latn", hourCycle: "h23",
  firstDayOfWeek, minimalDaysInFirstWeek: firstDayOfWeek === 1 ? 4 : 1, direction: "ltr", configRevision: "c7", catalogRevision: "bundled",
});
const caller = (zone: string, firstDay: 1 | 7, uiLocale?: string): ExecutionContext => ({
  workspace: "default", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "mcp", requestId: "r1",
  localization: localization(zone, firstDay, uiLocale),
});
const at = (instant: string) => createTimeService({ clock: fixedClock(instant) });
const only = (mentions: TimeMention[]) => {
  assert.equal(mentions.length, 1, JSON.stringify(mentions));
  return mentions[0];
};
const dateOf = (mention: TimeMention) => mention.value?.kind === "date" ? mention.value.date : JSON.stringify(mention.value);
const candidates = (mention: TimeMention) => (mention.candidates ?? []).map((entry) => entry.value.kind === "date" ? entry.value.date : entry.value.kind === "dateTime" ? entry.value.instant : "");

// A five-day week with a holiday on Monday 30 November 2026 and a worked Saturday on 5 December.
const office: BusinessCalendarRules = {
  timeZone: "Asia/Shanghai", workingDays: [1, 2, 3, 4, 5], hours: [{ start: "09:00", end: "18:00" }],
  holidays: [{ date: "2026-11-30", name: "Company day" }], exceptions: [{ date: "2026-12-05", working: true, reason: "Make-up day" }],
};

test("the frame names the clock, the zone, the week rule and the calendar, and says which the task named (GLB-051, GLB-052)", () => {
  // Wednesday 25 November 2026, 10:00 in Shanghai.
  const time = at("2026-11-25T02:00:00Z");
  const own = frameOf({ context: caller("Asia/Shanghai", 1, "zh-CN"), time });
  assert.deepEqual([own.now, own.timeZone, own.today, own.week, own.language, own.sources], [
    "2026-11-25T02:00:00.000Z", "Asia/Shanghai", "2026-11-25", { firstDay: 1, minimalDays: 4 }, "zh-CN", { timeZone: "settings", week: "settings", language: "settings" },
  ]);
  assert.match(own.version, /^config c7, packs bundled, tzdb /);
  // An outside client names what it needs for this task alone: the person's settings are not changed by it.
  const named = frameOf({ context: caller("Asia/Shanghai", 1), time, ask: { timeZone: "America/Los_Angeles", firstDayOfWeek: 7, language: "en-us" }, calendar: { id: "cn-office", version: 3, rules: office } });
  assert.deepEqual([named.timeZone, named.today, named.week.firstDay, named.language, named.businessCalendar, named.sources], [
    "America/Los_Angeles", "2026-11-24", 7, "en-US", { id: "cn-office", version: 3 }, { timeZone: "task", week: "task", language: "task" },
  ]);
  assert.throws(() => frameOf({ context: caller("UTC", 1), time, ask: { timeZone: "Mars/Olympus" } }), /not a time zone/);
  assert.throws(() => frameOf({ context: caller("UTC", 1), time, ask: { language: "not a tag" } }), /not a language tag/);
});

test("\"next Monday\" depends on the week rule: one date when it is clear, both when people read it two ways (GAT-28)", () => {
  // Sunday 29 November 2026, noon in New York.
  const time = at("2026-11-29T17:00:00Z");
  const sundays = frameOf({ context: caller("America/New_York", 7), time });
  const mondays = frameOf({ context: caller("America/New_York", 1), time });
  // Weeks from Sunday: tomorrow is in this week, so "next Monday" is tomorrow to some and a week later to others.
  const asked = only(readTimes("Book the review next Monday.", sundays, time));
  assert.deepEqual([asked.text, asked.state, candidates(asked)], ["next Monday", "ambiguous", ["2026-11-30", "2026-12-07"]]);
  assert.match(asked.question!, /Monday, November 30, 2026 \(the coming Monday\), or Monday, December 7, 2026 \(Monday of next week\)/);
  assert.match(asked.meaning, /weeks start on Sunday/);
  // Weeks from Monday: the coming Monday starts next week, and there is nothing to ask.
  const clear = only(readTimes("Book the review next Monday.", mondays, time));
  assert.deepEqual([clear.state, dateOf(clear)], ["resolved", "2026-11-30"]);
  // The Chinese form names the week: Monday of next week, by the frame's week rule, never a guess.
  assert.deepEqual(dateOf(only(readTimes("下周一开会", sundays, time))), "2026-12-07");
  assert.deepEqual(dateOf(only(readTimes("下周一开会", mondays, time))), "2026-11-30");
  assert.deepEqual(dateOf(only(readTimes("Monday of next week", sundays, time))), "2026-12-07");
});

test("the same words are read in the task's own time zone: where it is already Monday, tomorrow is Tuesday (GAT-28)", () => {
  const time = at("2026-11-29T17:00:00Z");
  const tokyo = frameOf({ context: caller("Asia/Tokyo", 1), time });
  const newYork = frameOf({ context: caller("America/New_York", 1), time });
  assert.equal(dateOf(only(readTimes("tomorrow", tokyo, time))), "2026-12-01");
  assert.equal(dateOf(only(readTimes("tomorrow", newYork, time))), "2026-11-30");
  // A time on that day is an instant in the zone the frame names.
  const nine = only(readTimes("tomorrow at 9:00", tokyo, time));
  assert.deepEqual(nine.value, { kind: "dateTime", local: "2026-12-01T09:00:00", timeZone: "Asia/Tokyo", instant: "2026-12-01T00:00:00.000Z" });
  assert.deepEqual(readTimes("先顾哪一点？语气再客气一点。态度好一点，语速慢一点。", newYork, time), []);
  assert.equal(only(readTimes("改到一点见", newYork, time)).text, "一点");
  assert.equal(only(readTimes("下午一点见", newYork, time)).text, "下午一点");
  const afternoon = only(readTimes("明天下午三点半", newYork, time));
  assert.deepEqual(afternoon.value, { kind: "dateTime", local: "2026-11-30T15:30:00", timeZone: "America/New_York", instant: "2026-11-30T20:30:00.000Z" });
});

test("a time the zone skips or shows twice is asked about, never picked (GLB-030, GAT-28)", () => {
  // Saturday 31 October 2026 in New York; clocks go back at 02:00 on Sunday 1 November.
  const time = at("2026-10-31T16:00:00Z");
  const frame = frameOf({ context: caller("America/New_York", 7), time });
  const twice = only(readTimes("tomorrow at 1:30 am", frame, time));
  assert.deepEqual([twice.state, candidates(twice)], ["ambiguous", ["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"]]);
});

test("the end of the month and working days follow the business calendar the task names, and are not counted without one", () => {
  // Wednesday 25 November 2026 in Shanghai. 30 November is the company's holiday.
  const time = at("2026-11-25T02:00:00Z");
  const plain = frameOf({ context: caller("Asia/Shanghai", 1), time });
  const counted = frameOf({ context: caller("Asia/Shanghai", 1), time, calendar: { id: "cn-office", version: 3, name: "Shanghai office", rules: office } });
  assert.equal(dateOf(only(readTimes("by the end of the month", plain, time))), "2026-11-30");
  const end = only(readTimes("by the end of the month", counted, time, office));
  assert.deepEqual([end.state, candidates(end)], ["ambiguous", ["2026-11-30", "2026-11-27"]]);
  assert.match(end.meaning, /Shanghai office \(version 3\)/);
  // Three working days from Wednesday: Thursday, Friday, then Tuesday, since Monday is the holiday.
  assert.equal(dateOf(only(readTimes("within 3 working days", counted, time, office))), "2026-12-01");
  assert.equal(dateOf(only(readTimes("三个工作日内", counted, time, office))), "2026-12-01");
  const none = only(readTimes("within 3 working days", plain, time));
  assert.equal(none.state, "unresolved");
  assert.match(none.question!, /business calendar/);
  assert.equal(dateOf(only(readTimes("下月底", plain, time))), "2026-12-31");
});

test("dates written out, relative days, weeks and months are typed values; plain numbers are not times", () => {
  const time = at("2026-11-25T02:00:00Z");
  const frame = frameOf({ context: caller("Asia/Shanghai", 1), time });
  const read = (text: string) => readTimes(text, frame, time).map((entry) => [entry.text, entry.state, entry.value]);
  assert.deepEqual(read("Send the 2026 report on 2026-12-03 and again on December 10"), [
    ["2026-12-03", "resolved", { kind: "date", date: "2026-12-03" }], ["December 10", "resolved", { kind: "date", date: "2026-12-10" }],
  ]);
  assert.deepEqual(read("in two weeks"), [["in two weeks", "resolved", { kind: "date", date: "2026-12-09" }]]);
  assert.deepEqual(read("next week"), [["next week", "resolved", { kind: "range", start: "2026-11-30", end: "2026-12-07" }]]);
  assert.deepEqual(read("下个月"), [["下个月", "resolved", { kind: "range", start: "2026-12-01", end: "2027-01-01" }]]);
  assert.deepEqual(read("12月1日"), [["12月1日", "resolved", { kind: "date", date: "2026-12-01" }]]);
  assert.deepEqual(read("Summarize the 3 files"), []);
  // A clock time alone is today's while it is still to come.
  assert.deepEqual(read("at 15:00"), [["at 15:00", "resolved", { kind: "dateTime", local: "2026-11-25T15:00:00", timeZone: "Asia/Shanghai", instant: "2026-11-25T07:00:00.000Z" }]]);
  assert.equal(readTimes("at 08:00", frame, time)[0].state, "ambiguous");
});

test("what the person says settles an ambiguity only when it names one of its readings; the run's instructions say what is pending", () => {
  const time = at("2026-11-29T17:00:00Z");
  const frame = frameOf({ context: caller("America/New_York", 7), time });
  const mentions = readTimes("Invite the team next Monday", frame, time);
  assert.match(waitingFor(mentions)!, /"next Monday"/);
  assert.match(timeBlock({ frame, mentions }), /"next Monday" is ambiguous/);
  assert.equal(clarify(mentions, readTimes("the one in January", frame, time)).settled, 0);
  const settled = clarify(mentions, readTimes("I mean December 7", frame, time));
  assert.deepEqual([settled.settled, settled.mentions[0].state, settled.mentions[0].value], [1, "clarified", { kind: "date", date: "2026-12-07" }]);
  assert.equal(waitingFor(settled.mentions), undefined);
  assert.match(timeBlock({ frame, mentions: settled.mentions }), /"next Monday" is \{"kind":"date","date":"2026-12-07"\}/);
});
