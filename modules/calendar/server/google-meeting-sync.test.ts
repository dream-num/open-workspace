import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { createTimeService } from "@open-workspace/intl/time";
import { memoryCalendarCoexistence } from "./coexistence-memory.ts";
import { googleRecurrence, googleRecurrenceLines } from "./google-event-format.ts";
import { syncGoogleMeetings } from "./google-meeting-sync.ts";
import { memoryCalendar } from "./memory.ts";
import type { GoogleMeeting, GoogleMeetingTransport } from "./providers/google-meetings.ts";
import type { CalendarRecord } from "./repository.ts";

const caller: ExecutionContext = { workspace: "test", actor: { kind: "person", id: "member", name: "Member" }, channel: "automation", scopes: ["read", "write"], requestId: "sync" };
const time = createTimeService();
const series: GoogleMeeting = { id: "weekly", etag: "one", organizer: { self: true }, summary: "Review",
  recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"], start: { dateTime: "2026-12-01T01:00:00Z", timeZone: "Asia/Tokyo" },
  end: { dateTime: "2026-12-01T01:30:00Z", timeZone: "Asia/Tokyo" }, hangoutLink: "https://meet.google.com/test",
  attendees: [{ email: "guest@example.test", responseStatus: "accepted" }] };

async function fixture() {
  const calendars = memoryCalendar(), links = memoryCalendarCoexistence();
  const mirror: CalendarRecord = { workspace: "test", id: "mirror", name: "Private", owner: "member", primary: false, color: "#123456",
    version: 1, createdAt: 1, updatedAt: 1, organization: "none", googleSync: { enabled: true, accountId: "account", label: "selected" } };
  await calendars.putCalendar(mirror);
  const removed: string[] = [];
  let delta: GoogleMeeting[] = [];
  const unexpected = async (): Promise<never> => { throw Error("unexpected provider operation"); };
  const transport: GoogleMeetingTransport = { calendars: unexpected, changes: async () => ({ items: delta, nextSyncToken: "next", timeZone: "Asia/Tokyo" }),
    get: unexpected, instance: unexpected, create: unexpected, patch: unexpected, cancel: async (_, id) => { removed.push(id); } };
  async function sync(items: GoogleMeeting[], permitted = async () => {}) {
    delta = items;
    return syncGoogleMeetings({ caller, calendar: (await calendars.calendar("test", "mirror"))!, calendars, links, time, transport,
      provider: { workspace: "test", userId: "member", accountLabel: "selected" }, people: async () => [], permitted });
  }
  async function records() { return calendars.events("test", ["mirror"], Date.UTC(2026, 0), Date.UTC(2027, 0)); }
  return { calendars, links, removed, sync, records };
}

test("a private meeting keeps its join URL, series and per-occurrence replies when Google replays a delta", async () => {
  const f = await fixture();
  const moved = { ...series, id: "exception", etag: "two", recurringEventId: series.id, originalStartTime: series.start,
    start: { dateTime: "2026-12-01T02:00:00Z" }, end: { dateTime: "2026-12-01T02:30:00Z" }, attendees: [{ email: "guest@example.test", responseStatus: "declined" }] };
  assert.equal(await f.sync([moved, series]), 2);
  const [record] = await f.records();
  assert.equal(record.visibility, "private");
  assert.equal(record.googleMeeting?.joinUrl, series.hangoutLink);
  assert.equal(record.series.overrides?.[0].recurrenceId, "2026-12-01T10:00:00");
  assert.deepEqual(record.responses?.map(r => [r.response, Boolean(r.recurrenceId)]), [["accepted", false], ["declined", true]]);
  assert.equal(await f.sync([series, moved]), 0);
  await f.sync([{ id: series.id, etag: "three", status: "cancelled" }]);
  assert.equal((await f.records()).length, 0);
});

test("a missing local row alone cannot cancel a Google meeting, and revocation stops a requested cancellation", async () => {
  const f = await fixture();
  await f.sync([series]);
  const [record] = await f.records();
  await f.calendars.removeEvent("test", record.id);
  await f.sync([]);
  assert.deepEqual(f.removed, []);
  const [link] = await f.links.googleEventLinks("test", "account");
  await f.links.putGoogleEventLink({ ...link, cancelRequested: true });
  await assert.rejects(f.sync([], async () => { throw Error("revoked"); }), /revoked/);
  assert.deepEqual(f.removed, []);
  await f.sync([]);
  await f.sync([]);
  assert.deepEqual(f.removed, [series.id]);
});

test("all-day recurrence includes added and excluded dates across a Google round trip", () => {
  const when = { kind: "allDay", start: "2026-12-01", end: "2026-12-02" } as const;
  const recurrence = ["RRULE:FREQ=WEEKLY;COUNT=4", "EXDATE;VALUE=DATE:20261208", "RDATE;VALUE=DATE:20261209"];
  const imported = googleRecurrence(time, { ...series, recurrence }, when);
  assert.deepEqual(imported.exdates, ["2026-12-08"]);
  assert.deepEqual(googleRecurrenceLines({ uid: "weekly", time: when, ...imported }), recurrence);
});
