import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { LocalizationContext } from "@open-workspace/core/localization";
import { notificationEvents } from "@open-workspace/core/notification";
import { deriveContext } from "@open-workspace/intl/context";
import { memoryConfiguration } from "@open-workspace/server-core/config/memory";
import { createEvents } from "@open-workspace/server-core/events";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { OutboundMessage } from "@open-workspace/server-core/outbound-mail";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { memoryNotifications } from "./memory.ts";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";
import { createRenderer, loadRenderer } from "./render.ts";
import { createNotifications } from "./service.ts";
import { notificationSettings } from "./settings.ts";

/*
 * Notification mail rendered per recipient (G7; GLB-025, GAT-12 for mail). One notification asked to go by mail
 * reaches each recipient's address written in their own language, format region and time zone, never the sender's;
 * the calendar's iTIP part goes with it unchanged; a retry, the same key again or a withdrawal sends nothing twice.
 */

before(() => loadRenderer());

const as = (id: string): ExecutionContext =>
  ({ workspace: "default", role: "member", actor: { id, name: id, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: randomUUID() });
const reader = (uiLocale: string, timeZone: string): LocalizationContext => deriveContext({ uiLocale, formatLocale: uiLocale, timeZone }).context;
const plain = (text: string) => text.replace(/[  ]/g, " ").replace(/\b0(\d:)/g, "$1");
const ICS = "BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nEND:VCALENDAR\r\n";

async function setUp(options: { sends?: boolean } = {}) {
  const clock = { now: Date.UTC(2026, 10, 23, 12, 0, 0) };
  const now = () => clock.now;
  const repository = memoryNotifications();
  const tasks = createTasks({ repository: memoryTasks(), now });
  const events = createEvents({ outbox: memoryOutbox(), tasks, now });
  events.declare("notifications", notificationEvents);
  const configuration = await memoryConfiguration(notificationSettings);
  const people = new Map([["ada", "Ada Lovelace"], ["bob", "Bob Kahn"], ["carol", "Carol Shaw"], ["dan", "Dan Nobody"]]);
  // Dan has no address the directory knows: he is told in the list, and no mail is made up for him.
  const addresses = new Map([["ada", "ada@example.test"], ["bob", "bob@example.test"], ["carol", "carol@example.test"]]);
  const memberships = {
    people: async (_workspace: string, ids: string[]) => ids.filter((id) => people.has(id)).map((id) => ({ id, name: people.get(id)!, ...(addresses.has(id) ? { email: addresses.get(id) } : {}) })),
  } as unknown as Memberships;
  const settings = new Map<string, LocalizationContext>([["ada", reader("en-GB", "Europe/London")], ["bob", reader("zh-CN", "Asia/Shanghai")], ["carol", reader("en-US", "America/New_York")]]);
  const sent: OutboundMessage[] = [];
  let failing = false;
  const outbound = { async send(message: OutboundMessage) { if (failing) throw new Error("relay refused"); sent.push(message); } };
  const service = createNotifications({
    repository, tasks, renderer: createRenderer(), configuration, providers: [], events, memberships, now,
    mail: () => options.sends === false ? undefined : outbound, origin: () => "https://workspace.example.test/",
    localization: { resolve: async ({ user }) => settings.get(user ?? "") ?? reader("en-US", "UTC"), defaultLanguage: async () => ({ key: "localization.uiLocale", source: "default" }) },
  });
  service.catalog("notifications", { "en-US": english, "zh-CN": chinese });
  service.catalog("calendar", {
    "en-US": { "calendar.invitation.title": "{organizer} invited you to {title}", "calendar.invitation.body": "Starts {start}" },
    "zh-CN": { "calendar.invitation.title": "{organizer}邀请你参加{title}", "calendar.invitation.body": "开始时间：{start}" },
  });
  const work = async () => { for (let pass = 0; pass < 4; pass += 1) { await tasks.tick(); await tasks.idle(); } };
  return { service, configuration, work, sent, settings, clock, fail: (on: boolean) => { failing = on; } };
}

const invitation = (key: string, recipients = ["bob", "carol", "dan"]) => ({
  recipients, app: "calendar", category: "invitation", key, actor: "ada", link: "/#/calendar/day/2026-12-03",
  title: { id: "calendar.invitation.title", params: { organizer: { person: "ada" }, title: "Review" } },
  body: { id: "calendar.invitation.body", params: { start: { instant: "2026-12-03T09:00:00.000Z", timeZone: "Europe/London" } } },
  mail: { calendar: { method: "REQUEST" as const, content: ICS } },
});

test("a notification sent by mail is written for each recipient in their own language and zone, not the sender's, once (GLB-025)", async () => {
  const { service, work, sent, settings } = await setUp();
  assert.deepEqual(await service.notify(as("ada"), invitation("calendar:e1:invited")), { told: ["bob", "carol", "dan"] });
  await work();
  // Ada writes in London English; Bob reads Chinese in Shanghai, Carol English in New York. Dan has no address.
  assert.deepEqual(sent.map((mail) => mail.to).sort(), ["bob@example.test", "carol@example.test"]);
  const bobs = sent.find((mail) => mail.to === "bob@example.test")!;
  const carols = sent.find((mail) => mail.to === "carol@example.test")!;
  assert.equal(bobs.subject, "Ada Lovelace邀请你参加Review");
  assert.equal(bobs.language, "zh-CN");
  assert.match(plain(bobs.text), /^Ada Lovelace邀请你参加Review\n\n开始时间：12月3日周四 17:00（GMT(?:\+0)? 9:00）\n\n打开：https:\/\/workspace\.example\.test\/#\/calendar\/day\/2026-12-03\n\n--\n你收到此邮件/);
  assert.equal(carols.subject, "Ada Lovelace invited you to Review");
  assert.equal(carols.language, "en-US");
  assert.match(plain(carols.text), /Starts Thu, Dec 3, 4:00 AM \(9:00 AM GMT(?:\+0)?\)\n\nOpen it: https:\/\/workspace\.example\.test\/#\/calendar\/day\/2026-12-03/);
  // The calendar's part is the same for both: the event's own zone, which each mail program shows in its reader's.
  assert.deepEqual([bobs.calendar, carols.calendar], [{ method: "REQUEST", content: ICS }, { method: "REQUEST", content: ICS }]);

  // Asked again under the same key, and the queue worked again, nobody gets a second mail; nor when a reader moves.
  settings.set("carol", reader("de-DE", "Europe/Berlin"));
  assert.deepEqual(await service.notify(as("ada"), invitation("calendar:e1:invited")), { told: [] });
  await work();
  assert.equal(sent.length, 2);
});

test("a mail is sent as its recipient is when it leaves, is retried when the relay refuses, and not sent once taken back", async () => {
  const { service, configuration, work, sent, settings, clock, fail } = await setUp();
  // Bob changed his language before the mail left: it is written as he reads now.
  await service.notify(as("ada"), invitation("calendar:e2:invited", ["bob"]));
  settings.set("bob", reader("en-US", "Asia/Tokyo"));
  fail(true);
  await work();
  assert.equal(sent.length, 0, "the relay refused: nothing is counted as sent");
  fail(false);
  // A retry waits its time, then sends the mail once.
  clock.now += 60_000;
  await work();
  assert.equal(sent.length, 1);
  assert.match(plain(sent.at(-1)!.text), /Starts Thu, Dec 3, 6:00 PM \(9:00 AM GMT(?:\+0)?\)/);
  assert.equal(sent.at(-1)!.language, "en-US");

  // Withdrawn before its task ran, as an invitation to an event cancelled at once: no mail leaves.
  const before = sent.length;
  await service.notify(as("ada"), invitation("calendar:e3:invited", ["carol"]));
  await service.withdraw(as("ada"), "calendar:e3:invited");
  await work();
  assert.equal(sent.length, before);

  // A notification that does not ask for mail is not mailed; nor anything when the organization turned mail off.
  const { mail: _mail, ...listOnly } = invitation("calendar:e4:invited", ["carol"]);
  await service.notify(as("ada"), listOnly);
  await configuration.change("notifications.mail.enabled", "organization", { organization: "default" }, { value: false, expectedVersion: 0, actor: "test" });
  await service.notify(as("ada"), invitation("calendar:e5:invited", ["carol"]));
  await work();
  assert.equal(sent.length, before);
});

test("where the deployment sends no mail, nothing is queued and the list still tells", async () => {
  const { service, work, sent } = await setUp({ sends: false });
  assert.deepEqual(await service.notify(as("ada"), invitation("calendar:e6:invited", ["bob"])), { told: ["bob"] });
  await work();
  assert.equal(sent.length, 0);
  assert.equal((await service.list({ ...as("bob"), localization: reader("zh-CN", "Asia/Shanghai") }, {})).notifications.length, 1);
});
