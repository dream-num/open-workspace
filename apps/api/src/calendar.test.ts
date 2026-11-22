import assert from "node:assert/strict";
import { test } from "node:test";
import { routes } from "@open-workspace/core/api";
import type { FileView } from "@open-workspace/core/files";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * The calendar with the whole server around it (L1): sharing decided by the authorization service, guests from the
 * organization, and every capability over HTTP and MCP from one implementation.
 */

// The shapes the calendar answers with (modules/calendar/contracts), as far as these tests read them.
interface CalendarSummary { id: string; access: string; organizationAccess: string }
interface CalendarEvent {
  id: string; title: string; location?: string; allDay: boolean; start: string; end: string; timeZone?: string; startInstant?: string; endInstant?: string;
  attachments: { name: string }[]; canEdit: boolean; restricted?: true;
}
interface FreeBusy { person: { id: string; name: string }; visible: boolean; busy: { start: string; end: string }[] }
interface CalendarShare { subject: { kind: string; id: string; name?: string }; access: string }

const week = { from: "2026-11-16T00:00:00Z", to: "2026-11-23T00:00:00Z" };

test("AT-36 a calendar shown only as free and busy leaks no details, and an invitation gives no access to the file it names", async (context) => {
  const { call, capability, mcp, person } = await accountsServer(context);
  const ada = await person("ada", "member");
  const bob = await person("bob", "member");
  const grace = await person("grace", "member");
  const as = async <T>(id: string, input: object, who: Headers) => {
    const answer = await capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const [primary] = await as<CalendarSummary[]>("calendar.calendar.list", {}, ada);
  assert.equal(primary.organizationAccess, "freeBusy", "members see when a new calendar is busy, as in Google Workspace");
  const plan = (await call("POST", routes.files, { kind: "doc", name: "Merger plan", parentId: null }, ada)).body as FileView;
  const secret = await as<CalendarEvent>("calendar.event.create", {
    title: "Merger talks", location: "Board room", description: "Confidential", start: "2026-11-20T14:00", end: "2026-11-20T15:30", timeZone: "Europe/London",
    attendees: ["grace"], attachments: [{ type: "drive.file", id: plan.id, name: plan.name }],
  }, ada);

  // Bob may see when Ada is busy and nothing else, by every way in.
  const listed = await capability("calendar.event.list", { ...week, calendars: [primary.id] }, bob);
  assert.equal(listed.status, 403);
  assert.equal((await capability("calendar.event.get", { id: secret.id }, bob)).status, 403);
  assert.equal((await capability("calendar.event.export", { calendar: primary.id }, bob)).status, 403);
  const tool = await mcp("tools/call", { name: "calendar_event_list", arguments: { ...week, calendars: [primary.id] } }, bob);
  assert.equal(tool.body.result.isError, true);
  assert.equal(JSON.stringify(tool.body).includes("Merger"), false);
  const [busy] = await as<FreeBusy[]>("calendar.freebusy.query", { people: ["ada"], from: "2026-11-20T00:00:00Z", to: "2026-11-21T00:00:00Z" }, bob);
  assert.deepEqual(busy, { person: { id: "ada", name: "ada" }, visible: true, busy: [{ start: "2026-11-20T14:00:00.000Z", end: "2026-11-20T15:30:00.000Z" }] });
  const overMcp = await mcp("tools/call", { name: "calendar_freebusy_query", arguments: { people: ["ada"], from: "2026-11-20T00:00:00Z", to: "2026-11-21T00:00:00Z" } }, bob);
  for (const word of ["Merger", "Board", "Confidential", "grace", plan.id]) assert.equal(JSON.stringify(overMcp.body).includes(word), false, word);
  const added = await as<CalendarSummary>("calendar.list.add", { person: "ada" }, bob);
  assert.equal(added.access, "freeBusy");

  // Grace is invited: she sees the event and the name of the file, and still cannot open the file.
  const invited = await as<CalendarEvent>("calendar.event.get", { id: secret.id }, grace);
  assert.deepEqual([invited.title, invited.attachments.map((file) => file.name), invited.canEdit], ["Merger talks", ["Merger plan"], false]);
  assert.equal((await call("GET", routes.file(plan.id), undefined, grace)).status, 404);
  assert.equal((await capability("drive.file.read", { id: plan.id }, grace)).status, 404);

  // Shared with Bob to see details, the same calls answer; taken back to free and busy, they stop again.
  const shared = await as<CalendarShare[]>("calendar.calendar.share", { id: primary.id, subject: { kind: "user", id: "bob" }, access: "details" }, ada);
  assert.deepEqual(shared, [{ subject: { kind: "user", id: "bob", name: "bob" }, access: "details" }]);
  const seen = await as<CalendarEvent[]>("calendar.event.list", { ...week, calendars: [primary.id] }, bob);
  assert.deepEqual(seen.map((event) => [event.title, event.canEdit]), [["Merger talks", false]]);
  assert.equal((await capability("calendar.event.update", { id: secret.id, title: "Mine" }, bob)).status, 403);
  // Details or not, Bob still cannot open the attached file.
  assert.equal((await call("GET", routes.file(plan.id), undefined, bob)).status, 404);
  const hidden = await as<CalendarEvent>("calendar.event.create", { title: "Doctor", start: "2026-11-19T10:00", timeZone: "Europe/London", visibility: "private" }, ada);
  const restricted = (await as<CalendarEvent[]>("calendar.event.list", { ...week, calendars: [primary.id] }, bob)).find((event) => event.id === hidden.id)!;
  assert.deepEqual([restricted.title, restricted.restricted], ["", true], "a private event shows that the time is taken, nothing more");
  await as("calendar.calendar.share", { id: primary.id, subject: { kind: "user", id: "bob" }, access: "freeBusy" }, ada);
  assert.equal((await capability("calendar.event.list", { ...week, calendars: [primary.id] }, bob)).status, 403);
  await as("calendar.calendar.share", { id: primary.id, subject: { kind: "user", id: "bob" }, access: "edit" }, ada);
  const changed = await as<CalendarEvent>("calendar.event.update", { id: secret.id, location: "Room 2" }, bob);
  assert.equal(changed.location, "Room 2");
  assert.equal((await capability("calendar.calendar.share", { id: primary.id, subject: { kind: "user", id: "grace" }, access: "details" }, bob)).status, 403, "making changes is not sharing");

  // With nothing for the organization, someone not shared with does not see when Ada is busy.
  await as("calendar.calendar.update", { id: primary.id, organizationAccess: "none" }, ada);
  const [nothing] = await as<FreeBusy[]>("calendar.freebusy.query", { people: ["ada"], from: "2026-11-20T00:00:00Z", to: "2026-11-21T00:00:00Z" }, grace);
  assert.deepEqual([nothing.visible, nothing.busy], [false, []]);
});

test("GAT-13 instants, dates and local times keep their types and values over HTTP and MCP, and display strings are refused", async (context) => {
  const { capability, mcp, person } = await accountsServer(context);
  const ada = await person("ada", "member");
  const made = await capability("calendar.event.create", { title: "Standup", start: "2026-11-20T09:00", end: "2026-11-20T09:15", timeZone: "Asia/Tokyo" }, ada);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const day = await capability("calendar.event.create", { title: "Holiday", start: "2026-11-23", end: "2026-11-24" }, ada);
  const overMcp = await mcp("tools/call", { name: "calendar_event_get", arguments: { id: made.body.id } }, ada);
  const read = JSON.parse(overMcp.body.result.content[0].text) as CalendarEvent;
  for (const event of [made.body as CalendarEvent, read]) {
    assert.deepEqual([event.start, event.end, event.timeZone, event.startInstant, event.endInstant], ["2026-11-20T09:00:00", "2026-11-20T09:15:00", "Asia/Tokyo", "2026-11-20T00:00:00.000Z", "2026-11-20T00:15:00.000Z"]);
  }
  const holiday = JSON.parse((await mcp("tools/call", { name: "calendar_event_get", arguments: { id: day.body.id } }, ada)).body.result.content[0].text) as CalendarEvent;
  assert.deepEqual([holiday.allDay, holiday.start, holiday.end, holiday.startInstant], [true, "2026-11-23", "2026-11-24", undefined]);
  // What a person reads on a screen is not a value: it is refused, never guessed.
  for (const start of ["11/20/2026 9:00 AM", "20.11.2026 09:00", "2026-11-20T09:00+09:00", "Friday"]) {
    assert.equal((await capability("calendar.event.create", { title: "Guess", start }, ada)).status, 400, start);
  }
  assert.equal((await capability("calendar.event.list", { from: "2026-11-20", to: "2026-11-21" }, ada)).status, 400, "a window is instants in UTC");
  const resolved = await mcp("tools/call", { name: "calendar_time_resolve", arguments: { local: "2026-03-29T02:30", timeZone: "Europe/Berlin" } }, ada);
  assert.equal(JSON.parse(resolved.body.result.content[0].text).kind, "skipped");
});
