import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { LocalizationContext } from "@open-workspace/core/localization";
import type { NotificationRequest } from "@open-workspace/core/notification";
import { argumentsOf, compareCatalogs } from "@open-workspace/intl/messages";
import { createTimeService } from "@open-workspace/intl/time";
import type { Notifications } from "@open-workspace/server-core/notifications";
import { createInvitations, invitationTexts } from "./invitations.ts";

/*
 * What the calendar hands the notifications module for an invitation (G7; GLB-025, GLB-028, GAT-12): a message id and
 * typed parameters, never a sentence; one instant for an event that has one, with its own zone to name; a date that
 * reads as that date in each recipient's zone; and keys that tell nobody twice.
 */

const ada: ExecutionContext = { workspace: "default", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["write"], channel: "http", requestId: "r" };
const zones: Record<string, string> = { bob: "Asia/Shanghai", cleo: "America/New_York", dan: "Pacific/Auckland" };
function setup(withPeople = false) {
  const told: NotificationRequest[] = [];
  const withdrawn: string[] = [];
  const notifications = {
    catalog() {}, async notify(_context: ExecutionContext, request: NotificationRequest) { told.push(request); return { told: request.recipients }; },
    async withdraw(_context: ExecutionContext, key: string) { withdrawn.push(key); },
  } as Notifications;
  const resolve = async ({ user }: { user?: string }) => ({ timeZone: zones[user ?? ""] ?? "UTC" }) as LocalizationContext;
  const people = async (_workspace: string, ids: string[]) => ids.map((id) => ({ id, name: id[0].toUpperCase() + id.slice(1), email: `${id}@example.test` }));
  return { told, withdrawn, invitations: createInvitations({ notifications, time: createTimeService(), resolve, ...(withPeople ? { people } : {}) }) };
}

test("an event in its own zone is one instant for every invitee, with its zone to name, told under a key that holds for good", async () => {
  const { told, invitations } = setup();
  const event = { id: "e1", title: "Review", time: { kind: "zoned" as const, start: "2026-12-03T09:00:00", end: "2026-12-03T10:00:00", timeZone: "Europe/London", dst: { skipped: "shiftForward" as const, repeated: "earlier" as const } }, repeats: false, version: 1 };
  const telling = await invitations.prepare(ada, "new", event, ["bob", "cleo", "ada", "bob"]);
  assert.equal(told.length, 0, "nothing is told until the change is kept");
  await telling();
  assert.equal(told.length, 1);
  const [request] = told;
  assert.deepEqual(request.recipients, ["bob", "cleo"], "the one who invited is not told, nor anyone twice");
  assert.deepEqual([request.app, request.category, request.key, request.resource], ["calendar", "invitation", "calendar:e1:invited", { type: "calendar.event", id: "e1" }]);
  assert.deepEqual(request.title, { id: "calendar.invitation.new", params: { actor: { person: "ada" }, title: "Review", hasTitle: "yes" } });
  assert.deepEqual(request.body, { id: "calendar.invitation.when", params: { start: { instant: "2026-12-03T09:00:00.000Z", timeZone: "Europe/London", style: "dateTime" }, allDay: "no", repeats: "no" } });

  await (await invitations.prepare(ada, "changed", { ...event, version: 2 }, ["bob"]))();
  await (await invitations.prepare(ada, "cancelled", { ...event, version: 3 }, ["bob"]))();
  assert.equal(told.at(-1)?.resource, undefined, "a cancellation cannot offer actions on a deleted event");
  assert.deepEqual(told.slice(1).map((entry) => entry.key), ["calendar:e1:changed:2", "calendar:e1:cancelled"], "each change of time its own key, a cancellation one");
});

test("an all-day event is the same date for every invitee: each zone gets the moment that reads as that date there", async () => {
  const { told, invitations } = setup();
  const event = { id: "e2", title: "", time: { kind: "allDay" as const, start: "2026-12-03", end: "2026-12-04" }, repeats: true, version: 1 };
  await (await invitations.prepare(ada, "new", event, ["bob", "cleo", "dan"]))();
  assert.equal(told.length, 3, "one request for each zone");
  const time = createTimeService();
  for (const request of told) {
    const [person] = request.recipients;
    const start = request.body!.params!.start as { instant: string; style: string };
    assert.equal(start.style, "date");
    assert.equal(time.toLocal(start.instant, zones[person]).slice(0, 10), "2026-12-03", `${person} reads the same date`);
    assert.equal(request.link, "/#/calendar/day/2026-12-03");
    assert.deepEqual([request.title.params?.hasTitle, request.body!.params!.allDay, request.body!.params!.repeats], ["no", "yes", "yes"]);
  }
});

test("nobody to tell tells nothing, and a cancellation takes back what was not read", async () => {
  const { told, withdrawn, invitations } = setup();
  await (await invitations.prepare(ada, "new", { id: "e3", title: "Alone", time: { kind: "instant", start: "2026-12-03T09:00:00.000Z", end: "2026-12-03T10:00:00.000Z" }, repeats: false, version: 1 }, ["ada"]))();
  assert.equal(told.length, 0);
  await invitations.withdraw(ada, "e3");
  assert.deepEqual(withdrawn, ["calendar:e3:invited"]);
});

test("one occurrence is told on its own: its own keys and texts, and an iTIP object by mail that names it by RECURRENCE-ID (RFC 5546)", async () => {
  const { told, withdrawn, invitations } = setup(true);
  const zoned = { kind: "zoned" as const, start: "2026-12-03T09:00:00", end: "2026-12-03T10:00:00", timeZone: "Europe/London", dst: { skipped: "shiftForward" as const, repeated: "earlier" as const } };
  const series = { uid: "e5@open-workspace", time: zoned, recurrence: "FREQ=WEEKLY;BYDAY=TH" };
  const event = {
    id: "e5", title: "Review", time: { ...zoned, start: "2026-12-10T09:00:00", end: "2026-12-10T10:00:00" }, repeats: true, version: 2,
    recurrenceId: "2026-12-10T09:00:00", series, organizer: "ada", attendees: ["bob", "dan"],
  };
  await (await invitations.prepare(ada, "new", event, ["dan"]))();
  await (await invitations.prepare(ada, "cancelled", { ...event, version: 3 }, ["bob", "dan"]))();
  assert.deepEqual(told.map((entry) => entry.key), ["calendar:e5:invited:2026-12-10T09:00:00", "calendar:e5:cancelled:2026-12-10T09:00:00"]);
  assert.deepEqual(told.map((entry) => entry.title.id), ["calendar.invitation.newOccurrence", "calendar.invitation.cancelledOccurrence"]);
  assert.equal(told[0].body!.params!.repeats, "no", "one occurrence does not repeat");
  const [invite, cancel] = told.map((entry) => entry.mail?.calendar && { ...entry.mail.calendar, content: entry.mail.calendar.content.replace(/\r\n /g, "") });
  assert.equal(invite?.method, "REQUEST");
  assert.match(invite!.content, /METHOD:REQUEST\r\n/);
  assert.match(invite!.content, /RECURRENCE-ID;TZID=Europe\/London:20261210T090000\r\n/);
  assert.match(invite!.content, /ORGANIZER;CN=Ada:mailto:ada@example\.test\r\n/);
  assert.match(invite!.content, /ATTENDEE;CN=Dan;[^\r]*:mailto:dan@example\.test\r\n/);
  assert.match(invite!.content, /ATTENDEE;CN=Bob;[^\r]*:mailto:bob@example\.test\r\n/, "the occurrence's other guests are listed too");
  assert.equal(/RRULE/.test(invite!.content), false, "nothing of the other occurrences is offered");
  assert.equal(cancel?.method, "CANCEL");
  assert.match(cancel!.content, /STATUS:CANCELLED\r\n/);
  await invitations.withdraw(ada, "e5", "2026-12-10T09:00:00");
  assert.deepEqual(withdrawn, ["calendar:e5:invited:2026-12-10T09:00:00"]);
});

test("the invitation texts have Chinese for every English message, with the same arguments (GLB-021)", async () => {
  assert.deepEqual(await compareCatalogs(invitationTexts["en-US"], invitationTexts["zh-CN"]), []);
  for (const [id, text] of Object.entries(invitationTexts["en-US"])) assert.ok((await argumentsOf(text)).size > 0, id);
});

test("hiding the guest list sends each invitee only their own iTIP attendee", async () => {
  const { told, invitations } = setup(true);
  const time = { kind: "allDay" as const, start: "2026-12-03", end: "2026-12-04" };
  await (await invitations.prepare(ada, "new", {
    id: "private", title: "Review", time, series: { uid: "private@example.test", time }, organizer: "ada",
    version: 1, repeats: false, privateRoster: true, attendees: ["bob", "dan"],
  }, ["bob", "dan"]))();
  assert.equal(told.length, 2);
  for (const notice of told) {
    assert.equal(notice.recipients.length, 1);
    const content = notice.mail!.calendar!.content.replace(/\r\n /g, "");
    assert.equal(content.match(/ATTENDEE;/g)?.length, 1);
    assert.ok(content.includes("mailto:" + notice.recipients[0] + "@example.test"));
  }
});
