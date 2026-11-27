import assert from "node:assert/strict";
import { createServer, type AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import type { MailSenderView, NoticeView, NotificationPage } from "@open-workspace/core/notification";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * The workspace's own mail and administrators' notices through the server as it is put together (K3, the owner's
 * decision of 2026-11-25), on SQLite and PostgreSQL, over HTTP and MCP:
 *
 * - Nothing leaves until the organization's administrators choose how: an invitation then waits for its address, as
 *   before, and a test message is refused with not_configured. Chosen, an SMTP relay (a stand-in here, on this
 *   machine) gets the invitation from no-reply at the organization's primary verified domain, by a task; Admin's state
 *   says when the last message left and why the last one could not.
 * - A notice an administrator writes once reaches a group with the groups it holds, in each reader's list in their own
 *   language, and by mail through the organization's own mail server (the test fixture's stand-in of one); a notice
 *   sent without the bell reaches no list. Each is a declared event and in the audit log; members cannot send one.
 */

interface Received { from: string; to: string; data: string }
const received: Received[] = [];
let relayPort = 0;
const relay = createServer((socket) => {
  let buffer = "";
  let from = "";
  let to = "";
  let data: string[] | undefined;
  const say = (line: string) => socket.write(`${line}\r\n`);
  say("220 relay ready");
  socket.on("error", () => undefined);
  socket.on("data", (chunk) => {
    buffer += chunk.toString("latin1");
    let end: number;
    while ((end = buffer.indexOf("\r\n")) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (data) {
        if (line === ".") { received.push({ from, to, data: data.join("\r\n") }); data = undefined; say("250 queued"); } else data.push(line);
        continue;
      }
      const verb = line.split(" ")[0].toUpperCase();
      if (verb === "EHLO") socket.write("250-relay\r\n250 AUTH PLAIN\r\n");
      else if (verb === "AUTH") say(Buffer.from(line.split(" ")[2] ?? "", "base64").toString("utf8") === "\u0000relay@acme.test\u0000app-password" ? "235 ok" : "535 no");
      else if (verb === "MAIL") { from = /<([^>]*)>/.exec(line)?.[1] ?? ""; say("250 ok"); }
      else if (verb === "RCPT") { to = /<([^>]*)>/.exec(line)?.[1] ?? ""; say(to.endsWith("@refused.test") ? "550 5.1.1 no such user" : "250 ok"); }
      else if (verb === "DATA") { data = []; say("354 go on"); }
      else if (verb === "QUIT") { say("221 bye"); socket.end(); }
      else say("502 unknown");
    }
  });
});
before(() => new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", () => { relayPort = (relay.address() as AddressInfo).port; resolve(); })));
after(() => relay.close());

async function until<T>(what: () => T | Promise<T>, done: (value: T) => boolean, timeout = 15_000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await what();
    if (done(value)) return value;
    if (Date.now() > end) throw new Error(`Waited ${timeout} ms in vain; last: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
const textOf = (data: string) => Buffer.from((data.split("Content-Transfer-Encoding: base64\r\n\r\n")[1] ?? "").split("\r\n--")[0].replace(/\r\n/g, ""), "base64").toString("utf8");

async function workspace(context: TestContext, database: "sqlite" | "postgres") {
  received.length = 0;
  const pg = database === "postgres" ? await startTestPostgres() : undefined;
  let server: Awaited<ReturnType<typeof accountsServer>>;
  try {
    server = await accountsServer(context, {
      WORKSPACE_MODULES: "files,drive,admin,authorization,organization,localization,notifications,outbound,notificationsfixture",
      WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_TESTING: "1",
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
  /**
   * A tool that reaches outside the workspace, called by an app for its person: the app is asked first, its person
   * confirms signed in, and the same call then runs (AGP-031).
   */
  const confirmed = async <T>(name: string, input: object, headers: Headers, who: Headers, mailed = false): Promise<{ isError?: boolean; value: T }> => {
    const asked = await server.mcp("tools/call", { name, arguments: input }, headers);
    const request = asked.body.result?.structuredContent?.detail?.request as { id: string } | undefined;
    assert.ok(asked.body.result?.isError && request, `${name} was not asked about first: ${JSON.stringify(asked.body)}`);
    // Where the organization's mail goes through the relay, the person is told by mail too, with the link that decides
    // it: that mail leaves first, so that what this test reads of the relay afterwards is the act's alone.
    if (mailed) await until(() => received, (mail) => mail.some((entry) => /asks you to confirm an act/.test(entry.data) && entry.data.includes("Auto-Submitted")));
    await ok("workspace.request.decide", { id: request.id, decision: "approve" }, who);
    return tool<T>(name, input, headers);
  };
  const hedy = await server.person("hedy", "owner");
  const versions = new Map<string, number>();
  const set = async (key: string, value: unknown) => {
    const state = await ok<{ own: { version: number } }>("admin.setting.change", { key, value, expectedVersion: versions.get(key) ?? 0 }, hedy);
    versions.set(key, state.own.version);
  };
  const verify = (domain: string, at: number) => server.database.organization.putDomain({ domain, workspace: "default", verification: "v", addedAt: at, verifiedAt: at });
  // Each test sets the fixture's server as it needs it; it is shared by the process.
  await ok("notificationsfixture.server.offer", { ready: false }, hedy);
  await ok("notificationsfixture.mail.catch", { on: false }, hedy);
  return { ...server, tool, confirmed, ok, hedy, set, verify };
}

for (const database of ["sqlite", "postgres"] as const) {
test(database + ": the workspace's own mail leaves only as the organization chose, by a task, from its primary domain, over HTTP and MCP", async (context) => {
  const { tool, confirmed, ok, capability, person, app, hedy, set, verify, database: store } = await workspace(context, database);
  const bob = await person("bob", "member");

  // Nothing chosen: Admin says so and why, a test is refused, and an invitation waits for its address as before.
  let view = await ok<MailSenderView>("outbound.sender.get", {}, hedy);
  assert.deepEqual([view.route, view.state, view.from], ["off", "not_configured", undefined]);
  assert.match(view.reason!, /No way to send is chosen/);
  const refused = await capability("outbound.message.test", { to: "hedy@example.com" }, hedy);
  assert.equal(refused.body.code, "not_configured", JSON.stringify(refused.body));
  const waiting = await ok<{ link?: string }>("organization.invitation.create", { email: "first@example.com" }, hedy);
  assert.equal(waiting.link, undefined);
  // How the organization's mail leaves is its administrators' to see.
  assert.equal((await capability("outbound.sender.get", {}, bob)).status, 403);

  // Two domains verified: the first is the primary one, and the mail is from no-reply there, under the organization's name.
  await verify("acme.test", 1_000);
  await verify("acme.example", 2_000);
  await set("outbound.route", "smtp");
  await set("outbound.smtp.host", "127.0.0.1");
  await set("outbound.smtp.port", relayPort);
  await set("outbound.smtp.security", "none");
  await set("outbound.smtp.user", "relay@acme.test");
  await set("outbound.smtp.password", "app-password");
  view = await ok<MailSenderView>("outbound.sender.get", {}, hedy);
  assert.deepEqual([view.state, view.from?.address, view.from?.addressFrom, view.domains, view.verified], ["ready", "no-reply@acme.test", "domain", ["acme.test", "acme.example"], true]);
  assert.equal(view.smtp.password, true);
  assert.equal(JSON.stringify(view).includes("app-password"), false);
  assert.deepEqual(view.records.find((record) => record.purpose === "dmarc"), { purpose: "dmarc", type: "TXT", name: "_dmarc.acme.test", value: "v=DMARC1; p=none; rua=mailto:dmarc-reports@acme.test" });

  // An invitation now leaves by mail, through a task, with its single-use link.
  await ok("organization.invitation.create", { email: "newcomer@example.com" }, hedy);
  const [invited] = await until(() => received, (mail) => mail.length >= 1);
  assert.deepEqual([invited.from, invited.to], ["no-reply@acme.test", "newcomer@example.com"]);
  assert.match(textOf(invited.data), /\/#\/join\/[A-Za-z0-9_-]{20,}/);
  assert.match(invited.data, /^From: ".+" <no-reply@acme\.test>$/m);

  // Over MCP, once the organization opens administration to apps: the state, and a test to an address that is refused.
  const administrator = await app("Hedy's administration client", hedy, "read write administer");
  assert.equal((await tool("outbound_sender_get", {}, administrator.headers)).isError, true);
  await set("workspace.mcpAdministration", true);
  const tested = await confirmed<{ task: string; from: string }>("outbound_message_test", { to: "nobody@refused.test" }, administrator.headers, hedy, true);
  assert.equal(tested.isError, undefined, JSON.stringify(tested.value));
  assert.equal(tested.value.from, "no-reply@acme.test");
  const failing = await until(() => tool<MailSenderView>("outbound_sender_get", {}, administrator.headers), (answer) => answer.value.state === "failing");
  assert.match(failing.value.lastFailure!.reason, /550 5\.1\.1 no such user/);
  // A test that reaches the relay makes it ready again.
  await ok("outbound.message.test", { to: "hedy@example.com" }, hedy);
  const isTest = (entry: Received) => entry.to === "hedy@example.com" && /^Subject: Test message from /m.test(entry.data);
  assert.ok((await until(() => received, (mail) => mail.some(isTest))).some(isTest));
  await until(() => ok<MailSenderView>("outbound.sender.get", {}, hedy), (answer) => answer.state === "ready" && answer.lastSent !== undefined);

  // Every message is a declared event without its words, and in the audit log.
  const events = await store.work.outbox.list({ workspace: "default", limit: 100 });
  const sent = events.filter((event) => event.type === "outbound.message.sent");
  assert.ok(sent.length >= 2);
  assert.ok(events.some((event) => event.type === "outbound.message.failed" && (event.data as { final: boolean }).final));
  assert.equal(JSON.stringify(sent).includes("join"), false);
  const audited = await store.work.audit.list({ workspace: "default", capability: "outbound.message.send", limit: 20 });
  assert.ok(audited.some((record) => record.outcome === "done") && audited.some((record) => record.outcome !== "done"));
});

test(database + ": a notice reaches a group in each reader's language, in their list and by mail through the organization's server, over HTTP and MCP", async (context) => {
  const { tool, confirmed, ok, capability, person, app, hedy, set, verify, database: store } = await workspace(context, database);
  const bob = await person("bob", "member");
  const carol = await person("carol", "member");
  const dan = await person("dan", "member");
  await ok("localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: 0 } } }, bob);
  // Sales holds Bob and the group Support, which holds Carol; Dan is in neither.
  const sales = await ok<{ id: string }>("organization.group.save", { name: "Sales" }, hedy);
  const support = await ok<{ id: string }>("organization.group.save", { name: "Support" }, hedy);
  await ok("organization.group.add", { id: sales.id, kind: "user", member: "bob" }, hedy);
  await ok("organization.group.add", { id: sales.id, kind: "group", member: support.id }, hedy);
  await ok("organization.group.add", { id: support.id, kind: "user", member: "carol" }, hedy);
  // The organization's own mail server, offered by a module (the fixture's stand-in, as Mail would offer Stalwart).
  await verify("acme.test", 1_000);
  await ok("notificationsfixture.server.offer", { ready: true }, hedy);
  await set("outbound.route", "server");
  const view = await ok<MailSenderView>("outbound.sender.get", {}, hedy);
  assert.deepEqual([view.state, view.server.offered, view.server.ready, view.server.host], ["ready", true, true, "mail.example.test"]);
  assert.deepEqual(view.records.map((record) => [record.purpose, record.name, record.value]), [
    ["spf", "acme.test", "v=spf1 a:mail.example.test ~all"],
    ["dkim", "ow._domainkey.acme.test", "v=DKIM1; k=ed25519; p=11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo="],
    ["dmarc", "_dmarc.acme.test", "v=DMARC1; p=none; rua=mailto:dmarc-reports@acme.test"],
  ]);

  // Written once, in English, over HTTP; the words around it are each reader's.
  const notice = await ok<NoticeView>("notifications.notice.send", {
    audience: { kind: "group", id: sales.id }, title: "Office closed on Friday", text: "The office is closed on Friday for maintenance.", channels: ["bell", "mail"],
  }, hedy);
  assert.deepEqual([notice.state, notice.audience, notice.channels, notice.author.id], ["sending", { kind: "group", id: sales.id, name: "Sales" }, ["bell", "mail"], "hedy"]);
  const bobs = await until(() => ok<NotificationPage>("notifications.notification.list", {}, bob), (page) => page.notifications.length === 1);
  assert.match(bobs.notifications[0].title, /^.+：Office closed on Friday$/u);
  assert.deepEqual([bobs.notifications[0].app, bobs.notifications[0].body, bobs.unread], ["notices", "The office is closed on Friday for maintenance.", 1]);
  const carols = await until(() => ok<NotificationPage>("notifications.notification.list", {}, carol), (page) => page.notifications.length === 1);
  assert.match(carols.notifications[0].title, /^.+: Office closed on Friday$/);
  assert.equal((await ok<NotificationPage>("notifications.notification.list", {}, dan)).notifications.length, 0);
  // By mail, through the organization's server, from no-reply at its domain, each in its reader's language.
  const mails = await until(() => ok<{ sent: { to: string; subject: string; text: string; language: string; from: { address: string } }[] }>("notificationsfixture.server.list", {}, hedy), (answer) => answer.sent.length >= 2);
  const byAddress = new Map(mails.sent.map((mail) => [mail.to, mail]));
  assert.deepEqual([byAddress.get("bob@example.com")?.language, byAddress.get("carol@example.com")?.language], ["zh-CN", "en-US"]);
  assert.equal(byAddress.get("bob@example.com")?.from.address, "no-reply@acme.test");
  assert.match(byAddress.get("bob@example.com")!.text, /你收到此邮件/);
  const sent = await until(() => ok<{ notices: NoticeView[] }>("notifications.notice.list", {}, hedy), (answer) => answer.notices[0]?.state === "sent");
  assert.equal(sent.notices[0].recipients, 2);

  // Over MCP, by an app Hedy let administer for her: to one person, to their phones only. Nothing shows in Dan's list.
  const assistant = await app("Hedy's assistant", hedy, "read write administer");
  const pushed = await confirmed<NoticeView>("notifications_notice_send", { audience: { kind: "person", id: "dan" }, title: "Your laptop is ready", text: "Collect it at the desk.", channels: ["push"], urgency: "high" }, assistant.headers, hedy);
  assert.equal(pushed.isError, undefined, JSON.stringify(pushed.value));
  assert.deepEqual([pushed.value.audience.name, pushed.value.urgency], ["dan", "high"]);
  const listed = await until(() => tool<{ notices: NoticeView[] }>("notifications_notice_list", { limit: 1 }, assistant.headers), (answer) => answer.value.notices[0]?.state === "sent");
  assert.equal(listed.value.notices[0].recipients, 1);
  assert.deepEqual(await ok("notifications.notification.count", {}, dan), { unread: 0 });

  // Members send none, over either way in; an unknown group is refused before anything is kept.
  assert.equal((await capability("notifications.notice.send", { audience: { kind: "organization" }, title: "Hi", text: "Hi", channels: ["bell"] }, bob)).status, 403);
  const bobsAssistant = await app("Bob's assistant", bob, "read write");
  assert.equal((await tool("notifications_notice_send", { audience: { kind: "organization" }, title: "Hi", text: "Hi", channels: ["bell"] }, bobsAssistant.headers)).isError, true);
  assert.equal((await capability("notifications.notice.list", {}, bob)).status, 403);
  assert.equal((await capability("notifications.notice.send", { audience: { kind: "group", id: "nowhere" }, title: "Hi", text: "Hi", channels: ["bell"] }, hedy)).status, 404);
  assert.equal((await ok<{ notices: NoticeView[] }>("notifications.notice.list", {}, hedy)).notices.length, 2);

  // Declared events, without the words; the commands in the audit log with who sent them.
  const events = await store.work.outbox.list({ workspace: "default", limit: 200 });
  assert.deepEqual(events.filter((event) => event.type === "notifications.notice.created").map((event) => (event.data as { audience: string }).audience).sort(), ["group", "person"]);
  assert.equal(events.filter((event) => event.type === "notifications.notice.sent").length, 2);
  assert.equal(JSON.stringify(events.filter((event) => event.type.startsWith("notifications.notice."))).includes("Friday"), false);
  const audited = await store.work.audit.list({ workspace: "default", capability: "notifications.notice.send", limit: 20 });
  assert.deepEqual(audited.filter((record) => record.outcome === "done").map((record) => record.actor.id), ["hedy", "hedy"]);
});
}
