import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Principal } from "@open-workspace/core/api";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { LocalizationContext } from "@open-workspace/core/localization";
import { notificationEvents, type PushPayload, type PushService } from "@open-workspace/core/notification";
import { deriveContext } from "@open-workspace/intl/context";
import { memoryConfiguration } from "@open-workspace/server-core/config/memory";
import { createEvents } from "@open-workspace/server-core/events";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import type { Identity } from "@open-workspace/server-core/identity";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { memoryNotifications } from "./memory.ts";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";
import { createApns } from "./push/apns.ts";
import { createFcm } from "./push/fcm.ts";
import { createHonor, createHuawei, createOppo, createVivo, createXiaomi } from "./push/makers.ts";
import { createRenderer, loadRenderer } from "./render.ts";
import { createNotifications } from "./service.ts";
import { notificationSettings } from "./settings.ts";
import { handleEvent, listenedTypes } from "./sources.ts";

/*
 * The notifications service with its real providers (K3), against the stand-in for the push services of
 * tests/support, started as a process of its own. The package's acceptance is here, by name: a mention reaches a phone
 * that is closed, a revoked device gets nothing, and a notification is rendered in its recipient's language and zone.
 */

interface Push {
  service: PushService; token: string; title: string; body?: string; payload: PushPayload; voip?: boolean; silent?: boolean; topic?: string; type?: string;
  priority?: number | string; collapse?: string; aps?: Record<string, unknown>; ttl?: string | number; category?: string; image?: string;
}
interface Setup { endpoints: Record<string, string>; values: Record<string, string>; secrets: Record<string, string> }

const standInPath = fileURLToPath(new URL("../../../tests/support/push-services.mjs", import.meta.url));
let standIn: { url: string; setup: Setup; stop(): void };
before(async () => {
  await loadRenderer();
  const child = spawn(process.execPath, [standInPath], { stdio: ["ignore", "pipe", "inherit"] });
  const line = await new Promise<string>((resolve) => createInterface({ input: child.stdout! }).once("line", resolve));
  const url = `http://127.0.0.1:${(JSON.parse(line) as { port: number }).port}`;
  standIn = { url, setup: await (await fetch(`${url}/stub/setup`)).json() as Setup, stop: () => child.kill() };
});
after(() => standIn.stop());
const control = async <T>(path: string, body?: object): Promise<T> =>
  (await fetch(`${standIn.url}/stub/${path}`, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {})).json() as Promise<T>;
const pushes = () => control<Push[]>("pushes");
beforeEach(() => control("reset", {}));

const as = (id: string, more: Partial<ExecutionContext> = {}): ExecutionContext =>
  ({ workspace: "default", role: "member", actor: { id, name: id[0].toUpperCase() + id.slice(1), kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: randomUUID(), ...more });
const mobile = (user: string) => as(user, { delegation: { client: "app", name: "Workspace Mobile", grant: "phone-" + user } });
/** A rendered time without the narrow spaces and leading zeros that differ between versions of the Unicode data. */
const plain = (text: string | undefined) => (text ?? "").replace(/[\u202f\u00a0]/g, " ").replace(/\b0(\d:)/g, "$1");
const reader = (uiLocale: string, timeZone: string): LocalizationContext => deriveContext({ uiLocale, formatLocale: uiLocale, timeZone }).context;

async function setUp(options: { credentials?: boolean; beforeLocalization?(): Promise<void>; personalIdentity?: Parameters<typeof createNotifications>[0]["personalIdentity"] } = {}) {
  const clock = { now: Date.UTC(2026, 10, 23, 12, 0, 0) };
  const now = () => clock.now;
  const repository = memoryNotifications();
  const tasks = createTasks({ repository: memoryTasks(), now });
  const outbox = memoryOutbox();
  const events = createEvents({ outbox, tasks, now });
  events.declare("notifications", notificationEvents);
  const configuration = await memoryConfiguration(notificationSettings);
  if (options.credentials !== false) {
    for (const [key, value] of [...Object.entries(standIn.setup.values), ...Object.entries(standIn.setup.secrets)]) {
      await configuration.change(key, "organization", { organization: "default" }, { value, expectedVersion: 0, actor: "test" });
    }
  }
  // Who is who: names from the directory, each person's language and zone, members, and the grants that still stand.
  const people = new Map([["ada", "Ada Lovelace"], ["bob", "Bob Kahn"], ["carol", "Carol Shaw"], ["grace", "Grace Hopper"]]);
  const members = new Set(people.keys());
  const settings = new Map<string, LocalizationContext>([["bob", reader("zh-CN", "Asia/Shanghai")], ["carol", reader("en-US", "America/New_York")]]);
  const grants = new Set(["g-bob", ...[...people.keys()].map((id) => "phone-" + id)]);
  const memberships = {
    people: async (_workspace: string, ids: string[]) => ids.filter((id) => people.has(id)).map((id) => ({ id, name: people.get(id)! })),
    roles: async (_workspace: string, ids: string[]) => new Map(ids.filter((id) => members.has(id)).map((id) => [id, "member" as const])),
  } as unknown as Memberships;
  const identity = {
    delegation: async (grant: string, user: { id: string }) => grants.has(grant) ? { user, kind: "person", scopes: ["read", "write"], workspace: { id: "default", name: "Org", role: "member" }, via: { client: "app", name: "Workspace for iOS", grant } } as unknown as Principal : null,
  } as unknown as Identity;
  const renderer = createRenderer();
  const providers = [createApns(), createFcm(), createHuawei(), createHonor(), createXiaomi(), createOppo(), createVivo()];
  const service = createNotifications({
    repository, tasks, renderer, configuration, providers, events, memberships, identity: () => identity, endpoints: () => standIn.setup.endpoints, now,
    ...(options.personalIdentity && { personalIdentity: options.personalIdentity, origin: () => "https://workspace.example.test" }),
    localization: { resolve: async ({ user }) => { await options.beforeLocalization?.(); return settings.get(user ?? "") ?? reader("en-US", "UTC"); }, defaultLanguage: async () => ({ key: "localization.uiLocale", source: "default" }) },
  });
  service.catalog("notifications", { "en-US": english, "zh-CN": chinese });
  service.catalog("calendar", {
    "en-US": { "calendar.invitation.title": "{organizer} invited you to {title}", "calendar.invitation.body": "Starts {start}" },
    "zh-CN": { "calendar.invitation.title": "{organizer}邀请你参加{title}", "calendar.invitation.body": "开始时间：{start}" },
  });
  /** Runs what waits in the queues until nothing is left to start now. */
  const work = async () => { for (let pass = 0; pass < 4; pass += 1) { await tasks.tick(); await tasks.idle(); } };
  const published = async (type: string) => (await outbox.list({ workspace: "default", type, limit: 100 })).reverse();
  const close = () => { for (const provider of providers) provider.close?.(); };
  return { service, repository, tasks, configuration, clock, work, published, people, members, settings, grants, close };
}

/** An event as a module publishes it, here a mention of someone in a comment of a file (PE1's `MentionCreated`). */
const mention = (user: string, more: { id?: string; module?: string; comment?: string; readable?: boolean } = {}): EventEnvelope => ({
  specversion: "1.0", id: more.id ?? randomUUID(), source: "/workspaces/default/modules/exchange", type: `${more.module ?? "exchange"}.mention.created`, subject: "f1",
  time: new Date().toISOString(), datacontenttype: "application/json", typeversion: 1, workspace: "default", module: more.module ?? "exchange", resourcetype: "drive.file",
  actorid: "ada", actorkind: "person", requestid: "r1", correlationid: "r1",
  data: { mention: { kind: "person", id: user, resource: { workspace: "default", type: "drive.file", id: "f1" }, anchor: { kind: "comment", id: more.comment ?? "c1" } }, author: { id: "ada", kind: "person" }, readable: more.readable ?? true },
});

test("a delivery during rendering appears in the next inbox snapshot", async (t) => {
  let deliver: (() => Promise<void>) | undefined;
  const { service, close } = await setUp({ beforeLocalization: async () => {
    const release = deliver;
    deliver = undefined;
    await release?.();
  } });
  t.after(close);
  const add = (key: string) => service.notify(as("ada"), { recipients: ["bob"], app: "calendar", category: "invitation", key,
    title: { id: "calendar.invitation.title", params: { organizer: "Ada", title: key } } });
  await add("first");
  await add("second");
  deliver = async () => { await add("third"); };
  const prior = await service.list(as("bob"), { limit: 2 });
  assert.deepEqual([prior.notifications.length, prior.unread, prior.next], [2, 2, undefined]);
  const current = await service.list(as("bob"), { limit: 2 });
  assert.deepEqual([current.notifications.length, current.unread, typeof current.next], [2, 3, "string"]);
});

const iphone = { service: "apns" as const, token: "apns-token-of-bobs-iphone", voipToken: "pushkit-token-of-bobs-iphone", appId: "org.example.workspace", name: "Bob's iPhone" };
const pixel = { service: "fcm" as const, token: "fcm-token-of-bobs-pixel", appId: "org.example.workspace", name: "Bob's Pixel" };

test("the events listened to are the mentions of any module, Chat's notifications and the invitations of calls, by declared type", () => {
  const declared = ["exchange.mention.created", "chat.mention.created", "chat.notification.created", "chat.message.created", "rtc.invitation.offered", "rtc.invitation.answered",
    "rtc.invitation.closed", "rtc.call.ended", "drive.file.created", "calendar.event.created"].map((type) => ({ type, version: 1, description: "", data: { type: "object" as const } }));
  assert.deepEqual(listenedTypes(declared), ["exchange.mention.created", "chat.mention.created", "chat.notification.created", "rtc.invitation.offered", "rtc.invitation.answered", "rtc.invitation.closed"]);
});

test("Apple and Google carry the recipient's chosen face and keep a human sender distinct", async t => {
  const face = { shape: "rocket", color: "#337711", eyes: "#112233" } as const;
  const { service, work, close } = await setUp({ personalIdentity: async (workspace, user) => {
    assert.deepEqual([workspace, user], ["default", "bob"]);
    return { id: "agent-bob", name: "Clover", face };
  } });
  t.after(close);
  service.catalog("copilot", { "en-US": { "copilot.notify.conversation.work": "Your report is ready." } });
  await service.register(mobile("bob"), iphone);
  await service.register(mobile("bob"), pixel);
  await service.notify(as("ada"), { recipients: ["bob"], app: "copilot", category: "message", key: "copilot.private:bob:report",
    title: { id: "copilot.notify.conversation.work" }, link: "/#/chat/agent" });
  await handleEvent(mention("bob"), service);
  await work();
  const sent = await pushes();
  const owned = sent.filter(push => push.payload.app === "copilot");
  assert.deepEqual(owned.map(push => push.service).sort(), ["apns", "fcm"]);
  const image = "https://workspace.example.test/workspace-api/agent-faces/v1/rocket/337711/112233/done.png";
  for (const push of owned) {
    assert.equal(push.title, "Clover");
    assert.deepEqual(push.payload.personalAgent, { id: "agent-bob", name: "Clover", face, state: "done", image });
    if (push.service === "fcm") assert.equal(push.image, image);
    else assert.equal(push.aps?.["mutable-content"], 1);
  }
  const human = sent.filter(push => push.payload.app !== "copilot");
  assert.equal(human.length, 2);
  assert.ok(human.every(push => !push.payload.personalAgent && !push.image));
});

test("a mention reaches a phone that is closed", async (context) => {
  const { service, work, published, close } = await setUp();
  context.after(close);
  // Bob's phones registered while their app was open; nothing of the workspace runs on them now.
  const device = await service.register(as("bob", { delegation: { client: "app", name: "Workspace for iOS", grant: "g-bob" } }), iphone);
  await service.register(mobile("bob"), pixel);
  assert.deepEqual([device.service, device.name, device.voip, device.client?.name], ["apns", "Bob's iPhone", true, "Workspace for iOS"]);
  assert.equal("token" in device, false, "a device's token is never shown");

  await handleEvent(mention("bob"), service);
  await work();
  const received = await pushes();
  assert.deepEqual(received.map((push) => [push.service, push.token]).sort(), [["apns", iphone.token], ["fcm", pixel.token]]);
  const [apple, google] = [received.find((push) => push.service === "apns")!, received.find((push) => push.service === "fcm")!];
  // In Bob's language, with who mentioned him as the directory names her.
  assert.equal(apple.title, "Ada Lovelace在评论中提到了你");
  assert.equal(google.title, apple.title);
  assert.deepEqual([apple.type, apple.topic, apple.voip], ["alert", "org.example.workspace", false]);
  const listed = await service.list(as("bob", { localization: reader("zh-CN", "Asia/Shanghai") }), {});
  assert.deepEqual(apple.payload, { v: 1, kind: "notification", notification: listed.notifications[0].id, workspace: "default", app: "office", category: "mention", link: "/d/f1", unread: 1 });
  assert.deepEqual(google.payload, apple.payload);
  assert.deepEqual([listed.unread, listed.notifications[0].title, listed.notifications[0].actor?.name, listed.notifications[0].link], [1, "Ada Lovelace在评论中提到了你", "Ada Lovelace", "/d/f1"]);
  // The page hears of it on the live channel: an event about Bob's inbox.
  assert.deepEqual((await published("notifications.notification.created")).map((event) => [event.subject, (event.data as { app: string }).app]), [["bob", "office"]]);

  // Told once (PEO-006): the event delivered again, and the same place told by another event, send nothing more.
  await handleEvent(mention("bob"), service);
  await handleEvent(mention("bob", { module: "chat" }), service);
  await work();
  assert.equal((await pushes()).length, 2);
  assert.equal((await service.count(as("bob"))).unread, 1);
  // Another comment is another mention; mentioning oneself tells nobody.
  await handleEvent(mention("bob", { comment: "c2" }), service);
  await handleEvent(mention("ada", { comment: "c3" }), service);
  await work();
  assert.equal((await pushes()).length, 4);
  assert.equal((await service.count(as("ada"))).unread, 0);
});

test("someone mentioned where they cannot read is told only that they were mentioned (PEO-005)", async (context) => {
  const { service, close } = await setUp();
  context.after(close);
  await handleEvent(mention("carol", { readable: false }), service);
  const [told] = (await service.list(as("carol", { localization: reader("en-US", "America/New_York") }), {})).notifications;
  assert.deepEqual([told.title, told.body], ["Ada Lovelace mentioned you in a comment", "You cannot open where it was written yet. Ask Ada Lovelace to share it with you."]);
});

test("a revoked device gets nothing", async (context) => {
  const { service, work, published, grants, members, close } = await setUp();
  context.after(close);
  const app = as("bob", { delegation: { client: "app", name: "Workspace for iOS", grant: "g-bob" } });
  const phone = await service.register(app, iphone);
  const second = await service.register(mobile("bob"), pixel);

  // Bob removes his Pixel: the next mention goes to the iPhone alone.
  assert.deepEqual([(await service.revoke(as("bob"), second.id)).revokedBy], ["person"]);
  await handleEvent(mention("bob"), service);
  await work();
  assert.deepEqual((await pushes()).map((push) => push.service), ["apns"]);
  // Nobody revokes another's device, or learns that it exists.
  await assert.rejects(service.revoke(as("carol"), phone.id), { code: "not_found" });

  // The app's grant is taken back (K1): the device it registered is revoked before anything is sent.
  grants.delete("g-bob");
  await handleEvent(mention("bob", { comment: "c2" }), service);
  await work();
  assert.equal((await pushes()).length, 1);
  assert.deepEqual((await service.devices(as("bob"))).map((device) => [device.name, device.revokedBy]).sort(), [["Bob's Pixel", "person"], ["Bob's iPhone", "grant"]]);
  assert.deepEqual((await published("notifications.device.revoked")).map((event) => (event.data as { by: string }).by), ["person", "grant"]);
  // The notification is still in Bob's list in the page.
  assert.equal((await service.count(as("bob"))).unread, 2);

  // Registering again, by an app whose grant stands, reaches the phone again; the service saying it is gone revokes it.
  grants.add("g-bob");
  await service.register(app, iphone);
  await control("script", { token: iphone.token, responses: [{ gone: true }] });
  await handleEvent(mention("bob", { comment: "c3" }), service);
  await work();
  assert.equal((await pushes()).length, 1);
  assert.equal((await service.devices(as("bob"))).find((device) => device.name === "Bob's iPhone")?.revokedBy, "service");

  // Someone who left the organization gets nothing on the phone they still hold.
  await service.register(mobile("grace"), { ...pixel, token: "fcm-token-of-graces-phone", name: "Grace's phone" });
  members.delete("grace");
  await handleEvent(mention("grace"), service);
  await work();
  assert.equal((await pushes()).length, 1);
  assert.equal((await service.devices(as("grace")))[0].revokedBy, "membership");
});

test("a notification with a missing parameter never displays its message id", async (context) => {
  const { service, settings, close } = await setUp();
  context.after(close);
  await service.notify(as("ada"), {
    recipients: ["bob"], app: "calendar", category: "invitation", key: "calendar:old-invitation", actor: "ada", link: "/#/calendar",
    title: { id: "calendar.invitation.title", params: { title: "Review" } },
  });
  const list = await service.list(as("bob", { localization: settings.get("bob")! }), {});
  assert.equal(list.notifications[0].title, chinese["notifications.unavailable"]);
});

test("the notification is rendered in the recipient's language and zone", async (context) => {
  const { service, work, settings, close } = await setUp();
  context.after(close);
  await service.register(mobile("bob"), pixel);
  await service.register(mobile("carol"), { ...pixel, token: "fcm-token-of-carols-phone", name: "Carol's phone" });
  // Ada plans a review for 10:00 in Tokyo and invites Bob, in Shanghai, and Carol, in New York.
  const told = await service.notify(as("ada"), {
    recipients: ["bob", "carol", "ada"], app: "calendar", category: "invitation", key: "calendar:event:e1:invited", actor: "ada", link: "/#/calendar",
    title: { id: "calendar.invitation.title", params: { organizer: { person: "ada" }, title: "Review" } },
    body: { id: "calendar.invitation.body", params: { start: { instant: "2026-11-24T01:00:00.000Z", timeZone: "Asia/Tokyo" } } },
  });
  assert.deepEqual(told, { told: ["bob", "carol"] });
  await work();
  const received = await pushes();
  const [bobs, carols] = [received.find((push) => push.token === pixel.token)!, received.find((push) => push.token === "fcm-token-of-carols-phone")!];
  // One event, each reader's own language and wall clock, with the time where it was planned (GLB-025, GLB-028).
  assert.equal(bobs.title, "Ada Lovelace邀请你参加Review");
  assert.equal(plain(bobs.body), "开始时间：11月24日周二 9:00（GMT+9 10:00）");
  assert.equal(carols.title, "Ada Lovelace invited you to Review");
  assert.equal(plain(carols.body), "Starts Mon, Nov 23, 8:00 PM (10:00 AM GMT+9)");

  // The list is rendered when it is read: Bob switches to English and moves to Tokyo, and reads the same notification anew.
  const inChinese = (await service.list(as("bob", { localization: settings.get("bob")! }), {})).notifications[0];
  assert.deepEqual([inChinese.title, inChinese.body], [bobs.title, bobs.body]);
  settings.set("bob", reader("en-US", "Asia/Tokyo"));
  const inEnglish = (await service.list(as("bob", { localization: settings.get("bob")! }), {})).notifications[0];
  assert.deepEqual([inEnglish.id, inEnglish.title, plain(inEnglish.body)], [inChinese.id, "Ada Lovelace invited you to Review", "Starts Tue, Nov 24, 10:00 AM"]);
  // A change of language sends nothing twice, and neither does asking again under the same key.
  assert.deepEqual(await service.notify(as("ada"), {
    recipients: ["bob", "carol"], app: "calendar", category: "invitation", key: "calendar:event:e1:invited", actor: "ada", title: { id: "calendar.invitation.title", params: { organizer: { person: "ada" }, title: "Review" } },
  }), { told: [] });
  await work();
  assert.equal((await pushes()).length, 2);
  // A text no catalog holds is refused where it is sent, not shown broken to its reader.
  await assert.rejects(service.notify(as("ada"), { recipients: ["bob"], app: "calendar", category: "invitation", key: "k", title: { id: "calendar.nothing" } }), /is in no catalog/);
});

test("one stored notification formats its count for each reader's region (GAT-09)", async (context) => {
  const { service, close } = await setUp();
  context.after(close);
  service.catalog("calendar", { "en-US": { "calendar.guests": "{count, plural, one {# guest} other {# guests}}" } });
  await service.notify(as("ada"), {
    recipients: ["bob", "carol"], app: "calendar", category: "invitation", key: "guests",
    title: { id: "calendar.guests", params: { count: 1003 } },
  });
  for (const [user, region, expected] of [["bob", "de-DE", "1.003 guests"], ["carol", "en-US", "1,003 guests"]]) {
    const localization = deriveContext({ uiLocale: "en-US", formatLocale: region, timeZone: "UTC" }).context;
    const { notifications } = await service.list(as(user, { localization }), {});
    assert.equal(notifications[0].title, expected);
  }
});

test("a call rings on a closed phone and stops ringing: a VoIP push for CallKit, a time-sensitive alert without it, a data message on Android (RTC-056)", async (context) => {
  const { service, work, clock, close } = await setUp();
  context.after(close);
  await service.register(mobile("bob"), iphone);
  // An iPhone whose app may not use CallKit, as in mainland China, registers no PushKit token.
  await service.register(mobile("bob"), { service: "apns", token: "apns-token-of-bobs-other-iphone", appId: "org.example.workspace", name: "Bob's other iPhone" });
  await service.register(mobile("bob"), pixel);
  const invitation = (type: string, data: object): EventEnvelope => ({ ...mention("bob"), type, module: "rtc", subject: "call-1", resourcetype: "rtc.call", data });
  await handleEvent(invitation("rtc.invitation.offered", { call: "call-1", invitee: "bob", expiresAt: clock.now + 30_000 }), service);
  await work();
  const rings = await pushes();
  const callKit = rings.find((push) => push.token === iphone.voipToken)!;
  assert.deepEqual([callKit.type, callKit.topic, callKit.priority, callKit.voip], ["voip", "org.example.workspace.voip", 10, true]);
  // Only what ringing needs: the call, who calls, and when the invitation expires.
  assert.deepEqual(callKit.payload.call, { id: "call-1", state: "ringing", expiresAt: clock.now + 30_000, caller: { id: "ada", name: "Ada Lovelace" } });
  const alert = rings.find((push) => push.token === "apns-token-of-bobs-other-iphone")!;
  assert.deepEqual([alert.type, alert.title, alert.aps?.["interruption-level"], alert.priority], ["alert", "Ada Lovelace正在呼叫你", "time-sensitive", 10]);
  const android = rings.find((push) => push.service === "fcm")!;
  assert.deepEqual([android.silent, android.priority, android.ttl, android.payload.call?.state], [true, "HIGH", "30s", "ringing"]);
  assert.equal(rings.length, 3);
  const [ring] = (await service.list(as("bob"), {})).notifications;
  assert.equal(ring.category, "call");
  await service.read(as("bob"), { ids: [ring.id] });

  // Bob answers on his laptop: every phone that rang is told to stop, and nothing stays in his list.
  await handleEvent(invitation("rtc.invitation.answered", { call: "call-1", invitee: "bob", state: "accepted", endpoint: "laptop" }), service);
  await work();
  const stops = (await pushes()).slice(3);
  assert.deepEqual(stops.map((push) => push.payload.call?.state), ["stopped", "stopped", "stopped"]);
  assert.deepEqual(stops.map((push) => push.type ?? push.service).sort(), ["background", "background", "fcm"]);
  const iosStop = stops.find((push) => push.token === iphone.token)!;
  assert.deepEqual([iosStop.topic, iosStop.priority, iosStop.aps], [iphone.appId, 5, { "content-available": 1 }]);
  assert.equal((await service.list(as("bob"), {})).notifications.length, 0);

  // A call nobody answers leaves a missed call, with when it rang in the reader's zone.
  await handleEvent(invitation("rtc.invitation.offered", { call: "call-2", invitee: "bob", expiresAt: clock.now + 30_000 }), service);
  await work();
  clock.now += 30_000;
  await handleEvent({ ...invitation("rtc.invitation.closed", { call: "call-2", invitee: "bob", state: "expired" }), actorid: "system", actorkind: "system" }, service);
  await work();
  const [missed] = (await service.list(as("bob", { localization: reader("zh-CN", "Asia/Shanghai") }), {})).notifications;
  assert.deepEqual([missed.title, plain(missed.body), missed.category], ["Ada Lovelace的未接来电", "20:00", "call"]);
});

test("each phone maker's push service carries a notification where Google's messaging is missing, and says when a device is gone", async (context) => {
  const { service, work, close } = await setUp();
  context.after(close);
  const makers: PushService[] = ["huawei", "honor", "xiaomi", "oppo", "vivo"];
  for (const maker of makers) await service.register(mobile("carol"), { service: maker, token: `${maker}-token-of-carols-phone`, appId: "org.example.workspace", name: `Carol's ${maker} phone` });
  assert.deepEqual(await service.services("default"), { apns: true, fcm: true, huawei: true, honor: true, xiaomi: true, oppo: true, vivo: true });
  await handleEvent(mention("carol"), service);
  await work();
  const first = await pushes();
  assert.deepEqual(first.map((push) => push.service).sort(), [...makers].sort());
  for (const push of first) {
    assert.equal(push.title, "Ada Lovelace mentioned you in a comment", push.service);
    assert.deepEqual([push.payload.kind, push.payload.link, push.payload.unread], ["notification", "/d/f1", 1], push.service);
  }
  assert.deepEqual(await control<unknown[]>("refused"), []);

  // Every one of them says so when the device is no longer there, and the device is revoked.
  for (const maker of makers) await control("script", { token: `${maker}-token-of-carols-phone`, responses: [{ gone: true }] });
  await handleEvent(mention("carol", { comment: "c2" }), service);
  await work();
  assert.equal((await pushes()).length, makers.length);
  assert.deepEqual((await service.devices(as("carol"))).map((device) => device.revokedBy), makers.map(() => "service"));
});

test("a busy push service is tried again and the notification arrives once; without credentials nothing is sent and the status says so", async (context) => {
  const { service, work, clock, tasks, close } = await setUp();
  context.after(close);
  await service.register(mobile("bob"), iphone);
  await service.register(mobile("bob"), pixel);
  await control("script", { token: pixel.token, responses: [{ busy: true, retryAfter: 2 }] });
  await handleEvent(mention("bob"), service);
  await work();
  // The iPhone has it; Google's service asked to wait.
  assert.deepEqual((await pushes()).map((push) => push.service), ["apns"]);
  assert.equal((await tasks.list({ workspace: "default", limit: 10 })).find((task) => task.kind === "notifications.push.send")?.state, "waiting");
  clock.now += 3_000;
  await work();
  assert.deepEqual((await pushes()).map((push) => push.service), ["apns", "fcm"]);

  const bare = await setUp({ credentials: false });
  context.after(bare.close);
  assert.deepEqual(await bare.service.services("default"), { apns: false, fcm: false, huawei: false, honor: false, xiaomi: false, oppo: false, vivo: false });
  await bare.service.register(mobile("bob"), pixel);
  await handleEvent(mention("bob"), bare.service);
  await bare.work();
  assert.equal((await pushes()).length, 2);
  assert.equal((await bare.service.count(as("bob"))).unread, 1);
});

test("a person chooses what each app tells them, and an organization whether anything leaves for phones", async (context) => {
  const { service, work, configuration, published, close } = await setUp();
  context.after(close);
  await service.register(mobile("bob"), pixel);
  service.source("office");
  assert.deepEqual(await service.preferences(as("bob")), { apps: [{ app: "calendar", inApp: true, push: true }, { app: "notifications", inApp: true, push: true }, { app: "office", inApp: true, push: true }], pushAllowed: true });

  // Not on the phone: the mention is in the list, and no push leaves.
  await service.prefer(as("bob"), { app: "office", push: false });
  await handleEvent(mention("bob"), service);
  await work();
  assert.deepEqual([(await service.count(as("bob"))).unread, (await pushes()).length], [1, 0]);
  // Not at all: nothing is kept either.
  const off = await service.prefer(as("bob"), { app: "office", inApp: false, push: true });
  assert.deepEqual(off.apps.find((entry) => entry.app === "office"), { app: "office", inApp: false, push: false });
  await handleEvent(mention("bob", { comment: "c2" }), service);
  assert.equal((await service.count(as("bob"))).unread, 1);
  assert.deepEqual((await published("notifications.preference.changed")).map((event) => event.subject), ["bob", "bob"]);

  // The organization turns push off: the page still shows what happens, phones get nothing.
  await service.prefer(as("bob"), { app: "office", inApp: true, push: true });
  await configuration.change("notifications.push.enabled", "organization", { organization: "default" }, { value: false, expectedVersion: 0, actor: "hedy" });
  await handleEvent(mention("bob", { comment: "c3" }), service);
  await work();
  assert.deepEqual([(await service.count(as("bob"))).unread, (await pushes()).length, (await service.preferences(as("bob"))).pushAllowed], [2, 0, false]);
});

test("a person reads, unreads and removes their own notifications, a page at a time, and what was read is not sent", async (context) => {
  const { service, work, clock, published, repository, close } = await setUp();
  context.after(close);
  for (const comment of ["c1", "c2", "c3"]) { await handleEvent(mention("bob", { comment }), service); clock.now += 1000; }
  const first = await service.list(as("bob"), { limit: 2 });
  assert.deepEqual([first.notifications.length, first.unread, first.next], [2, 3, first.notifications[1].id]);
  const rest = await service.list(as("bob"), { limit: 2, before: first.next });
  assert.deepEqual([rest.notifications.length, rest.next], [1, undefined]);
  const ids = [...first.notifications, ...rest.notifications].map((entry) => entry.id);

  // Read in the page before the phone was reached: the phone is not told (PAT-07).
  await service.register(mobile("bob"), pixel);
  assert.deepEqual(await service.read(as("bob"), { ids: [ids[0]] }), { changed: [ids[0]], unread: 2 });
  await work();
  assert.deepEqual((await pushes()).map((push) => push.payload.notification).sort(), [ids[1], ids[2]].sort());
  assert.deepEqual(await service.read(as("bob"), { ids: [ids[0]], read: false }), { changed: [ids[0]], unread: 3 });
  assert.deepEqual((await service.read(as("bob"), { all: true })).unread, 0);
  await assert.rejects(service.read(as("bob"), {}), { code: "invalid_input" });
  // Carol cannot mark or remove Bob's.
  assert.deepEqual(await service.read(as("carol"), { ids, read: false }), { changed: [], unread: 0 });
  assert.deepEqual(await service.remove(as("carol"), ids), { removed: [], unread: 0 });
  assert.deepEqual(await service.remove(as("bob"), [ids[2]]), { removed: [ids[2]], unread: 0 });
  assert.deepEqual((await published("notifications.notification.read")).map((event) => [event.subject, (event.data as { state: string }).state]), [["bob", "read"], ["bob", "unread"], ["bob", "read"], ["bob", "removed"]]);

  // What a module takes back is gone from the lists while unread; old notifications are swept after the organization's days.
  await handleEvent(mention("carol", { comment: "c9" }), service);
  await service.withdraw(as("ada"), "place:drive.file:f1:comment:c9");
  assert.equal((await service.count(as("carol"))).unread, 0);
  clock.now += 31 * 86_400_000;
  await service.list(as("bob"), {});
  assert.deepEqual(await repository.list("default", "bob", { limit: 10 }), []);
});

test("per-resource subscriptions filter muted comments and track comment/edit followers", async (context) => {
  const { service, published, close } = await setUp();
  context.after(close);
  const file = { type: "drive.file", id: "doc-42" };

  // Defaults apply when not customized and do not clutter the customized list.
  assert.deepEqual(await service.getResourceSubscription(as("bob"), file), { resource: file, comments: "yours", edits: "none" });
  assert.deepEqual(await service.listResourceSubscriptions(as("bob"), "drive.file"), []);

  // Following all comments and edits registers the user as a subscriber and publishes an inbox event.
  const followed = await service.setResourceSubscription(as("bob"), { resource: file, comments: "all", edits: "all" });
  assert.equal(followed.comments, "all");
  assert.equal(followed.edits, "all");
  assert.deepEqual(await service.resourceSubscribers("default", file, "comments"), ["bob"]);
  assert.deepEqual(await service.resourceSubscribers("default", file, "edits"), ["bob"]);
  assert.equal((await service.listResourceSubscriptions(as("bob"), "drive.file")).length, 1);

  // Content edit notification reaches Bob while edits === "all".
  const editHit = await service.notify(as("ada"), {
    recipients: ["bob"], app: "office", category: "edit", actor: "ada", key: "doc-edit:doc-42:1",
    resource: file, title: { id: "notifications.documentEdited", params: { actor: { person: "ada" } } },
  });
  assert.deepEqual(editHit.told, ["bob"]);

  // Setting comments to "none" and edits to "none" suppresses office comment, reply, mention and edit alerts on this file.
  await service.setResourceSubscription(as("bob"), { resource: file, comments: "none", edits: "none" });
  assert.deepEqual(await service.resourceSubscribers("default", file, "comments"), []);
  assert.deepEqual(await service.resourceSubscribers("default", file, "edits"), []);
  const mutedComment = await service.notify(as("ada"), {
    recipients: ["bob"], app: "office", category: "reply", actor: "ada", key: "comment-reply:doc-42:c1",
    resource: file, title: { id: "notifications.commentReply", params: { actor: { person: "ada" } } },
  });
  assert.deepEqual(mutedComment.told, []);
  const mutedMention = await service.notify(as("ada"), {
    recipients: ["bob"], app: "office", category: "mention", actor: "ada", key: "mention:doc-42:c2",
    resource: file, title: { id: "notifications.mention.title", params: { where: "comment", actor: { person: "ada" } } },
  });
  assert.deepEqual(mutedMention.told, []);
  const mutedEdit = await service.notify(as("ada"), {
    recipients: ["bob"], app: "office", category: "edit", actor: "ada", key: "doc-edit:doc-42:2",
    resource: file, title: { id: "notifications.documentEdited", params: { actor: { person: "ada" } } },
  });
  assert.deepEqual(mutedEdit.told, []);

  // Resetting to defaults removes the customization row.
  await service.setResourceSubscription(as("bob"), { resource: file, comments: "yours", edits: "none" });
  assert.deepEqual(await service.listResourceSubscriptions(as("bob"), "drive.file"), []);
  assert.equal((await published("notifications.subscription.changed")).length, 3);
});
