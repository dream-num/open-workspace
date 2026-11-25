import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { memoryAudit } from "@open-workspace/server-core/audit";
import { memoryConfiguration } from "@open-workspace/server-core/config/memory";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import { createEvents } from "@open-workspace/server-core/events";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import type { OutboundMessage } from "@open-workspace/server-core/outbound-mail";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { memoryNotifications } from "../memory.ts";
import { createSender, outboundEvents } from "./sender.ts";
import { outboundSettings } from "./settings.ts";
import { writeMessage } from "./smtp.ts";

/*
 * The workspace's own mail (K3, the owner's decision of 2026-11-25): nothing leaves until an organization chose how;
 * then each message is queued, handed to the SMTP relay or the organization's own server from no-reply at its primary
 * domain under its name, audited, told as an event without its words, and forgotten once sent. A refusal is kept with
 * its reason for Admin, tried again when it may help and given up when it cannot.
 */

interface Received { from: string; to: string; data: string; user?: string }
const received: Received[] = [];
let relayPort = 0;
const relay = createServer((socket) => {
  let buffer = "";
  let user: string | undefined;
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
        if (line === ".") { received.push({ from, to, data: data.join("\r\n"), ...(user ? { user } : {}) }); data = undefined; say("250 2.0.0 queued"); }
        else data.push(line.startsWith("..") ? line.slice(1) : line);
        continue;
      }
      const verb = line.split(" ")[0].toUpperCase();
      if (verb === "EHLO") socket.write("250-relay\r\n250 AUTH PLAIN LOGIN\r\n");
      else if (verb === "AUTH") {
        const [, name, password] = Buffer.from(line.split(" ")[2] ?? "", "base64").toString("utf8").split("\u0000");
        if (name === "relay@acme.test" && password === "app-password") { user = name; say("235 2.7.0 ok"); } else say("535 5.7.8 bad credentials");
      } else if (verb === "MAIL") { from = /<([^>]*)>/.exec(line)?.[1] ?? ""; say("250 ok"); }
      else if (verb === "RCPT") {
        to = /<([^>]*)>/.exec(line)?.[1] ?? "";
        if (to.endsWith("@refused.test")) say("550 5.1.1 no such user");
        else if (to.endsWith("@busy.test")) say("451 4.3.0 try again later");
        else say("250 ok");
      } else if (verb === "DATA") { data = []; say("354 go on"); }
      else if (verb === "QUIT") { say("221 bye"); socket.end(); }
      else say("502 unknown");
    }
  });
});
before(() => new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", () => { relayPort = (relay.address() as AddressInfo).port; resolve(); })));
after(() => relay.close());

const admin: ExecutionContext = { workspace: "default", role: "admin", actor: { id: "hedy", name: "Hedy", kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: randomUUID() };
/** The text part of a message as the relay got it. */
const textOf = (data: string) => {
  const part = data.split("Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n")[1] ?? "";
  return Buffer.from(part.split("\r\n--")[0].replace(/\r\n/g, ""), "base64").toString("utf8");
};

async function setUp() {
  received.length = 0;
  const repository = memoryNotifications();
  const tasks = createTasks({ repository: memoryTasks() });
  const events = createEvents({ outbox: memoryOutbox(), tasks });
  events.declare("outbound", outboundEvents);
  const published: { type: string; data: Record<string, unknown> }[] = [];
  events.listen((event) => { published.push({ type: event.type, data: event.data as Record<string, unknown> }); });
  const configuration = await memoryConfiguration(outboundSettings);
  const sealed = new Map<string, string>();
  const secrets: SecretStore = {
    async write(value, reference) { const key = reference ?? `secret:${randomUUID()}`; if (value) sealed.set(key, value); else sealed.delete(key); return key; },
    async read(reference) { return sealed.get(reference); },
  };
  const audit = memoryAudit();
  const sender = createSender({ configuration, tasks, repository, secrets, events, audit });
  const versions = new Map<string, number>();
  const set = async (key: string, value: unknown) => {
    const state = await configuration.change(key, "organization", { organization: "default" }, { value, expectedVersion: versions.get(key) ?? 0, actor: "hedy" });
    versions.set(key, state.version);
  };
  const work = async () => { for (let pass = 0; pass < 3; pass += 1) { await tasks.tick(); await tasks.idle(); } };
  return { sender, set, work, tasks, sealed, audit, published, repository };
}

const relayAt = async (set: (key: string, value: unknown) => Promise<void>) => {
  await set("outbound.route", "smtp");
  await set("outbound.smtp.host", "127.0.0.1");
  await set("outbound.smtp.port", relayPort);
  await set("outbound.smtp.security", "none");
  await set("outbound.smtp.user", "relay@acme.test");
  await set("outbound.smtp.password", "app-password");
};

test("without a way chosen nothing is queued, and whoever asks is told not_configured", async () => {
  const { sender, set, tasks } = await setUp();
  sender.port.register({ organizations: { organization: async () => ({ name: "Acme", domains: ["acme.test", "acme.example"] }) } });
  assert.equal(await sender.port.ready("default"), false);
  assert.equal(await sender.port.ready(), false, "mail of no organization is not sent");
  await assert.rejects(sender.port.send({ workspace: "default", to: "bob@example.test", subject: "Hello", text: "Hi" }), (error) => isWorkspaceError(error) && error.code === "not_configured");
  await assert.rejects(sender.port.send({ to: "bob@example.test", subject: "Hello", text: "Hi" }), (error) => isWorkspaceError(error) && error.code === "not_configured");
  assert.equal((await tasks.list({ workspace: "default", limit: 10 })).length, 0);
  const view = await sender.view("default");
  assert.deepEqual([view.route, view.state, view.from?.address, view.from?.name, view.verified, view.domains], ["off", "not_configured", "no-reply@acme.test", "Acme", true, ["acme.test", "acme.example"]]);
  assert.match(view.reason!, /No way to send is chosen/);
  // The DNS records the primary domain needs: DMARC's value is known, a relay's SPF and DKIM are its provider's.
  assert.deepEqual(view.records, [
    { purpose: "spf", type: "TXT", name: "acme.test" },
    { purpose: "dkim", type: "TXT", name: "selector._domainkey.acme.test" },
    { purpose: "dmarc", type: "TXT", name: "_dmarc.acme.test", value: "v=DMARC1; p=none; rua=mailto:dmarc-reports@acme.test" },
  ]);
  // A relay without TLS is taken only on this machine.
  await set("outbound.route", "smtp");
  await set("outbound.smtp.host", "smtp.example.com");
  await set("outbound.smtp.security", "none");
  assert.match((await sender.view("default")).reason!, /Without TLS/);
});

test("through the SMTP relay: queued, sent from no-reply at the primary domain under the organization's name, audited, told, forgotten", async () => {
  const { sender, set, work, sealed, audit, published, tasks } = await setUp();
  sender.port.register({ organizations: { organization: async () => ({ name: "Acme Söhne", domains: ["acme.test"] }) } });
  await relayAt(set);
  assert.equal(await sender.port.ready("default"), true);
  await sender.port.send({ workspace: "default", to: "bob@example.test", subject: "Einladung zu Acme", text: "Open this link once:\nhttps://w.example/#/join/secret", language: "de-DE" });
  // Nothing left in the request: the message waits, sealed.
  assert.equal(received.length, 0);
  assert.equal(sealed.size, 1);
  const [queued] = await tasks.list({ workspace: "default", limit: 10 });
  assert.equal(JSON.stringify(queued).includes("secret"), false, "the task shows no word of the message");
  await work();
  assert.equal(received.length, 1);
  const [mail] = received;
  assert.deepEqual([mail.from, mail.to, mail.user], ["no-reply@acme.test", "bob@example.test", "relay@acme.test"]);
  assert.match(mail.data, /^From: =\?UTF-8\?B\?[^?]+\?= <no-reply@acme\.test>$/m);
  assert.match(mail.data, /^Auto-Submitted: auto-generated$/m);
  assert.match(mail.data, /^Content-Language: de-DE$/m);
  assert.equal(textOf(mail.data), "Open this link once:\nhttps://w.example/#/join/secret");
  assert.equal(sealed.size, 0, "the sealed copy is forgotten once sent");
  assert.deepEqual(published.map((event) => [event.type, event.data.route]), [["outbound.message.sent", "smtp"]]);
  assert.equal(JSON.stringify(published).includes("secret"), false);
  const [record] = await audit.list({ workspace: "default", limit: 10 });
  assert.deepEqual([record.capability, record.outcome, record.operation?.service], ["outbound.message.send", "done", "outbound.smtp"]);
  const view = await sender.view("default");
  assert.equal(view.state, "ready");
  assert.equal(typeof view.lastSent, "number");
  assert.deepEqual(view.smtp, { host: "127.0.0.1", port: relayPort, security: "none", user: "relay@acme.test", password: true });
  assert.equal(JSON.stringify(view).includes("app-password"), false, "the password is never shown");
});

test("a refusal is kept with its reason: given up when trying again cannot help, tried again when it may", async () => {
  const { sender, set, work, tasks, published, sealed } = await setUp();
  await relayAt(set);
  await set("outbound.from.address", "it@acme.test");
  await set("outbound.from.name", "Acme IT");
  await sender.port.send({ workspace: "default", to: "nobody@refused.test", subject: "Hi", text: "Hi" });
  await work();
  let view = await sender.view("default");
  assert.deepEqual([view.state, view.from?.address, view.from?.addressFrom, view.from?.name, view.verified], ["failing", "it@acme.test", "setting", "Acme IT", false]);
  assert.match(view.lastFailure!.reason, /550 5\.1\.1/);
  assert.equal((await tasks.list({ workspace: "default", limit: 10 }))[0].state, "failed");
  assert.deepEqual(published.map((event) => [event.type, event.data.final]), [["outbound.message.failed", true]]);
  assert.equal(sealed.size, 0);

  await sender.port.send({ workspace: "default", to: "later@busy.test", subject: "Hi", text: "Hi" });
  await work();
  const waiting = (await tasks.list({ workspace: "default", limit: 10 })).find((task) => task.state !== "failed")!;
  assert.equal(waiting.state, "waiting");
  assert.match(waiting.waitingFor!, /451 4\.3\.0/);
  assert.equal(sealed.size, 1, "kept sealed while it may still leave");

  // The wrong password is a refusal too, and the relay's words about it are not repeated.
  await set("outbound.smtp.password", "wrong");
  const { task } = await sender.test(admin, "hedy@acme.test", { subject: "Test", text: "Test", language: "en-US" });
  await work();
  view = await sender.view("default");
  assert.equal((await tasks.get(task))?.state, "failed");
  assert.match(view.lastFailure!.reason, /refused the user name or the password \(535\)/);
  // Once a message leaves again, the state is ready.
  await set("outbound.smtp.password", "app-password");
  await sender.test(admin, "hedy@acme.test", { subject: "Test", text: "Test", language: "en-US" });
  await work();
  assert.equal((await sender.view("default")).state, "ready");
});

test("through the organization's own mail server, where a module offers it, with the records it knows", async () => {
  const { sender, set, work } = await setUp();
  const submitted: (OutboundMessage & { from: { address: string; name?: string } })[] = [];
  let ready = false;
  sender.port.register({ organizations: { organization: async () => ({ name: "Acme", domains: ["acme.test"] }) } });
  await set("outbound.route", "server");
  assert.match((await sender.view("default")).reason!, /No app offers the organization's own mail server/);
  sender.port.register({
    server: {
      module: "mail",
      state: async () => ready ? { ready: true, host: "mail.acme.test" } : { ready: false, reason: "Mail is not connected to a server." },
      submit: async (_workspace, message) => { submitted.push(message); },
      records: async (_workspace, domain) => [{ purpose: "dkim", type: "TXT", name: `ow._domainkey.${domain}`, value: "v=DKIM1; k=ed25519; p=KEY" }],
    },
  });
  let view = await sender.view("default");
  assert.deepEqual([view.state, view.reason, view.server], ["not_configured", "Mail is not connected to a server.", { offered: true, module: "mail", ready: false, reason: "Mail is not connected to a server." }]);
  ready = true;
  view = await sender.view("default");
  assert.equal(view.state, "ready");
  assert.deepEqual(view.records, [
    { purpose: "dkim", type: "TXT", name: "ow._domainkey.acme.test", value: "v=DKIM1; k=ed25519; p=KEY" },
    { purpose: "spf", type: "TXT", name: "acme.test", value: "v=spf1 a:mail.acme.test ~all" },
    { purpose: "dmarc", type: "TXT", name: "_dmarc.acme.test", value: "v=DMARC1; p=none; rua=mailto:dmarc-reports@acme.test" },
  ]);
  await sender.port.send({ workspace: "default", to: "bob@example.test", subject: "Hi", text: "Hi", calendar: { method: "REQUEST", content: "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n" } });
  await work();
  assert.deepEqual(submitted.map((message) => [message.to, message.from.address, message.from.name, message.calendar?.method]), [["bob@example.test", "no-reply@acme.test", "Acme", "REQUEST"]]);
});

test("a message is written as mail programs read it: encoded words, plain UTF-8 text, an invitation beside it", () => {
  const written = writeMessage({
    from: { address: "no-reply@acme.test", name: "Acme \"Ops\"" }, to: "bob@example.test", subject: "会议邀请：评审", text: "开始时间：12月3日\n.a line with a dot",
    language: "zh-CN", calendar: { method: "REQUEST", content: "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n" }, date: new Date(Date.UTC(2026, 10, 25, 9)),
  }).toString("utf8");
  assert.match(written, /^From: "Acme \\"Ops\\"" <no-reply@acme\.test>$/m);
  assert.match(written, /^Subject: =\?UTF-8\?B\?/m);
  assert.equal(Buffer.from(/^Subject: =\?UTF-8\?B\?([^?]+)\?=/m.exec(written)![1], "base64").toString("utf8"), "会议邀请：评审");
  assert.match(written, /^Date: Wed, 25 Nov 2026 09:00:00 \+0000$/m);
  assert.match(written, /^Content-Type: multipart\/alternative; boundary="ow-/m);
  assert.match(written, /^Content-Type: text\/calendar; charset=UTF-8; method=REQUEST$/m);
  assert.equal(textOf(written), "开始时间：12月3日\n.a line with a dot");
});
