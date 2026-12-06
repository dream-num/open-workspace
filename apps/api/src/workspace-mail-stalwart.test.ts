import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { recipientInbox } from "./testing-mail-inbox.ts";
import { fileURLToPath } from "node:url";
import { stalwartClient } from "@open-workspace/mail-server/stalwart";
import type { MailSenderView } from "@open-workspace/core/notification";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * The workspace's own mail through the organization's own Stalwart (E1 offering its instance to K3's OUTBOUND_MAIL),
 * through the server as it is put together, on SQLite and PostgreSQL, over HTTP and MCP. The instance is the JMAP
 * stand-in of tests/support, not Stalwart.
 *
 * - With the route "the organization's own mail server" chosen, Mail offers its Stalwart: until Stalwart is configured
 *   for the organization the route is not ready and says why, and a test message is refused with not_configured.
 * - Configured and answering, it is ready; a test message (HTTP) and an invitation reach their mailboxes on the
 *   instance from the sender's address, by the sender's task, each told as outbound.message.sent with route server.
 * - Over MCP, a test message to a domain the local test refuses fails with the instance's answer, and one that is
 *   taken makes the route ready again.
 * - Without the Mail module nothing offers the route, and the sender says so.
 */

const SECRET = "outbound-route-test-secret";
const SENDER = "no-reply@openworkspace.test";
const standIn = fileURLToPath(new URL("../../../tests/support/jmap-server.mjs", import.meta.url));

async function launch(context: TestContext) {
  const child = spawn(process.execPath, [standIn], { env: { ...process.env, PORT: "0", JMAP_SEED: "1", STALWART_RECOVERY_ADMIN: `admin:${SECRET}` }, stdio: ["ignore", "pipe", "inherit"] });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

/** The messages in a mailbox of the stand-in, read as the instance's administrator acting as it. */
async function inbox(url: string, address: string, secret = SECRET) {
  const authorization = `Basic ${Buffer.from(`${address}%admin:${secret}`).toString("base64")}`;
  const session = await (await fetch(`${url}/.well-known/jmap`, { headers: { authorization } })).json() as { primaryAccounts: Record<string, string> };
  const accountId = session.primaryAccounts["urn:ietf:params:jmap:mail"];
  const response = await fetch(`${url}/jmap/`, {
    method: "POST", headers: { authorization, "content-type": "application/json" },
    body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], methodCalls: [
      ["Email/query", { accountId }, "q"], ["Email/get", { accountId, "#ids": { resultOf: "q", name: "Email/query", path: "/ids" }, fetchTextBodyValues: true }, "g"],
    ] }),
  });
  const answer = await response.json() as { methodResponses: [string, { list?: { subject: string; from: { email: string }[]; bodyValues?: Record<string, { value: string }> }[] }, string][] };
  return answer.methodResponses[1][1].list ?? [];
}

async function until<T>(what: () => T | Promise<T>, done: (value: T) => boolean, timeout = 15_000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await what();
    if (done(value)) return value;
    if (Date.now() > end) throw new Error(`Waited ${timeout} ms in vain; last: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function workspace(context: TestContext, database: "sqlite" | "postgres", modules: string) {
  const pg = database === "postgres" ? await startTestPostgres() : undefined;
  let server: Awaited<ReturnType<typeof accountsServer>>;
  try {
    server = await accountsServer(context, {
      WORKSPACE_MODULES: modules, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    });
  } catch (error) {
    await pg?.stop();
    throw error;
  }
  if (pg) context.after(() => pg.stop());
  const ok = async <T>(id: string, input: object, headers: Headers): Promise<T> => {
    const answer = await server.capability(id, input, headers);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const hedy = await server.person("hedy", "owner");
  // A test message leaves the workspace, so Hedy's app is asked first; she approves, and the same call is made again (AGP-031).
  const tool = async <T>(name: string, input: object, headers: Headers): Promise<{ isError?: boolean; value: T }> => {
    const result = (await server.mcp("tools/call", { name, arguments: input }, headers)).body.result as { isError?: boolean; content: { text: string }[]; structuredContent?: unknown };
    if (result.isError && await server.confirm(result.structuredContent, hedy)) return tool<T>(name, input, headers);
    return { ...(result.isError ? { isError: true } : {}), value: (result.isError ? result.content[0].text : JSON.parse(result.content[0].text)) as T };
  };
  const versions = new Map<string, number>();
  const set = async (key: string, value: unknown) => {
    const state = await ok<{ own: { version: number } }>("admin.setting.change", { key, value, expectedVersion: versions.get(key) ?? 0 }, hedy);
    versions.set(key, state.own.version);
  };
  return { ...server, ok, tool, hedy, set };
}

const MODULES = "files,drive,office,admin,authorization,organization,localization,notifications,outbound,mail";

for (const database of ["sqlite", "postgres"] as const) {
  test(`${database}: the workspace's own mail leaves through the organization's Stalwart once it is configured, over HTTP and MCP`, { skip: database === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (context) => {
    const url = await launch(context);
    const { ok, tool, capability, app, hedy, set, database: store } = await workspace(context, database, MODULES);
    await store.organization.putDomain({ domain: "acme.test", workspace: "default", verification: "v", addedAt: 1_000, verifiedAt: 1_000 });
    await set("outbound.route", "server");

    // Mail offers its Stalwart, which is not configured: the route is not ready, and says why.
    let view = await ok<MailSenderView>("outbound.sender.get", {}, hedy);
    assert.deepEqual([view.state, view.server.offered, view.server.module, view.server.ready], ["not_configured", true, "mail", false]);
    assert.match(view.server.reason!, /no mail server: an administrator connects its Stalwart in Admin › Apps › Mail/);
    assert.equal(view.reason, view.server.reason);
    const refused = await capability("outbound.message.test", { to: "alice@openworkspace.test" }, hedy);
    assert.equal(refused.body.code, "not_configured", JSON.stringify(refused.body));

    // Configured: the local test instance, on this machine, answers; the sender's address is at its domain.
    await set("mail.stalwart.mode", "test");
    await set("mail.stalwart.url", url);
    await set("mail.stalwart.secret", SECRET);
    await set("outbound.from.address", SENDER);
    view = await ok<MailSenderView>("outbound.sender.get", {}, hedy);
    assert.deepEqual([view.state, view.server.ready, view.server.host, view.from?.address, view.from?.addressFrom], ["ready", true, undefined, SENDER, "setting"]);
    assert.equal(JSON.stringify(view).includes(SECRET), false);

    // Over HTTP: a test message reaches Alice's mailbox on the instance, from the sender's address.
    const tested = await ok<{ task: string; from: string }>("outbound.message.test", { to: "alice@openworkspace.test" }, hedy);
    assert.equal(tested.from, SENDER);
    const [arrived] = await until(() => inbox(url, "alice@openworkspace.test"), (list) => list.length >= 1);
    assert.match(arrived.subject, /^Test message from /);
    assert.deepEqual(arrived.from.map((entry) => entry.email), [SENDER]);
    await until(() => ok<MailSenderView>("outbound.sender.get", {}, hedy), (answer) => answer.lastSent !== undefined);

    // An invitation leaves the same way, with its single-use link.
    const doc = await ok<{ id: string }>("office.document.create", { kind: "doc", name: "Private partner notes" }, hedy);
    await ok("organization.invitation.create", { email: "bob@openworkspace.test", destination: { type: "drive.file", id: doc.id } }, hedy);
    const [invited] = await until(() => inbox(url, "bob@openworkspace.test"), (list) => list.length >= 1);
    const message = Object.values(invited.bodyValues ?? {}).map((part) => part.value).join("\n");
    assert.match(message, /\/#\/join\/[A-Za-z0-9_-]{20,}/);
    assert.ok(!message.includes(doc.id) && !message.includes("Private partner notes"));

    const invitationTask = await until(async () => (await store.work.tasks.list({ workspace: "default", states: ["done"], limit: 100 }))
      .find((task) => task.kind === "outbound.message.send" && (task.input as { to: string }).to === "bob@openworkspace.test"), Boolean);
    assert.ok(invitationTask);

    // Hedy confirms in the app. A separate email copy of her confirmation would also update the sender's health.
    await set("notifications.mail.enabled", false);
    // Over MCP, once the organization opens administration to apps: a domain the local test refuses fails with its answer.
    await set("workspace.mcpAdministration", true);
    const administrator = await app("Hedy's administration client", hedy, "read write administer");
    const outside = await tool<{ task: string; from: string }>("outbound_message_test", { to: "someone@example.com" }, administrator.headers);
    assert.equal(outside.isError, undefined, JSON.stringify(outside.value));
    await until(() => store.work.tasks.get(outside.value.task), (task) => task?.state === "failed");
    const failing = await until(() => tool<MailSenderView>("outbound_sender_get", {}, administrator.headers), (answer) => answer.value.state === "failing");
    assert.match(failing.value.lastFailure!.reason, /refused someone@example\.com: 550 5\.7\.1/);
    // One that the instance takes makes the route ready again.
    const again = await tool<{ task: string; from: string }>("outbound_message_test", { to: "alice@openworkspace.test" }, administrator.headers);
    assert.equal(again.isError, undefined, JSON.stringify(again.value));
    assert.equal(again.value.from, SENDER);
    await until(() => inbox(url, "alice@openworkspace.test"), (list) => list.length >= 2);
    await until(() => store.work.tasks.get(again.value.task), (task) => task?.state === "done");
    await until(() => tool<MailSenderView>("outbound_sender_get", {}, administrator.headers), (answer) => answer.value.state === "ready");

    // Each message is a declared event with its route and none of its words.
    const events = await store.work.outbox.list({ workspace: "default", limit: 100 });
    const sent = events.filter((event) => event.type === "outbound.message.sent");
    assert.deepEqual(sent.map((event) => (event.data as { message: string }).message).sort(), [tested.task, invitationTask.id, again.value.task].sort());
    assert.ok(sent.every((event) => (event.data as { route: string }).route === "server"));
    const failure = events.find((event) => event.type === "outbound.message.failed" && (event.data as { message: string }).message === outside.value.task);
    assert.deepEqual(failure?.data, { message: outside.value.task, route: "server", final: true, reason: failing.value.lastFailure!.reason });
    assert.equal(JSON.stringify(events.filter((event) => event.type.startsWith("outbound."))).includes("join"), false);
  });
}

test("without the Mail module nothing offers the organization's own mail server, and the sender says so", async (context) => {
  const { ok, hedy, set } = await workspace(context, "sqlite", "files,drive,admin,authorization,organization,localization,notifications,outbound");
  await set("outbound.route", "server");
  const view = await ok<MailSenderView>("outbound.sender.get", {}, hedy);
  assert.deepEqual([view.state, view.server.offered, view.server.ready], ["not_configured", false, false]);
  assert.match(view.reason!, /No app offers the organization's own mail server/);
});


/** Use the checksum-verified Stalwart release when requested. Ordinary CI exercises the same workflow with a local JMAP fixture. */
async function localMailInstance(context: TestContext) {
  if (process.env.WORKSPACE_TEST_STALWART !== "1") return { url: await launch(context), secret: SECRET, bobPassword: "bob-secret", alicePassword: "alice-secret" };
  const { addMailTest, releaseUrl, startMailTest, waitForMailTest, STALWART } = await import(new URL("../../server/mail.testing.mjs", import.meta.url).href);
  const data = await mkdtemp(join(tmpdir(), "ows-application-mail-"));
  context.after(() => rm(data, { recursive: true, force: true }));
  const archive = process.env.WORKSPACE_TEST_STALWART_ARCHIVE;
  const asset = STALWART.assets[`${process.platform}-${process.arch}`];
  const checkedFetch = archive && asset ? async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    String(input) === releaseUrl(STALWART.version, asset.file) ? new Response(await readFile(archive)) : fetch(input, init) : undefined;
  const connection = await addMailTest({ data, fetch: checkedFetch, loadClient: () => import("@open-workspace/mail-server/stalwart"), log: () => {} });
  const child = await startMailTest(data, {});
  assert.ok(child);
  context.after(async () => { if (child.exitCode === null) { const ended = once(child, "exit"); child.kill("SIGTERM"); await ended; } });
  await waitForMailTest(child, connection);
  return { url: `http://127.0.0.1:${connection.port}`, secret: connection.secret as string, bobPassword: connection.passwords.bob as string, alicePassword: connection.passwords.alice as string };
}

for (const database of ["sqlite", "postgres"] as const) test(`${database}: SUT-08 delivers one localized first-day message to the newly bound personal inbox`, {
  skip: database === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL, timeout: 120_000,
}, async context => {
  const { url, secret } = await localMailInstance(context);
  const { ok, hedy, set, person, app, tool, database: store } = await workspace(context, database, MODULES);
  const bob = await person("bob", "member");
  await set("mail.stalwart.mode", "test");
  await set("mail.stalwart.url", url);
  await set("mail.stalwart.secret", secret);
  await set("outbound.from.address", SENDER);
  await set("outbound.route", "server");
  await set("workspace.mcpAdministration", true);
  await set("notifications.mail.enabled", false);
  await ok("localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: 0 } } }, bob);
  const administrator = await app("First-day administration", hedy, "read write administer");
  const binding = { user: "bob", address: "bob@openworkspace.test", bound: true };
  const started = Date.now();
  await ok("mail.admin.binding.set", binding, hedy);
  const repeated = await tool("mail_admin_binding_set", binding, administrator.headers);
  assert.equal(repeated.isError, undefined, JSON.stringify(repeated.value));
  const ours = (address: string) => inbox(url, address, secret).then(list => list.filter(message => message.subject === "欢迎来到你的 Open Workspace"));
  const arrived = await until(() => ours(binding.address), list => list.length > 0, 55_000);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 60_000);
  context.diagnostic(`The personal inbox contained the welcome after ${elapsed} ms.`);
  assert.equal(arrived.length, 1);
  assert.equal(arrived[0].from[0].email, SENDER);
  const text = Object.values(arrived[0].bodyValues ?? {}).map(part => part.value).join("\n");
  for (const destination of ["guide", "people", "home"]) assert.ok(text.includes(`/#/first-day/default/${destination}`));
  assert.doesNotMatch(text, /#\/join\/|#\/recover\//);
  const deliveries = await until(() => store.work.tasks.list({ workspace: "default", states: ["done"], limit: 100 }), rows =>
    rows.some(task => task.idempotencyKey?.includes("mail.first-day:")));
  assert.equal(deliveries.filter(task => task.idempotencyKey?.includes("mail.first-day:")).length, 1);
  assert.equal((await ours("alice@openworkspace.test")).length, 0);
  // An administrator may keep outbound mail off. The already installed local Inbox still receives the welcome.
  await set("outbound.route", "off");
  const local = { user: "hedy", address: "alice@openworkspace.test", bound: true };
  const localStart = Date.now();
  await ok("mail.admin.binding.set", local, hedy);
  await ok("mail.admin.binding.set", local, hedy);
  const localWelcome = await until(() => inbox(url, local.address, secret).then(list => list.filter(message => message.subject === "Welcome to your Open Workspace")), list => list.length > 0, 55_000);
  assert.equal(localWelcome.length, 1);
  assert.equal(localWelcome[0].from[0].email, "postmaster@openworkspace.test");
  assert.ok(Date.now() - localStart < 60_000);
  context.diagnostic(`The local-only inbox contained its welcome after ${Date.now() - localStart} ms with the outbound route off.`);
  const allTasks = await store.work.tasks.list({ workspace: "default", states: ["done", "waiting", "running"], limit: 100 });
  assert.equal(allTasks.filter(task => task.kind === "outbound.message.send" && (task.input as { to: string }).to === local.address).length, 0);
  let loseReply = true;
  const client = stalwartClient({ url, user: "admin", secret }, { fetch: async (input, init) => {
    const response = await fetch(input, init);
    if (loseReply && typeof init?.body === "string" && JSON.parse(init.body).methodCalls?.some(([method]: [string]) => method === "Email/set")) {
      loseReply = false;
      await response.arrayBuffer();
      throw new Error("The test connection ended after the mailbox kept the welcome.");
    }
    return response;
  } });
  const sample = { subject: "A retried welcome", text: "Open your workspace", language: "en-US" };
  await assert.rejects(client.welcomeLocal(local.address, "test-recovery", sample));
  await client.welcomeLocal(local.address, "test-recovery", sample, true);
  assert.equal((await inbox(url, local.address, secret)).filter(message => message.subject === sample.subject).length, 1);
});

/** A separate mail client reads the real recipient's Inbox using that person's own local mailbox login. */

for (const database of ["sqlite", "postgres"] as const) test(`${database}: APT-04 a guest receives one booking, Meet and private change link in their own inbox`, {
  skip: database === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL, timeout: 120_000,
}, async context => {
  const mailbox = await localMailInstance(context);
  const { ok, hedy, set, call, database: store } = await workspace(context, database, `${MODULES},calendar,todos,rtc,meet`);
  await set("mail.stalwart.mode", "test");
  await set("mail.stalwart.url", mailbox.url);
  await set("mail.stalwart.secret", mailbox.secret);
  await set("outbound.from.address", SENDER);
  await set("outbound.route", "server");
  const read = await recipientInbox(mailbox.url, "bob@openworkspace.test", mailbox.bobPassword);
  const date = new Date(Date.now() + 4 * 86_400_000).toISOString().slice(0, 10);
  const calendar = "primary:hedy", title = "Guest appointment";
  const { id, version } = await ok<{ id: string; version: number }>("calendar.appointment.create", { calendar, settings: {
    title, timeZone: "UTC", durationMinutes: 30, minimumLeadMinutes: 0, advanceDays: 14, bufferMinutes: 0,
    windows: [{ weekday: new Date(`${date}T12:00:00Z`).getUTCDay() || 7, startMinute: 540, endMinute: 570 }],
  } }, hedy);
  const live = await ok<{ publicId: string; version: number }>("calendar.appointment.publish", { calendar, id, expectedVersion: version }, hedy);
  const issued = await call("POST", `/workspace-api/bookings/${live.publicId}/challenge`, {});
  assert.equal(issued.status, 200);
  const challengeMatch = /What is (\d+) \+ (\d+)\?/.exec(String(issued.body.prompt ?? ""));
  assert.ok(challengeMatch);
  const guest = {
    requestId: randomUUID(), expectedVersion: live.version, start: `${date}T09:00:00Z`, name: "Bob", email: "bob@openworkspace.test",
    challenge: { nonce: String(issued.body.nonce), token: String(issued.body.token), answer: String(Number(challengeMatch![1]) + Number(challengeMatch![2])) },
  };
  const reserve = () => call("POST", `/workspace-api/bookings/${live.publicId}`, guest);
  const tasks = async () => (await store.work.tasks.list({ workspace: "default", limit: 100 })).filter(task => task.kind === "outbound.message.send");
  const before = new Set((await tasks()).map(task => task.id));
  const first = await reserve();
  assert.equal(first.status, 200);
  const replay = await reserve();
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, first.body);
  const confirmations = async () => (await read()).filter(email => email.subject === `${title} — booking confirmation`);
  await until(async () => (await confirmations()).length, count => count > 0);
  await until(async () => (await tasks()).filter(task => !before.has(task.id)).map(task => task.state),
    states => states.length === 1 && states[0] === "done");
  const messages = await confirmations();
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].from.map(item => item.email), [SENDER]);
  assert.deepEqual(messages[0].to.map(item => item.email), [guest.email]);
  const text = Object.values(messages[0].bodyValues).map(part => part.value).join("\n");
  const meet = /#\/meet\/([a-z]{3}-[a-z]{4}-[a-z]{3})/.exec(text)?.[1];
  const token = /#\/bookings\/manage\/([A-Za-z0-9_-]{43})/.exec(text)?.[1];
  assert.ok(meet && token);
  const { meeting } = await ok<{ meeting: { id: string; host: { id: string } } }>("meet.meeting.get", { code: meet }, hedy);
  assert.equal(meeting.host.id, "hedy");
  const list = await ok<{ occurrences: { event: string }[] }>("calendar.event.list", { calendars: [calendar], from: `${date}T00:00:00Z`, to: `${date}T23:59:59Z`, timeZone: "UTC" }, hedy);
  assert.equal(list.occurrences.length, 1);
  const event = await ok<{ attachments: object[] }>("calendar.event.get", { event: list.occurrences[0].event }, hedy);
  assert.deepEqual(event.attachments, [{ type: "meet.meeting", id: meeting.id }]);
  const changed = await call("POST", "/workspace-api/bookings/manage/cancel", { token });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.cancelled, true);
});

for (const database of ["sqlite", "postgres"] as const) test(`${database}: GAT-12 delivers localized invitations and occurrence cancellations to separate native inboxes`, {
  skip: process.env.WORKSPACE_TEST_STALWART !== "1" || (database === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL), timeout: 120_000,
}, async context => {
  const mail = await localMailInstance(context);
  const { ok, hedy, set, person, database: store } = await workspace(context, database, `${MODULES},calendar,todos`);
  await set("mail.stalwart.mode", "test");
  await set("mail.stalwart.url", mail.url);
  await set("mail.stalwart.secret", mail.secret);
  await set("outbound.from.address", SENDER);
  await set("outbound.route", "server");

  async function guest(id: string, password: string, language: string, zone: string) {
    const headers = await person(id, "member");
    const email = `${id}@openworkspace.test`;
    await store.accounts.putUser({ id, name: id, email }, Date.now(), true);
    await ok("localization.preferences.update", { changes: {
      uiLocale: { value: language, expectedVersion: 0 }, formatLocale: { value: language, expectedVersion: 0 },
      timeZone: { value: zone, expectedVersion: 0 },
    } }, headers);
    return { email, language, read: await recipientInbox(mail.url, email, password) };
  }
  const alice = await guest("alice", mail.alicePassword, "en-US", "America/New_York");
  const bob = await guest("bob", mail.bobPassword, "zh-CN", "Asia/Shanghai");
  const title = "Winter planning";
  const when = { kind: "zoned", start: "2026-12-03T09:00", end: "2026-12-03T10:00", timeZone: "Europe/London" };
  const event = await ok<{ id: string; version: number }>("calendar.event.create", {
    title, time: when, recurrence: "FREQ=WEEKLY;COUNT=3", attendees: ["alice", "bob"],
  }, hedy);

  async function received(reader: typeof alice, subject: string, method: "REQUEST" | "CANCEL", localTime: RegExp) {
    const messages = await until(async () => (await reader.read()).filter(message => message.subject === subject), found => found.length > 0);
    assert.equal(messages.length, 1);
    const message = messages[0];
    assert.deepEqual(message.from.map(entry => entry.email), [SENDER]);
    assert.deepEqual(message.to.map(entry => entry.email), [reader.email]);
    const parts = message.bodyStructure.subParts ?? [];
    const text = parts.find(part => part.type === "text/plain");
    const calendar = parts.find(part => part.type === "text/calendar");
    assert.ok(text?.partId && calendar?.partId, "An independent mail client can read both the text and the calendar invitation");
    assert.deepEqual(text.language, [reader.language]);
    assert.match(message.bodyValues[text.partId].value.replace(/[  ]/g, " "), localTime);
    assert.match(calendar["header:Content-Type"] ?? "", new RegExp(`(?:^|;)\\s*method="?${method}"?(?:;|$)`, "i"));
    const ics = message.bodyValues[calendar.partId].value.replace(/\r?\n /g, "");
    assert.ok(ics.includes(`METHOD:${method}`));
    assert.ok(ics.includes(`UID:${event.id}@open-workspace`));
    return ics;
  }

  const aliceInvite = await received(alice, "hedy invited you to “Winter planning”", "REQUEST", /Dec 3.*4:00 AM/);
  const bobInvite = await received(bob, "hedy邀请您参加“Winter planning”", "REQUEST", /12月3日.*17:00/);
  for (const ics of [aliceInvite, bobInvite]) assert.match(ics, /RRULE:FREQ=WEEKLY;COUNT=3/);

  await ok("calendar.event.delete", { event: event.id, scope: "this", recurrenceId: "2026-12-10T09:00:00", expectedVersion: event.version }, hedy);
  const aliceCancel = await received(alice, "hedy cancelled one occurrence of “Winter planning”", "CANCEL", /Dec 10.*4:00 AM/);
  const bobCancel = await received(bob, "hedy取消了“Winter planning”中的一次", "CANCEL", /12月10日.*17:00/);
  for (const ics of [aliceCancel, bobCancel]) {
    assert.match(ics, /RECURRENCE-ID;TZID=Europe\/London:20261210T090000/);
    assert.match(ics, /STATUS:CANCELLED/);
    assert.doesNotMatch(ics, /RRULE:/);
  }
  for (const reader of [alice, bob]) assert.equal((await reader.read()).filter(message => message.subject.includes(title)).length, 2);
});
