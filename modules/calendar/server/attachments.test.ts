import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { createTimeService } from "@open-workspace/intl/time";
import type { EventSeries } from "@open-workspace/intl/recurrence";
import { originEvents } from "./attachments.ts";
import { memoryCalendar } from "./memory.ts";
import type { CalendarRecord, EventRecord } from "./repository.ts";
import { seriesBounds } from "./service.ts";

/* Attaching a meeting's recording to the events the meeting is held at (R5; CALL_EVENTS). */

const as = (id: string): ExecutionContext => ({ workspace: "default", actor: { id, name: id, kind: "person" }, scopes: ["read", "write"], channel: "automation", requestId: randomUUID() });
const calendar = (id: string, owner: string): CalendarRecord =>
  ({ id, workspace: "default", owner, name: id, color: "#039be5", primary: id.startsWith("primary"), organization: "freeBusy", version: 1, createdAt: 1, updatedAt: 1 });
const meeting = { type: "meet.meeting", id: "m1" };
const file = { type: "drive.file", id: "rec-1" };
function event(id: string, calendarId: string, series: EventSeries, change: Partial<EventRecord> = {}): EventRecord {
  return { id, workspace: "default", calendar: calendarId, series, ...seriesBounds(series), title: id, attendees: ["bob", "cho"], attachments: [meeting], busy: true,
    visibility: "default", version: 1, createdBy: "ada", createdAt: 1, updatedAt: 1, ...change };
}
const weekly: EventSeries = { uid: "weekly", time: { kind: "instant", start: "2026-11-02T09:00:00Z", end: "2026-11-02T10:00:00Z" }, recurrence: "FREQ=WEEKLY" };
const at = Date.parse("2026-11-23T09:20:00Z");

async function setUp() {
  const repository = memoryCalendar();
  await repository.putCalendar(calendar("primary:ada", "ada"));
  await repository.putCalendar(calendar("primary:bob", "bob"));
  const published: { type: string; data: unknown }[] = [];
  const events = { async publish(_context: ExecutionContext, type: string, data: unknown) { published.push({ type, data }); } } as never;
  const attachments = originEvents({ repository, events, time: createTimeService(), now: () => 5000 });
  return { repository, published, attachments };
}

test("a recording is attached to the organizer's event that holds the meeting, at the occurrence under way, once", async () => {
  const { repository, published, attachments } = await setUp();
  await repository.putEvent(event("review", "primary:ada", weekly));
  // Not this meeting's, not under way then, and someone else's calendar: none of them gets it.
  await repository.putEvent(event("other", "primary:ada", weekly, { attachments: [{ type: "meet.meeting", id: "m2" }] }));
  await repository.putEvent(event("later", "primary:ada", { uid: "later", time: { kind: "instant", start: "2026-11-23T11:00:00Z", end: "2026-11-23T12:00:00Z" } }));
  await repository.putEvent(event("bobs", "primary:bob", weekly));

  const first = await attachments.attach(as("ada"), { origin: meeting, at, file });
  assert.deepEqual(first, [{ calendar: "primary:ada", event: "review", attendees: ["bob", "cho"] }]);
  const kept = await repository.event("default", "review");
  assert.deepEqual([kept?.attachments, kept?.version, kept?.updatedAt], [[meeting, file], 2, 5000]);
  assert.deepEqual(published, [{ type: "calendar.event.updated", data: { calendar: "primary:ada", event: "review", version: 2, scope: "all", fields: ["attachments"] } }]);
  for (const id of ["other", "later", "bobs"]) assert.deepEqual((await repository.event("default", id))?.attachments.length, 1, id);

  // Asked again, as a retried task asks, nothing is added twice and the same event is answered.
  assert.deepEqual(await attachments.attach(as("ada"), { origin: meeting, at, file }), first);
  assert.equal((await repository.event("default", "review"))?.version, 2);
  assert.equal(published.length, 1);
});

test("outside every occurrence, or for someone with no calendar, nothing is attached", async () => {
  const { repository, attachments } = await setUp();
  await repository.putEvent(event("review", "primary:ada", weekly));
  assert.deepEqual(await attachments.attach(as("ada"), { origin: meeting, at: at + 3_600_000, file }), []);
  assert.deepEqual(await attachments.attach(as("dee"), { origin: meeting, at, file }), []);
  assert.equal((await repository.event("default", "review"))?.version, 1);
});

test("originEvents.agenda skips private calendar events so private descriptions and agendas never leak", async () => {
  const { repository, attachments } = await setUp();
  await repository.putEvent(event("secret", "primary:ada", weekly, {
    visibility: "private",
    description: "Confidential compensation notes\n- Salary band (10m)",
    agenda: { goal: "Private HR goal", items: [{ title: "Confidential pay", minutes: 10 }] },
  }));
  const privateResult = await attachments.agenda?.("default", "ada", meeting, at);
  assert.equal(privateResult, undefined, "visibility: private event must never seed a shared call agenda");

  await repository.putEvent(event("public-sync", "primary:ada", weekly, {
    visibility: "default",
    description: "Weekly team sync",
    agenda: { goal: "Ship release", items: [{ title: "Status", minutes: 5 }] },
  }));
  const sharedResult = await attachments.agenda?.("default", "ada", meeting, at);
  assert.equal(sharedResult?.event, "public-sync");
  assert.equal(sharedResult?.agenda?.goal, "Ship release");
});
