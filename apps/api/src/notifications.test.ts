import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import type { DeviceView, NotificationPage, NotificationPreferences, PushPayload } from "@open-workspace/core/notification";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Notifications through the server as it is put together (K3): an app signed in for a person registers their phone
 * over MCP, a module publishes a mention, the worker hands the event to the notifications module, and the push leaves
 * for the stand-in of the push services (tests/support), started as a process of its own. Every capability is served
 * over HTTP and over MCP. The package's acceptance, with the whole server: a mention reaches a phone that is closed,
 * a revoked device gets nothing, and the notification is rendered in the recipient's language and zone.
 */

interface Push { service: string; token: string; title: string; body?: string; payload: PushPayload; type?: string }
interface Setup { endpoints: Record<string, string>; values: Record<string, string>; secrets: Record<string, string> }

const standInPath = fileURLToPath(new URL("../../../tests/support/push-services.mjs", import.meta.url));
let standIn: { url: string; setup: Setup; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [standInPath], { stdio: ["ignore", "pipe", "inherit"] });
  const line = await new Promise<string>((resolve) => createInterface({ input: child.stdout! }).once("line", resolve));
  const url = `http://127.0.0.1:${(JSON.parse(line) as { port: number }).port}`;
  standIn = { url, setup: await (await fetch(`${url}/stub/setup`)).json() as Setup, stop: () => child.kill() };
});
after(() => standIn.stop());
const pushes = async () => (await fetch(`${standIn.url}/stub/pushes`)).json() as Promise<Push[]>;
const reset = () => fetch(`${standIn.url}/stub/reset`, { method: "POST" });

async function until<T>(what: () => T | Promise<T>, done: (value: T) => boolean, timeout = 10_000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await what();
    if (done(value)) return value;
    if (Date.now() > end) throw new Error(`Waited ${timeout} ms in vain; last: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
const settled = (ms = 700) => new Promise((resolve) => setTimeout(resolve, ms));
const plain = (text: string | undefined) => (text ?? "").replace(/[  ]/g, " ").replace(/\b0(\d:)/g, "$1");

async function workspace(context: TestContext, database: "sqlite" | "postgres", calls = false) {
  await reset();
  const chat: Record<string, string> = {};
  if (calls) {
    const { createHomeserver } = await import(new URL("../../../tests/support/matrix-homeserver.mjs", import.meta.url).href);
    const key = "native-call-matrix-fixture";
    const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat" });
    const port = await matrix.listen(0);
    context.after(() => matrix.close());
    Object.assign(chat, { WORKSPACE_CHAT_MATRIX_URL: `http://127.0.0.1:${port}`, WORKSPACE_CHAT_MATRIX_JWT_KEY: key });
  }
  const pg = database === "postgres" ? await startTestPostgres() : undefined;
  let server: Awaited<ReturnType<typeof accountsServer>>;
  try {
    server = await accountsServer(context, {
      WORKSPACE_MODULES: "files,drive,admin,authorization,organization,localization,notifications,notificationsfixture" + (calls ? ",rtc,chat" : ""),
      WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_TESTING: "1",
      ...chat,
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    });
  } catch (error) {
    await pg?.stop();
    throw error;
  }
  if (pg) context.after(() => pg.stop());
  const tool = async <T>(name: string, input: object, headers: Headers): Promise<{ isError?: boolean; value: T }> => {
    const result = (await server.mcp("tools/call", { name, arguments: input }, headers)).body.result as { isError?: boolean; content: { text: string }[] };
    return { ...(result.isError ? { isError: true } : {}), value: (result.isError ? result.content[0].text : JSON.parse(result.content[0].text)) as T };
  };
  const ok = async <T>(id: string, input: object, headers: Headers): Promise<T> => {
    const answer = await server.capability(id, input, headers);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const hedy = await server.person("hedy", "owner");
  // The organization's own credentials for every service, and the providers pointed at the stand-in.
  for (const [key, value] of [...Object.entries(standIn.setup.values), ...Object.entries(standIn.setup.secrets)]) await ok("admin.setting.change", { key, value, expectedVersion: 0 }, hedy);
  await ok("notificationsfixture.push.point", { endpoints: standIn.setup.endpoints }, hedy);
  // These scenarios are about what is told and to which phone, not when: the organization tells a mention at once.
  // The delay before a mention is told, its undo and its cancellation are in mention-delay.test.ts (MN1).
  await ok("admin.setting.change", { key: "notifications.mention.delaySeconds", value: 0, expectedVersion: 0 }, hedy);
  return { ...server, tool, ok, hedy };
}

const iphone = { service: "apns", token: "apns-token-of-bobs-iphone", voipToken: "pushkit-token-of-bobs-iphone", appId: "org.example.workspace", name: "Bob's iPhone" };

for (const database of ["sqlite", "postgres"] as const) {
test(database + ": a mention reaches a phone that is closed, in the recipient's language and zone, and a revoked device gets nothing", async (context) => {
  const { person, app, tool, ok, capability } = await workspace(context, database);
  const ada = await person("ada", "member");
  const bob = await person("bob", "member");
  // Bob reads Chinese and lives in Shanghai.
  await ok("localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: 0 }, formatLocale: { value: "zh-CN", expectedVersion: 0 }, timeZone: { value: "Asia/Shanghai", expectedVersion: 0 } } }, bob);

  // The app on Bob's phone signed in for him (K1) and registers the phone over MCP; then it is closed.
  const phone = await app("Workspace for iOS", bob);
  const status = await tool<{ push: boolean; services: Record<string, boolean>; payloadVersion: number }>("notifications_status_get", {}, phone.headers);
  assert.deepEqual([status.value.push, status.value.services.apns, status.value.services.fcm, status.value.payloadVersion], [true, true, true, 1]);
  const registered = await tool<DeviceView>("notifications_device_register", iphone, phone.headers);
  assert.equal(registered.isError, undefined, JSON.stringify(registered.value));
  assert.deepEqual([registered.value.service, registered.value.voip, registered.value.client?.name], ["apns", true, "Workspace for iOS"]);
  assert.equal(JSON.stringify(registered.value).includes(iphone.token), false, "the token is never shown");

  // Ada mentions Bob in a comment: the module publishes its event, and that is all it does.
  await ok("notificationsfixture.mention.create", { user: "bob", file: "f1", comment: "c1" }, ada);
  const [push] = await until(pushes, (received) => received.length >= 1);
  assert.deepEqual([push.service, push.token, push.type, push.title], ["apns", iphone.token, "alert", "ada在评论中提到了你"]);
  // Bob's list has it, over HTTP as on the page and over MCP as for a program, rendered for the one who reads.
  const listed = await ok<NotificationPage>("notifications.notification.list", {}, bob);
  assert.deepEqual([listed.unread, listed.notifications[0].title, listed.notifications[0].link, listed.notifications[0].app], [1, "ada在评论中提到了你", "/d/f1", "notificationsfixture"]);
  assert.deepEqual(push.payload, { v: 1, kind: "notification", notification: listed.notifications[0].id, workspace: "default", app: "notificationsfixture", category: "mention", link: "/d/f1", unread: 1, level: "P2" });
  assert.deepEqual((await tool<{ unread: number }>("notifications_notification_count", {}, phone.headers)).value, { unread: 1 });
  // Nobody else's list: Ada has none, and cannot mark Bob's.
  assert.equal((await ok<NotificationPage>("notifications.notification.list", {}, ada)).notifications.length, 0);
  assert.deepEqual((await ok<{ changed: string[] }>("notifications.notification.read", { ids: [listed.notifications[0].id] }, ada)).changed, []);

  // A meeting planned in Tokyo, told through the port: Bob reads his own wall clock, with Tokyo's beside it.
  await ok("notificationsfixture.meeting.invite", { users: ["bob"], title: "Review", start: "2026-11-24T01:00:00.000Z", timeZone: "Asia/Tokyo", key: "meeting-1" }, ada);
  const invitation = (await until(pushes, (received) => received.length >= 2))[1];
  assert.equal(invitation.title, "ada邀请你参加Review");
  assert.match(plain(invitation.body), /^开始时间：11月24日周二 9:00（GMT\+9 10:00）$/);

  // Bob takes the app's access back: the device it registered is revoked, and the next mention reaches no phone.
  const grants = await ok<{ grant: string; name: string }[]>("identity.app.list", {}, bob);
  await ok("identity.app.revoke", { grant: grants.find((entry) => entry.name === "Workspace for iOS")!.grant }, bob);
  await ok("notificationsfixture.mention.create", { user: "bob", file: "f1", comment: "c2" }, ada);
  await until(() => ok<NotificationPage>("notifications.notification.list", {}, bob), (page) => page.unread === 3);
  await until(() => ok<DeviceView[]>("notifications.device.list", {}, bob), (devices) => devices[0]?.revokedBy === "grant");
  await settled();
  assert.equal((await pushes()).length, 2);
  // The token no longer opens the endpoint either.
  assert.equal((await capability("notifications.device.list", {}, phone.headers)).status, 401);
});

test(database + ": a person's notifications over HTTP and MCP: read, unread, remove, choices per app, devices, and a test notification", async (context) => {
  const { person, app, tool, ok, capability, mcp } = await workspace(context, database);
  const ada = await person("ada", "member");
  const bob = await person("bob", "member");
  const assistant = await app("Bob's assistant", bob);

  // Every capability is a tool, by the same name with underscores.
  const listed: string[] = [];
  let cursor: string | undefined;
  do {
    const response = await mcp("tools/list", cursor ? { cursor } : {}, assistant.headers);
    listed.push(...response.body.result.tools.map((tool: { name: string }) => tool.name).filter((name: string) => name.startsWith("notifications_")));
    cursor = response.body.result.nextCursor;
  } while (cursor);
  // The notices are listed for everyone and refused to all but administrators (K3).
  assert.deepEqual(listed.sort(), [
    "notifications_attention_act", "notifications_attention_collapse", "notifications_attention_create", "notifications_attention_digest",
    "notifications_attention_dismiss", "notifications_attention_get", "notifications_attention_kinds", "notifications_attention_list", "notifications_attention_mutekind",
    "notifications_attention_nextcard", "notifications_attention_open", "notifications_attention_preferences_get", "notifications_attention_preferences_update",
    "notifications_attention_present", "notifications_attention_restore", "notifications_attention_snooze",
    "notifications_device_list", "notifications_device_register", "notifications_device_revoke", "notifications_device_unregister",
    // A person's own held mentions, listed and undone by programs as by the page (MN1).
    "notifications_mention_pending", "notifications_mention_undo",
    "notifications_notice_list", "notifications_notice_send", "notifications_notification_count", "notifications_notification_list",
    "notifications_notification_read", "notifications_notification_remove", "notifications_notification_test", "notifications_preference_get", "notifications_preference_update", "notifications_status_get",
    "notifications_subscription_get", "notifications_subscription_list", "notifications_subscription_set",
  ]);
  // Nobody reads notifications without signing in.
  assert.equal((await capability("notifications.notification.list", {}, {})).status, 401);

  for (const comment of ["c1", "c2", "c3"]) await ok("notificationsfixture.mention.create", { user: "bob", file: "f1", comment }, ada);
  const page = await until(() => tool<NotificationPage>("notifications_notification_list", { limit: 2 }, assistant.headers), (answer) => answer.value.unread === 3);
  assert.deepEqual([page.value.notifications.length, typeof page.value.next], [2, "string"]);
  const rest = await ok<NotificationPage>("notifications.notification.list", { before: page.value.next }, bob);
  const ids = [...page.value.notifications, ...rest.notifications].map((entry) => entry.id);
  assert.equal(ids.length, 3);
  assert.deepEqual((await tool<{ changed: string[]; unread: number }>("notifications_notification_read", { ids: [ids[0]] }, assistant.headers)).value, { changed: [ids[0]], unread: 2 });
  assert.deepEqual(await ok("notifications.notification.read", { ids: [ids[0]], read: false }, bob), { changed: [ids[0]], unread: 3 });
  assert.deepEqual(await ok("notifications.notification.remove", { ids: [ids[2]] }, bob), { removed: [ids[2]], unread: 2 });
  assert.equal((await ok<{ unread: number }>("notifications.notification.read", { all: true }, bob)).unread, 0);
  await ok("notifications.attention.dismiss", { id: ids[0] }, bob);
  const dismissed = await tool<{ items: { id: string }[] }>("notifications_attention_list", { status: "dismissed" }, assistant.headers);
  assert.deepEqual(dismissed.value.items.map(item => item.id), [ids[0]]);
  assert.equal((await capability("notifications.attention.restore", { id: ids[0] }, ada)).status, 404);
  assert.equal((await tool<{ state: string }>("notifications_attention_restore", { id: ids[0] }, bob)).value.state, "seen");
  await ok("notifications.attention.dismiss", { id: ids[0] }, bob);
  assert.equal((await ok<{ state: string }>("notifications.attention.restore", { id: ids[0] }, bob)).state, "seen");
  // Naming none is refused with what is missing.
  const refused = await capability("notifications.notification.read", {}, bob);
  assert.deepEqual([refused.status, refused.body.code], [400, "invalid_input"]);

  // What each app may tell: off for the list, the fixture's mentions tell Bob nothing.
  const choices = await tool<NotificationPreferences>("notifications_preference_get", {}, assistant.headers);
  assert.deepEqual(choices.value.apps.find((entry) => entry.app === "notificationsfixture"), { app: "notificationsfixture", inApp: true, push: true });
  const changed = await ok<NotificationPreferences>("notifications.preference.update", { app: "notificationsfixture", inApp: false }, bob);
  assert.deepEqual(changed.apps.find((entry) => entry.app === "notificationsfixture"), { app: "notificationsfixture", inApp: false, push: false });
  await ok("notificationsfixture.mention.create", { user: "bob", file: "f1", comment: "c4" }, ada);
  await settled();
  assert.equal((await ok<{ unread: number }>("notifications.notification.count", {}, bob)).unread, 0);

  // Devices: registered over HTTP by the person, listed, tested, removed; nobody removes another's.
  assert.equal((await capability("notifications.device.register", iphone, bob)).status, 403);
  const device = await ok<DeviceView>("notifications.device.register", { service: "fcm", token: "fcm-token-of-bobs-pixel", appId: "org.example.workspace", name: "Bob's Pixel" }, assistant.headers);
  assert.deepEqual((await tool<DeviceView[]>("notifications_device_list", {}, assistant.headers)).value.map((entry) => entry.name), ["Bob's Pixel"]);
  const sent = await ok<{ notification: string }>("notifications.notification.test", {}, bob);
  const [push] = await until(pushes, (received) => received.length >= 1);
  assert.deepEqual([push.service, push.title, push.payload.notification], ["fcm", "Test notification", sent.notification]);
  assert.equal((await capability("notifications.device.revoke", { device: device.id }, ada)).status, 404);
  assert.equal((await tool<DeviceView>("notifications_device_revoke", { device: device.id }, assistant.headers)).value.revokedBy, "person");
  await ok("notifications.notification.test", {}, bob);
  await settled();
  assert.equal((await pushes()).length, 1);
});

test(database + ": real Chat calls reach iOS, Android and OEM push workers and stop on answer or cancellation (RAT-31)", async context => {
  const { person, app, ok, hedy, capability, database: store } = await workspace(context, database, true);
  const bob = await person("bob", "member"), ada = await person("ada", "member");
  const native = (await app("Bob's native client", bob)).headers;
  assert.equal((await capability("notifications.gateway.check", {}, bob)).status, 403);
  assert.deepEqual(await ok("notifications.gateway.check", {}, hedy), { state: "ready" });
  const mainland = { service: "apns", token: "mainland-iphone-token", appId: iphone.appId, name: "Mainland iPhone" };
  const variants = ["fcm", "huawei", "honor", "xiaomi", "oppo", "vivo"].map(service => ({
    service, token: service + "-native-device", appId: "org.example.workspace", name: service,
  }));
  for (const device of [iphone, mainland, ...variants]) await ok("notifications.device.register", device, native);
  const room = await ok<{ id: string }>("chat.conversation.create", { kind: "direct", people: ["bob"] }, ada);
  for (const ending of ["answer", "cancel"]) {
    const gateway = ending === "cancel";
    if (gateway) await ok("admin.setting.change", { key: "notifications.oemCalls.enabled", value: true, expectedVersion: 0 }, hedy);
    assert.deepEqual((await ok<{ manufacturerCalls: object }>("notifications.status.get", {}, native)).manufacturerCalls, { enabled: gateway, configured: true });
    const { call } = await ok<{ call: { id: string } }>("chat.call.start", { conversation: room.id }, ada);
    const current = async () => (await ok<{ invitations: { call: string }[] }>("rtc.call.ringing", {}, native)).invitations.map(item => item.call);
    assert.deepEqual(await current(), [call.id]);
    const forCall = (state: string) => async () => (await pushes()).filter(push => push.payload.call?.id === call.id && push.payload.call.state === state);
    const rings = await until(forCall("ringing"), items => items.length >= 8);
    assert.deepEqual(rings.map(push => push.token).sort(), [iphone.voipToken, mainland.token, ...variants.map(device => device.token)].sort());
    assert.equal(rings.filter(push => push.type === "manufacturer-call").length, gateway ? 5 : 0);
    assert.ok(rings.every(push => push.payload.call!.expiresAt! > Date.now()));
    const { incomingCalls } = await import(new URL("../../../docs/protocols/rtc/incoming.mjs", import.meta.url).href);
    const shown: string[] = [], dismissed: string[] = [];
    const phone = incomingCalls({ workspace: "default", list: () => ok("rtc.call.ringing", {}, native),
      show: (ring: { id: string }) => shown.push(ring.id), end: (id: string) => dismissed.push(id) });
    context.after(() => phone.close());
    phone.push(rings[0].payload);
    phone.push(rings[0].payload);
    assert.deepEqual(shown, [call.id], "one native call UI per invitation");
    if (ending === "answer") await ok("rtc.call.answer", { call: call.id, accept: true }, bob);
    else await ok("rtc.call.leave", { call: call.id }, ada);
    assert.deepEqual(await current(), [], "any device can reconcile a lost or delayed stop from the workspace");
    await until(async () => { await phone.refresh(); return dismissed; }, ids => ids.includes(call.id));
    const stopDevices = gateway ? variants : variants.filter(device => device.service !== "oppo" && device.service !== "vivo");
    const stops = await until(forCall("stopped"), items => items.length >= 2 + stopDevices.length);
    assert.deepEqual(stops.map(push => push.token).sort(), [iphone.token, mainland.token, ...stopDevices.map(device => device.token)].sort());
    assert.equal(stops.filter(push => push.type === "manufacturer-call").length, gateway ? 5 : 0);
    assert.ok(stops.filter(push => push.service === "apns").every(push => push.type === "background"));
    assert.equal(stops[0].payload.call?.expiresAt, rings[0].payload.call?.expiresAt);
    phone.push(stops[0].payload);
    phone.push(rings[0].payload);
    assert.deepEqual(shown, [call.id], "a delayed ring cannot restart a finished invitation");
    if (ending === "answer") await ok("rtc.call.end", { call: call.id }, ada);
  }
  await ok("admin.setting.change", { key: "notifications.oemCalls.token", value: "invalid-test-token", expectedVersion: 1 }, hedy);
  assert.deepEqual(await ok("notifications.gateway.check", {}, hedy), { state: "rejected" });
  const { call } = await ok<{ call: { id: string } }>("chat.call.start", { conversation: room.id }, ada);
  const link = `/#/meet/call/${call.id}`;
  const rows = await until(() => ok<NotificationPage>("notifications.notification.list", {}, bob), page => page.notifications.some(row => row.link === link));
  const notification = rows.notifications.find(row => row.link === link)!;
  const deliveries = await until(() => store.notifications.deliveries(notification.id), entries => entries.length === 8);
  assert.equal(deliveries.filter(entry => entry.state === "failed").length, 5);
  assert.deepEqual((await pushes()).filter(push => push.payload.call?.id === call.id).map(push => push.service).sort(), ["apns", "apns", "fcm"]);
  await ok("rtc.call.leave", { call: call.id }, ada);
});

test(database + ": a push test reports only the caller's safe provider receipts, including rejection", async context => {
  const { person, app, ok, capability } = await workspace(context, database);
  const ada = await person("ada", "member"), bob = await person("bob", "member");
  const native = (await app("Bob's phone", bob)).headers;
  await ok("notifications.device.register", iphone, native);
  const bad = { service: "fcm", token: "retired-android-registration", appId: iphone.appId, name: "Old Android" };
  await ok("notifications.device.register", bad, native);
  await fetch(`${standIn.url}/stub/script`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: bad.token, responses: [{ gone: true }] }) });
  const { notification } = await ok<{ notification: string }>("notifications.notification.test", {}, bob);
  assert.equal((await capability("notifications.status.get", { test: notification }, ada)).status, 404);
  const read = () => ok<{ test: { service: string; state: string }[] }>("notifications.status.get", { test: notification }, bob);
  const report = await until(read, current => current.test.every(device => device.state !== "pending"));
  assert.deepEqual(report.test.map(device => [device.service, device.state]).sort(), [["apns", "accepted"], ["fcm", "gone"]]);
  assert.ok(!JSON.stringify(report).includes(iphone.token) && !JSON.stringify(report).includes(bad.token));
});

test(database + ": a call rings on a closed phone through the port and stops when it is answered elsewhere", async (context) => {
  const { person, ok, app } = await workspace(context, database);
  const ada = await person("ada", "member");
  const bob = await person("bob", "member");
  await ok("notifications.device.register", iphone, (await app("Calls on iOS", bob)).headers);
  await ok("notificationsfixture.call.ring", { users: ["bob"], call: "call-1" }, ada);
  const [ring] = await until(pushes, (received) => received.length >= 1);
  assert.deepEqual([ring.type, ring.token, ring.payload.kind, ring.payload.call?.state, ring.payload.call?.caller?.name], ["voip", iphone.voipToken, "call", "ringing", "ada"]);
  await ok("notificationsfixture.call.ring", { users: ["bob"], call: "call-1", stop: true }, ada);
  const stop = (await until(pushes, (received) => received.length >= 2))[1];
  assert.deepEqual([stop.type, stop.token, stop.payload.call?.state], ["background", iphone.token, "stopped"]);
  assert.equal((await ok<NotificationPage>("notifications.notification.list", {}, bob)).notifications.length, 0);
});

test(database + ": a delayed provider result preserves device removal, token transfers and a fresh registration", async (context) => {
  const { person, app, ok, database: store } = await workspace(context, database);
  const first = await person("first", "member");
  const next = await person("next", "member");
  const firstPhone = (await app("First mobile", first)).headers;
  const nextPhone = (await app("Next mobile", next)).headers;
  const control = (name: string, body: object) => fetch(standIn.url + "/stub/" + name, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const waiting = async () => await (await fetch(standIn.url + "/stub/waiting")).json() as string[];
  for (const change of ["remove", "transfer", "renew"] as const) {
    const registration = { ...iphone, token: "held-" + change };
    const registered = await ok<DeviceView>("notifications.device.register", registration, firstPhone);
    let later: DeviceView | undefined;
    if (change === "remove") {
      await until(Date.now, (time) => time > registered.createdAt);
      later = await ok<DeviceView>("notifications.device.register", { ...iphone, token: "later-phone" }, firstPhone);
    }
    await control("script", { token: registration.token, responses: [{ hold: true, gone: change !== "remove" }] });
    const queued = await ok<{ notification: string }>("notifications.notification.test", {}, first);
    let renewed: DeviceView | undefined;
    try {
      await until(waiting, (tokens) => tokens.includes(registration.token));
      if (change === "remove") {
        await ok("notifications.device.unregister", { device: registered.id }, first);
        await ok("notifications.device.unregister", { device: later!.id }, first);
      }
      else renewed = await ok<DeviceView>("notifications.device.register", registration, change === "transfer" ? nextPhone : firstPhone);
    } finally { await control("release", {}); }
    await until(() => store.notifications.deliveries(queued.notification), (rows) => rows.some((row) => row.device === registered.id));
    const devices = await ok<DeviceView[]>("notifications.device.list", {}, first);
    if (change === "remove") {
      assert.equal(devices.find((d) => d.id === registered.id)?.revokedBy, "person");
      assert.equal((await pushes()).some((push) => push.token === "later-phone"), false);
    } else if (change === "transfer") {
      assert.equal(devices.some((d) => d.id === registered.id), false);
      const received = await ok<DeviceView[]>("notifications.device.list", {}, next);
      assert.ok(received.some((d) => d.id === renewed?.id && d.revokedAt === undefined));
    } else {
      assert.ok(devices.some((d) => d.id === renewed?.id && d.revokedAt === undefined));
    }
  }
});

test(database + ": per-resource comment and edit notification subscriptions work over HTTP and MCP", async (context) => {
  const { person, app, ok, tool, capability } = await workspace(context, database);
  const bob = await person("bob", "member");
  const carol = await person("carol", "member");
  const assistant = await app("Bob's assistant", bob);
  const created = await ok<{ id: string }>("drive.folder.create", { name: "Quarterly Notes" }, bob);
  const resource = { resourceType: "drive.file", resourceId: created.id };

  // Default state via HTTP
  const initial = await ok<{ comments: string; edits: string }>("notifications.subscription.get", resource, bob);
  assert.deepEqual({ comments: initial.comments, edits: initial.edits }, { comments: "yours", edits: "none" });

  // Customize via HTTP, verify via MCP
  const updated = await ok<{ comments: string; edits: string }>("notifications.subscription.set", { ...resource, comments: "all", edits: "all" }, bob);
  assert.deepEqual({ comments: updated.comments, edits: updated.edits }, { comments: "all", edits: "all" });
  const viaMcp = await tool<{ subscriptions: { resource: { type: string; id: string }; comments: string; edits: string }[] }>("notifications_subscription_list", { resourceType: "drive.file" }, assistant.headers);
  assert.equal(viaMcp.isError, undefined);
  assert.equal(viaMcp.value.subscriptions.length, 1);
  assert.deepEqual(viaMcp.value.subscriptions[0].resource, { type: "drive.file", id: created.id });
  assert.equal(viaMcp.value.subscriptions[0].comments, "all");
  assert.equal(viaMcp.value.subscriptions[0].edits, "all");

  // Another person without access to the file cannot subscribe to it
  const denied = await capability("notifications.subscription.set", { ...resource, comments: "all", edits: "all" }, carol);
  assert.ok(denied.status === 403 || denied.status === 404, `expected 403/404, got ${denied.status}`);

  // Reset via MCP back to defaults and verify it drops from the customized list
  const resetRes = await tool("notifications_subscription_set", { ...resource, comments: "yours", edits: "none" }, assistant.headers);
  assert.equal(resetRes.isError, undefined);
  const afterReset = await ok<{ subscriptions: unknown[] }>("notifications.subscription.list", { resourceType: "drive.file" }, bob);
  assert.deepEqual(afterReset.subscriptions, []);
});
}
