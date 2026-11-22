import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import fastify from "fastify";
import type { CalendarEvent, CalendarSummary, FreeBusy } from "@open-workspace/calendar-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { LocalizationContext } from "@open-workspace/core/localization";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import type { BusinessCalendar, DeadlineEffect, WorkingDayDeadline } from "@open-workspace/core/time";
import { contextFor, createRegistry } from "@open-workspace/server-core/capabilities";
import { readConfig } from "@open-workspace/server-core/config";
import { memoryConfiguration } from "@open-workspace/server-core/config/memory";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { Bindings, startModules } from "@open-workspace/server-core/host";
import { localIdentity } from "@open-workspace/server-core/identity";
import { createContext } from "@open-workspace/server-core/module";
import { calendar } from "./index.ts";
import { memoryCalendar } from "./memory.ts";
import { CALENDAR_REPOSITORY, type CalendarRepository } from "./repository.ts";

/*
 * The calendar as a module over a store in memory, without the authorization service: what the organization sees
 * of a calendar is its setting alone. Sharing with people, and free and busy through the authorization service, are
 * tested with the whole server in apps/api/src/calendar.test.ts.
 */

async function start(context: TestContext) {
  const data = mkdtempSync(join(tmpdir(), "workspace-calendar-"));
  const app = fastify();
  const repository = memoryCalendar();
  const configuration = await memoryConfiguration(calendar.manifest.configuration);
  const host = await startModules([calendar], new Bindings().bind(CALENDAR_REPOSITORY, repository).bind(CONFIGURATION, configuration),
    createContext(readConfig({ WORKSPACE_DATA: data }), app, () => localIdentity(async () => ({ id: "default", name: "Test", role: "owner" }))));
  context.after(async () => {
    await host.close();
    await app.close();
    rmSync(data, { recursive: true, force: true });
  });
  const registry = createRegistry({ checkOutputs: true });
  registry.register(host.started.flatMap(({ running }) => running.capabilities ?? []));
  const call = <T>(id: string, input: object, as: ExecutionContext) => registry.execute(id, input, as) as Promise<T>;
  return { call, repository };
}

const localization = (timeZone: string): LocalizationContext => ({
  schemaVersion: 1, uiLocale: "en-US", formatLocale: "en-US", timeZone, calendar: "gregory", numberingSystem: "latn", hourCycle: "h12",
  firstDayOfWeek: 7, minimalDaysInFirstWeek: 1, direction: "ltr", configRevision: "test", catalogRevision: "test",
});
const person = (id: string, timeZone = "UTC", role: WorkspaceRole = "member", channel: "mcp" | "http" = "mcp"): ExecutionContext =>
  ({ ...contextFor({ user: { id, name: id[0].toUpperCase() + id.slice(1) }, kind: "person", scopes: ["read", "write"], workspace: { id: "default", name: "Test", role } }, channel), localization: localization(timeZone) });
const refusal = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { if (error instanceof WorkspaceError) return { code: error.code, message: error.message }; throw error; }
  return assert.fail("it was not refused");
};

test("a person's first calendar is made for them in their zone, and events are made, read, changed and deleted with versions", async (context) => {
  const { call } = await start(context);
  const ada = person("ada", "Europe/London");
  const [primary] = await call<CalendarSummary[]>("calendar.calendar.list", {}, ada);
  assert.deepEqual([primary.name, primary.primary, primary.access, primary.timeZone, primary.organizationAccess], ["Ada", true, "owner", "Europe/London", "freeBusy"]);
  const made = await call<CalendarEvent>("calendar.event.create", { title: "Planning", start: "2026-11-20T09:00" }, ada);
  assert.deepEqual([made.calendar, made.start, made.end, made.timeZone, made.startInstant, made.endInstant, made.transparency, made.version],
    [primary.id, "2026-11-20T09:00:00", "2026-11-20T10:00:00", "Europe/London", "2026-11-20T09:00:00.000Z", "2026-11-20T10:00:00.000Z", "busy", 1]);
  assert.match(made.timeZoneRules!, /^\d{4}[a-z]$|^icu-/);
  const listed = await call<CalendarEvent[]>("calendar.event.list", { from: "2026-11-16T00:00:00Z", to: "2026-11-23T00:00:00Z" }, ada);
  assert.deepEqual(listed.map((event) => event.title), ["Planning"]);
  const moved = await call<CalendarEvent>("calendar.event.update", { id: made.id, start: "2026-11-20T14:00", expectedVersion: 1 }, ada);
  assert.deepEqual([moved.start, moved.end, moved.version], ["2026-11-20T14:00:00", "2026-11-20T15:00:00", 2], "the length stays when only the start moves");
  assert.equal((await refusal(call("calendar.event.update", { id: made.id, title: "Late", expectedVersion: 1 }, ada))).code, "conflict");
  assert.equal((await refusal(call("calendar.event.create", { title: "Backwards", start: "2026-11-20T09:00", end: "2026-11-20T08:00" }, ada))).code, "invalid_input");
  // Another member sees only when Ada is busy, never what: her calendar's details are not theirs.
  const bob = person("bob", "America/New_York");
  assert.equal((await refusal(call("calendar.event.list", { calendars: [primary.id], from: "2026-11-16T00:00:00Z", to: "2026-11-23T00:00:00Z" }, bob))).code, "forbidden");
  assert.equal((await refusal(call("calendar.event.get", { id: made.id }, bob))).code, "forbidden");
  const [busy] = await call<FreeBusy[]>("calendar.freebusy.query", { people: ["ada"], from: "2026-11-20T00:00:00Z", to: "2026-11-21T00:00:00Z" }, bob);
  assert.deepEqual(busy, { person: { id: "ada", name: "ada" }, visible: true, busy: [{ start: "2026-11-20T14:00:00.000Z", end: "2026-11-20T15:00:00.000Z" }] });
  assert.equal(JSON.stringify(busy).includes("Planning"), false);
  await call("calendar.event.delete", { id: made.id }, ada);
  assert.deepEqual(await call("calendar.event.list", { from: "2026-11-16T00:00:00Z", to: "2026-11-23T00:00:00Z" }, ada), []);
});

test("GAT-14 an all-day birthday made in Tokyo is the same day in New York, with its exclusive end", async (context) => {
  const { call } = await start(context);
  const ada = person("ada", "Asia/Tokyo", "owner");
  const [primary] = await call<CalendarSummary[]>("calendar.calendar.list", {}, ada);
  await call("calendar.calendar.update", { id: primary.id, organizationAccess: "details" }, ada);
  const birthday = await call<CalendarEvent>("calendar.event.create", { title: "Grace's birthday", start: "2026-12-09", recurrence: { rule: "FREQ=YEARLY" } }, ada);
  assert.deepEqual([birthday.allDay, birthday.start, birthday.end, birthday.startInstant, birthday.timeZone, birthday.transparency], [true, "2026-12-09", "2026-12-10", undefined, undefined, "free"]);
  // New York's week of the 9th, as its own instants: the date is the 9th there too, never the 8th.
  const bob = person("bob", "America/New_York");
  const seen = await call<CalendarEvent[]>("calendar.event.list", { calendars: [primary.id], from: "2026-12-06T05:00:00Z", to: "2026-12-13T05:00:00Z", timeZone: "America/New_York" }, bob);
  assert.deepEqual(seen.map((event) => [event.title, event.start, event.end, event.recurrenceId]), [["Grace's birthday", "2026-12-09", "2026-12-10", "2026-12-09"]]);
  const tokyo = await call<CalendarEvent[]>("calendar.event.list", { calendars: [primary.id], from: "2027-12-04T15:00:00Z", to: "2027-12-11T15:00:00Z" }, ada);
  assert.deepEqual(tokyo.map((event) => event.start), ["2027-12-09"]);
  // A window that ends before the day starts where the viewer is does not show it.
  assert.deepEqual(await call("calendar.event.list", { calendars: [primary.id], from: "2026-12-08T00:00:00Z", to: "2026-12-09T05:00:00Z", timeZone: "America/New_York" }, bob), []);
  const exported = await call<{ ics: string }>("calendar.event.export", { calendar: primary.id }, ada);
  assert.match(exported.ics, /DTSTART;VALUE=DATE:20261209\r\nDTEND;VALUE=DATE:20261210\r\nRRULE:FREQ=YEARLY/);
});

test("GAT-15 a start the clocks skip or pass twice is refused with the choices, kept as chosen, and iCalendar keeps the source's meaning", async (context) => {
  const { call } = await start(context);
  const ada = person("ada", "America/New_York");
  const skipped = await refusal(call("calendar.event.create", { title: "Too early", start: "2026-03-08T02:30" }, ada));
  assert.equal(skipped.code, "precondition_failed");
  assert.match(skipped.message, /shiftForward/);
  const repeated = await refusal(call("calendar.event.create", { title: "Twice", start: "2026-11-01T01:30" }, ada));
  assert.match(repeated.message, /earlier.*later/);
  const resolution = await call<{ kind: string; candidates: string[] }>("calendar.time.resolve", { local: "2026-11-01T01:30", timeZone: "America/New_York" }, ada);
  assert.deepEqual(resolution, { local: "2026-11-01T01:30:00", timeZone: "America/New_York", kind: "repeated", candidates: ["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"] });
  const later = await call<CalendarEvent>("calendar.event.create", { title: "Twice", start: "2026-11-01T01:30", end: "2026-11-01T01:45", dst: { skipped: "reject", repeated: "later" } }, ada);
  assert.deepEqual([later.startInstant, later.dst], ["2026-11-01T06:30:00.000Z", { skipped: "reject", repeated: "later" }]);
  const moved = await call<CalendarEvent>("calendar.event.create", { title: "Moved on", start: "2026-03-08T02:30", end: "2026-03-08T04:00", dst: { skipped: "shiftForward", repeated: "earlier" } }, ada);
  assert.deepEqual([moved.start, moved.startInstant], ["2026-03-08T02:30:00", "2026-03-08T07:30:00.000Z"], "the local intent is kept, the instant moved forward");

  const ics = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Example//Test//EN",
    "BEGIN:VTIMEZONE", "TZID:Europe/Berlin", "END:VTIMEZONE",
    "BEGIN:VEVENT", "UID:standup@example.com", "DTSTART;TZID=Europe/Berlin:20261019T093000", "DTEND;TZID=Europe/Berlin:20261019T094500",
    "RRULE:FREQ=WEEKLY;BYDAY=MO,WE", "EXDATE;TZID=Europe/Berlin:20261021T093000", "SUMMARY:Stand-up\\, team", "BEGIN:VALARM", "TRIGGER:-PT10M", "ACTION:DISPLAY", "END:VALARM",
    "ATTENDEE;CN=Someone:mailto:someone@elsewhere.test", "END:VEVENT",
    "BEGIN:VEVENT", "UID:standup@example.com", "RECURRENCE-ID;TZID=Europe/Berlin:20261026T093000", "DTSTART;TZID=Europe/Berlin:20261026T110000", "DTEND;TZID=Europe/Berlin:20261026T111500", "SUMMARY:Stand-up (late)", "END:VEVENT",
    "BEGIN:VEVENT", "UID:launch@example.com", "DTSTART:20261028T160000Z", "DURATION:PT1H", "SUMMARY:Launch", "END:VEVENT",
    "BEGIN:VEVENT", "UID:holiday@example.com", "DTSTART;VALUE=DATE:20261026", "SUMMARY:Holiday", "TRANSP:TRANSPARENT", "END:VEVENT",
    "BEGIN:VEVENT", "UID:mars@example.com", "DTSTART;TZID=Mars/Base:20261026T090000", "SUMMARY:Elsewhere", "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const imported = await call<{ created: string[]; updated: string[]; lost: { uid: string; lost: string[] }[]; skipped: { uid?: string; reason: string }[] }>("calendar.event.import", { ics }, ada);
  assert.equal(imported.created.length, 4);
  assert.deepEqual(imported.lost, [{ uid: "standup@example.com", lost: ["VALARM", "ATTENDEE"] }]);
  assert.deepEqual(imported.skipped.map((entry) => entry.uid), ["mars@example.com"]);
  const week = await call<CalendarEvent[]>("calendar.event.list", { from: "2026-10-19T00:00:00Z", to: "2026-10-31T00:00:00Z", timeZone: "Europe/Berlin" }, ada);
  assert.deepEqual(week.map((event) => [event.title, event.start, event.timeZone ?? "", event.startInstant ?? ""]), [
    ["Stand-up, team", "2026-10-19T09:30:00", "Europe/Berlin", "2026-10-19T07:30:00.000Z"],
    ["Holiday", "2026-10-26", "", ""],
    ["Stand-up (late)", "2026-10-26T11:00:00", "Europe/Berlin", "2026-10-26T10:00:00.000Z"],
    ["Stand-up, team", "2026-10-28T09:30:00", "Europe/Berlin", "2026-10-28T08:30:00.000Z"],
    ["Launch", "2026-10-28T16:00:00", "UTC", "2026-10-28T16:00:00.000Z"],
  ], "the 21st is taken out, the 26th changed on its own, and after the change of time nine thirty is still nine thirty in Berlin");
  const again = await call<{ created: string[]; updated: string[] }>("calendar.event.import", { ics }, ada);
  assert.deepEqual([again.created.length, again.updated.length], [0, 4], "importing again changes and adds nothing");
});

test("GAT-16 a weekly meeting at nine in New York keeps nine across the change, and occurrences are changed one by one, onwards or all", async (context) => {
  const { call } = await start(context);
  const ada = person("ada", "America/New_York");
  const series = await call<CalendarEvent>("calendar.event.create", { title: "Weekly", start: "2026-10-19T09:00", end: "2026-10-19T09:30", recurrence: { rule: "FREQ=WEEKLY;BYDAY=MO;COUNT=6" } }, ada);
  const window = { from: "2026-10-18T00:00:00Z", to: "2026-12-01T00:00:00Z" };
  const list = async () => (await call<CalendarEvent[]>("calendar.event.list", window, ada)).map((event) => [event.id, event.start, event.startInstant, event.title]);
  const before = await list();
  assert.deepEqual(before.map(([, start, instant]) => [start, instant]), [
    ["2026-10-19T09:00:00", "2026-10-19T13:00:00.000Z"], ["2026-10-26T09:00:00", "2026-10-26T13:00:00.000Z"], ["2026-11-02T09:00:00", "2026-11-02T14:00:00.000Z"],
    ["2026-11-09T09:00:00", "2026-11-09T14:00:00.000Z"], ["2026-11-16T09:00:00", "2026-11-16T14:00:00.000Z"], ["2026-11-23T09:00:00", "2026-11-23T14:00:00.000Z"],
  ]);
  assert.equal(before[2][0], `${series.id}_20261102T090000`, "an occurrence's id is its series and its local start");
  // One occurrence moved on its own; its id stays, and so do the others.
  const one = await call<CalendarEvent>("calendar.event.update", { id: before[2][0], scope: "this", start: "2026-11-02T10:00", end: "2026-11-02T10:30" }, ada);
  assert.equal(one.id, before[2][0]);
  assert.equal(one.recurrenceId, "2026-11-02T09:00:00");
  // Changing the zone of the series keeps every id and makes no second occurrence.
  await call("calendar.event.update", { id: series.id, scope: "all", timeZone: "America/Chicago" }, ada);
  const moved = await list();
  assert.deepEqual(moved.map(([id]) => id), before.map(([id]) => id));
  assert.equal(moved[0][2], "2026-10-19T14:00:00.000Z");
  await call("calendar.event.update", { id: series.id, scope: "all", timeZone: "America/New_York" }, ada);
  // One taken out; then from the 16th on, a new time: the series ends before it and a new one carries the rest of the count.
  await call("calendar.event.delete", { id: before[3][0], scope: "this" }, ada);
  const onwards = await call<CalendarEvent>("calendar.event.update", { id: before[4][0], scope: "following", start: "2026-11-16T15:00", end: "2026-11-16T15:30", title: "Weekly, later" }, ada);
  assert.notEqual(onwards.id, series.id);
  assert.equal(onwards.recurrence?.rule, "FREQ=WEEKLY;COUNT=2;BYDAY=MO");
  const after = await list();
  assert.deepEqual(after.map(([, start, , title]) => [start, title]), [
    ["2026-10-19T09:00:00", "Weekly"], ["2026-10-26T09:00:00", "Weekly"], ["2026-11-02T10:00:00", "Weekly"],
    ["2026-11-16T15:00:00", "Weekly, later"], ["2026-11-23T15:00:00", "Weekly, later"],
  ]);
  const ended = await call<CalendarEvent>("calendar.event.get", { id: series.id }, ada);
  assert.match(ended.recurrence!.rule, /UNTIL=20261116T135959Z/);
  assert.equal((await refusal(call("calendar.event.get", { id: `${series.id}_20261103T090000` }, ada))).code, "not_found", "a start the rule does not have is no occurrence");
});

test("GAT-17 business calendars keep versions, working-day deadlines name theirs, and a new version lists what it would change", async (context) => {
  const { call } = await start(context);
  // Administration goes over HTTP: it reaches MCP only where an organization opens it.
  const admin = person("hedy", "Asia/Shanghai", "admin", "http");
  const ada = person("ada", "Asia/Shanghai", "member", "http");
  const calendar = {
    id: "acme-shanghai", name: "Acme Shanghai", timeZone: "Asia/Shanghai", weekdays: [1, 2, 3, 4, 5], hours: [{ start: "09:00", end: "18:00" }],
    holidays: [{ date: "2026-10-01", name: "National Day", source: "provider" }, { date: "2026-10-02", name: "National Day", source: "provider" }],
    workdays: [{ date: "2026-09-27", name: "Shifted working day" }], source: { provider: "manual" },
  };
  assert.equal((await refusal(call("calendar.business.save", { ...calendar, expectedVersion: 0 }, ada))).code, "forbidden");
  const first = await call<BusinessCalendar>("calendar.business.save", { ...calendar, expectedVersion: 0 }, admin);
  assert.equal(first.version, 1);
  const deadline = await call<WorkingDayDeadline>("calendar.workday.add", { from: "2026-09-25", days: 3, calendar: "acme-shanghai" }, ada);
  assert.deepEqual(deadline, { from: "2026-09-25", days: 3, calendar: { id: "acme-shanghai", version: 1 }, date: "2026-09-29" });
  const second = await call<BusinessCalendar>("calendar.business.save", { ...calendar, holidays: [...calendar.holidays, { date: "2026-09-29", name: "Company day" }], workdays: [], expectedVersion: 1 }, admin);
  assert.equal(second.version, 2);
  assert.equal((await refusal(call("calendar.business.save", { ...calendar, expectedVersion: 1 }, admin))).code, "conflict");
  const effects = await call<DeadlineEffect[]>("calendar.workday.effects", { calendar: "acme-shanghai", deadlines: [deadline] }, ada);
  assert.deepEqual(effects.map((effect) => [effect.deadline.date, effect.recalculated.date, effect.recalculated.calendar.version, effect.changed]), [["2026-09-29", "2026-10-05", 2, true]]);
  assert.equal((await call<WorkingDayDeadline>("calendar.workday.add", { from: "2026-09-25", days: 3, calendar: "acme-shanghai", version: 1 }, ada)).date, "2026-09-29", "the old version still answers as it did");
  assert.equal((await refusal(call("calendar.business.save", { ...calendar, id: "x", weekdays: [], expectedVersion: 0 }, admin))).code, "invalid_input");
  assert.deepEqual((await call<BusinessCalendar[]>("calendar.business.list", {}, ada)).map((entry) => [entry.id, entry.version]), [["acme-shanghai", 2]]);
});

test("GAT-18 new time zone rules move future instants of timed events and leave past ones, and are told", async (context) => {
  const { call, repository } = await start(context);
  const ada = person("ada", "America/New_York", "owner", "http");
  const future = await call<CalendarEvent>("calendar.event.create", { title: "Future", start: "2026-12-07T09:00" }, ada);
  const past = await call<CalendarEvent>("calendar.event.create", { title: "Past", start: "2026-01-05T09:00" }, ada);
  // As if both were worked out on older rules, which put New York an hour elsewhere.
  const age = async (stored: CalendarRepository, id: string, start: string, end: string) => {
    const event = (await stored.event("default", id))!;
    await stored.putEvent({ ...event, timeZoneRules: "2020a", startInstant: start, endInstant: end });
  };
  await age(repository, future.id, "2026-12-07T13:00:00.000Z", "2026-12-07T14:00:00.000Z");
  await age(repository, past.id, "2026-01-05T13:00:00.000Z", "2026-01-05T14:00:00.000Z");
  const applied = await call<{ rules: string; changed: { event: string; before?: string; after?: string }[] }>("calendar.zonerules.apply", {}, ada);
  assert.deepEqual(applied.changed, [{ event: future.id, before: "2026-12-07T13:00:00.000Z", after: "2026-12-07T14:00:00.000Z" }]);
  assert.equal((await repository.event("default", past.id))?.startInstant, "2026-01-05T13:00:00.000Z", "a past instant stays what it was");
  assert.equal((await repository.event("default", past.id))?.timeZoneRules, "2020a", "and so does the record of what it was worked out with");
  assert.equal((await repository.event("default", future.id))?.timeZoneRules, applied.rules);
  assert.deepEqual((await call<{ changed: unknown[] }>("calendar.zonerules.apply", {}, ada)).changed, [], "applying again changes nothing");
  assert.equal((await refusal(call("calendar.zonerules.apply", {}, person("bob", "UTC", "member", "http")))).code, "forbidden");
  const zones = await call<{ zones: string[]; environment: { implementation: string; zones: number }; rules: string }>("calendar.zone.list", {}, ada);
  assert.ok(zones.zones.includes("Asia/Tokyo") && zones.zones.includes("UTC"));
  assert.equal(zones.rules, applied.rules);
  assert.equal((await refusal(call("calendar.event.create", { title: "Nowhere", start: "2026-12-07T09:00", timeZone: "Mars/Base" }, ada))).code, "unsupported", "nothing is worked out in a zone the runtime does not know");
});

test("guests come from the organization, answer for themselves, and see the event in their own first calendar", async (context) => {
  const { call } = await start(context);
  const ada = person("ada", "Europe/London");
  const grace = person("grace", "Asia/Tokyo");
  const meeting = await call<CalendarEvent>("calendar.event.create", {
    title: "Review", start: "2026-11-20T09:00", attendees: ["grace"], attachments: [{ type: "drive.file", id: "file-1", name: "Plan" }], visibility: "private",
  }, ada);
  assert.deepEqual(meeting.attendees.map((attendee) => [attendee.id, attendee.response, attendee.organizer ?? false]), [["ada", "accepted", true], ["grace", "needsAction", false]]);
  const invited = await call<CalendarEvent[]>("calendar.event.list", { from: "2026-11-20T00:00:00Z", to: "2026-11-21T00:00:00Z" }, grace);
  assert.deepEqual(invited.map((event) => [event.title, event.myResponse, event.canEdit, event.restricted ?? false]), [["Review", "needsAction", false, false]]);
  assert.equal((await refusal(call("calendar.event.update", { id: meeting.id, title: "Mine" }, grace))).code, "forbidden");
  const answered = await call<CalendarEvent>("calendar.event.respond", { id: meeting.id, response: "declined" }, grace);
  assert.equal(answered.myResponse, "declined");
  const [busy] = await call<FreeBusy[]>("calendar.freebusy.query", { people: ["grace"], from: "2026-11-20T00:00:00Z", to: "2026-11-21T00:00:00Z" }, ada);
  assert.deepEqual(busy.busy, [], "a declined invitation does not make its guest busy");
  assert.equal((await refusal(call("calendar.event.respond", { id: meeting.id, response: "accepted" }, person("bob")))).code, "forbidden");
});
