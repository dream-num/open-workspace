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
function setup() {
  const told: NotificationRequest[] = [];
  const withdrawn: string[] = [];
  const notifications = {
    catalog() {}, async notify(_context: ExecutionContext, request: NotificationRequest) { told.push(request); return { told: request.recipients }; },
    async withdraw(_context: ExecutionContext, key: string) { withdrawn.push(key); },
  } as Notifications;
  const resolve = async ({ user }: { user?: string }) => ({ timeZone: zones[user ?? ""] ?? "UTC" }) as LocalizationContext;
  return { told, withdrawn, invitations: createInvitations({ notifications, time: createTimeService(), resolve }) };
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

test("the invitation texts have Chinese for every English message, with the same arguments (GLB-021)", async () => {
  assert.deepEqual(await compareCatalogs(invitationTexts["en-US"], invitationTexts["zh-CN"]), []);
  for (const [id, text] of Object.entries(invitationTexts["en-US"])) assert.ok((await argumentsOf(text)).size > 0, id);
});
