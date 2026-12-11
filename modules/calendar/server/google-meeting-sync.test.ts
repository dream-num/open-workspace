import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { createTimeService } from "@open-workspace/intl/time";
import { memoryCalendarCoexistence } from "./coexistence-memory.ts";
import { googleRecurrence, googleRecurrenceLines } from "./google-event-format.ts";
import { syncGoogleMeetings } from "./google-meeting-sync.ts";
import { memoryCalendar } from "./memory.ts";
import type { GoogleChange, GoogleMeeting, GoogleMeetingTransport } from "./providers/google-meetings.ts";
import type { CalendarRecord } from "./repository.ts";

const caller: ExecutionContext = { workspace: "test", actor: { kind: "person", id: "member", name: "Member" }, channel: "automation", scopes: ["read", "write"], requestId: "sync" };
const time = createTimeService();
const series: GoogleMeeting = { id: "weekly", etag: "one", organizer: { self: true }, summary: "Review",
  recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"], start: { dateTime: "2026-12-01T01:00:00Z", timeZone: "Asia/Tokyo" },
  end: { dateTime: "2026-12-01T01:30:00Z", timeZone: "Asia/Tokyo" }, hangoutLink: "https://meet.google.com/test",
  attendees: [{ email: "guest@example.test", responseStatus: "accepted" }] };

async function fixture(people = async (_ids: string[]): Promise<{ id: string; email?: string }[]> => []) {
  const calendars = memoryCalendar(), links = memoryCalendarCoexistence();
  const mirror: CalendarRecord = { workspace: "test", id: "mirror", name: "Private", owner: "member", primary: false, color: "#123456",
    version: 1, createdAt: 1, updatedAt: 1, organization: "none", googleSync: { enabled: true, accountId: "account", label: "selected" } };
  await calendars.putCalendar(mirror);
  const removed: string[] = [];
  let delta: GoogleChange[] = [];
  const unexpected = async (): Promise<never> => { throw Error("unexpected provider operation"); };
  const transport: GoogleMeetingTransport = { calendars: unexpected, changes: async () => ({ items: delta, nextSyncToken: "next", timeZone: "Asia/Tokyo" }),
    get: unexpected, instance: unexpected, create: unexpected, patch: unexpected, cancel: async (_, id) => { removed.push(id); } };
  async function sync(items: GoogleChange[], permitted = async () => {}) {
    delta = items;
    return syncGoogleMeetings({ caller, calendar: (await calendars.calendar("test", "mirror"))!, calendars, links, time, transport,
      provider: { workspace: "test", userId: "member", accountLabel: "selected" }, people, permitted });
  }
  async function records() { return calendars.events("test", ["mirror"], Date.UTC(2026, 0), Date.UTC(2027, 0)); }
  return { calendars, links, removed, sync, records, transport };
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

test("revocation while preparing a master edit or invitation prevents the Google write", async () => {
  let enabled = true;
  const permitted = async () => { if (!enabled) throw Error("revoked"); };
  const f = await fixture(async ids => {
    if (!ids.includes("invitee")) return [];
    enabled = false;
    return [{ id: "invitee", email: "invitee@example.test" }];
  });
  await f.sync([series]);
  const [record] = await f.records();
  await f.calendars.putEvent({ ...record, title: "Changed", version: record.version + 1 });
  let read = false;
  f.transport.get = async () => { read = true; enabled = false; return series; };
  await assert.rejects(f.sync([], permitted), /revoked/);
  assert.equal(read, true);

  enabled = true;
  await f.calendars.putEvent(record);
  await f.calendars.putEvent({ ...record, id: "local-invitation", attendees: ["invitee"], googleMeeting: undefined });
  await assert.rejects(f.sync([], permitted), /revoked/);
});

test("all-day recurrence includes added and excluded dates across a Google round trip", () => {
  const when = { kind: "allDay", start: "2026-12-01", end: "2026-12-02" } as const;
  const recurrence = ["RRULE:FREQ=WEEKLY;COUNT=4", "EXDATE;VALUE=DATE:20261208", "RDATE;VALUE=DATE:20261209"];
  const imported = googleRecurrence(time, { ...series, recurrence }, when);
  assert.deepEqual(imported.exdates, ["2026-12-08"]);
  assert.deepEqual(googleRecurrenceLines({ uid: "weekly", time: when, ...imported }), recurrence);
});

test("a sparse Google cancellation with no ETag removes exactly its original occurrence once", async () => {
  const f = await fixture();
  const tombstone: GoogleChange = { id: "gone", status: "cancelled", recurringEventId: series.id, originalStartTime: series.start };
  assert.equal(await f.sync([series, tombstone]), 2);
  assert.deepEqual((await f.records())[0].series.overrides, [{ recurrenceId: "2026-12-01T10:00:00", cancelled: true }]);
  assert.equal(await f.sync([tombstone]), 0);
});

test("partial Google rosters survive an unrelated edit without a guest replacement", async () => {
  const f = await fixture();
  await f.sync([series]);
  const partial: GoogleMeeting = { ...series, etag: "partial", attendees: [], attendeesOmitted: true };
  await f.sync([partial]);
  const [record] = await f.records();
  assert.equal(record.attendees.length, 1);
  await f.calendars.putEvent({ ...record, description: "Revised agenda", version: record.version + 1 });
  f.transport.get = async () => partial;
  f.transport.patch = async (_, __, ___, fields) => {
    assert.deepEqual(fields, { description: "Revised agenda" });
    return { ...partial, ...fields, etag: "edited" };
  };
  await f.sync([]);
  assert.equal((await f.records())[0].googleMeeting?.guests.length, 1);
});

test("a partial occurrence roster preserves other replies until Google supplies a complete roster", async () => {
  const f = await fixture();
  const guest = { email: "guest@example.test", responseStatus: "declined" };
  const other = { email: "other@example.test", responseStatus: "accepted" };
  const instance = { ...series, id: "first", recurringEventId: series.id, originalStartTime: series.start, attendees: [guest, other] };
  await f.sync([series, instance]);
  const changed = { ...instance, etag: "partial", attendeesOmitted: true, attendees: [{ ...guest, responseStatus: "tentative" }] };
  await f.sync([changed]);
  const [saved] = await f.records();
  const replies = saved.responses?.filter(r => r.recurrenceId).map(r => [r.person, r.response]).sort();
  assert.deepEqual(replies, [["google-guest:guest@example.test", "tentative"], ["google-guest:other@example.test", "accepted"]]);
  assert.equal(await f.sync([changed]), 0);
  await f.sync([{ ...instance, etag: "complete", attendees: [{ ...guest, responseStatus: "needsAction" }] }]);
  assert.equal((await f.records())[0].responses?.filter(r => r.recurrenceId).length, 0);
});

test("replaying the first of two moved occurrences resumes the second after a remote failure", async () => {
  const f = await fixture(async ids => ids.includes("member-guest") ? [{ id: "member-guest", email: "guest@example.test" }] : []);
  await f.sync([series]);
  const [record] = await f.records();
  const rids = ["2026-12-01T10:00:00", "2026-12-08T10:00:00"];
  await f.calendars.putEvent({ ...record, attendees: ["member-guest"], responses: record.responses?.map(r => ({ ...r, person: "member-guest" })), version: record.version + 1, series: { ...record.series,
    overrides: rids.map(rid => ({ recurrenceId: rid, time: { kind: "instant", start: rid.slice(0, 10) + "T02:00:00Z", end: rid.slice(0, 10) + "T02:30:00Z" } })) } });
  const instances: GoogleMeeting[] = rids.map((rid, i) => ({ ...series, id: "instance-" + i, etag: "old", recurringEventId: series.id,
    originalStartTime: { dateTime: rid.slice(0, 10) + "T01:00:00Z" }, start: { dateTime: rid.slice(0, 10) + "T01:00:00Z" }, end: { dateTime: rid.slice(0, 10) + "T01:30:00Z" } }));
  f.transport.get = async () => series;
  f.transport.instance = async (_, __, rid) => ({ items: instances.filter(item => Date.parse(item.originalStartTime!.dateTime!) === Date.parse(rid)) });
  const written: string[] = [];
  let unavailable = true;
  f.transport.patch = async (_, id, __, fields) => {
    if (id === instances[1].id && unavailable) throw Error("temporary failure");
    const pos = instances.findIndex(item => item.id === id);
    assert.ok(pos >= 0);
    written.push(id);
    return instances[pos] = { ...instances[pos], ...fields, etag: "new" };
  };
  await assert.rejects(f.sync([]), /temporary failure/);
  unavailable = false;
  await f.sync([instances[0]]);
  assert.deepEqual(written, ["instance-0", "instance-1"]);
  const [saved] = await f.records();
  assert.equal(saved.responses?.find(r => r.recurrenceId === rids[0])?.person, "member-guest");
});
