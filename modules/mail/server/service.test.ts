import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import { createInstances } from "./instance.ts";
import { stopAllLocal } from "./local.ts";
import { memoryMail } from "./memory.ts";
import { stalwartProvider } from "./providers/stalwart.ts";
import { createMailService } from "./service.ts";

/*
 * The service against the stand-in for Stalwart (tests/support/stalwart-standin.mjs), with the records in memory: who
 * may use which mailbox (MAIL-004, MAIL-024), reading and searching (MAIL-027), sending once (MAIL-021), each
 * recipient's delivery (MAIL-030), cleaning (MAIL-060), and the local test started as a program and started again
 * (MAIL-011). No real mail server is reached.
 */

const STANDIN = fileURLToPath(new URL("../../../tests/support/stalwart-standin.mjs", import.meta.url));
const as = (id: string, role: ExecutionContext["role"] = "member", admin = false): ExecutionContext => ({
  workspace: "default", role, actor: { id, name: id[0].toUpperCase() + id.slice(1), kind: "person" }, scopes: admin ? ["read", "write", "admin"] : ["read", "write"], channel: "mcp", requestId: randomUUID(),
});
function memorySecrets(): SecretStore {
  const kept = new Map<string, string>();
  return {
    async write(value, reference) { const at = reference ?? `secret:${randomUUID()}`; kept.set(at, value); return at; },
    async read(reference) { return kept.get(reference); },
  };
}

/** The stand-in, started as a program of its own on a free port, as the tests of the models module start theirs. */
async function startStandin() {
  const child = spawn(process.execPath, [STANDIN], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, STANDIN_PORT: "0", STALWART_RECOVERY_ADMIN: "admin:admin-secret" } });
  const line = await new Promise<string>((done) => createInterface({ input: child.stdout! }).once("line", done));
  const { port } = JSON.parse(line) as { port: number };
  const url = `http://127.0.0.1:${port}`;
  return {
    url, admin: ["admin", "admin-secret"] as const,
    stub: (path: string, input?: object) => fetch(`${url}/stub/${path}`, { method: input ? "POST" : "GET", headers: { "Content-Type": "application/json" }, body: input ? JSON.stringify(input) : undefined }).then((answer) => answer.json()),
    close: async () => { child.kill(); },
  };
}

let standin: Awaited<ReturnType<typeof startStandin>>;
const directories: string[] = [];
before(async () => { standin = await startStandin(); });
after(async () => {
  await stopAllLocal();
  await standin.close();
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

async function setUp(options: { timeoutMs?: number; command?: boolean } = {}) {
  await standin.stub("reset", {});
  const directory = mkdtempSync(join(tmpdir(), "mail-service-"));
  directories.push(directory);
  const repository = memoryMail();
  const secrets = memorySecrets();
  const published: { type: string; data: unknown }[] = [];
  const events = { publish: async (_context: unknown, type: string, data: unknown) => { published.push({ type, data }); return {} as never; } } as never;
  const values: Record<string, unknown> = { "mail.stalwartCommand": `"${process.execPath}" "${STANDIN}"` };
  const configuration = { value: async (key: string) => values[key], secret: async () => undefined } as never;
  const instances = createInstances({ repository, secrets, events, configuration, directory: async () => directory });
  const service = createMailService({
    repository, secrets, events, providers: { stalwart: stalwartProvider({ timeoutMs: options.timeoutMs }) }, instanceOf: instances.instanceOf,
    fileOf: (href) => /\/d\/([A-Za-z0-9_-]+)$/.exec(href)?.[1], sendTimeoutMs: async () => options.timeoutMs ?? 5_000, retentionDays: async () => 90,
  });
  return { repository, secrets, instances, service, published, directory };
}

/** Connects the in-process stand-in as the organization's instance, with Alice's and Bob's mailboxes for Ada and Grace. */
async function connected(options: { timeoutMs?: number } = {}) {
  const made = await setUp(options);
  const hedy = as("hedy", "owner", true);
  await standin.stub("outcome", { domain: "bounce.example", delivered: "no", smtpReply: "550 5.1.1 The address does not exist" });
  await standin.stub("outcome", { domain: "later.example", delivered: "queued", smtpReply: "451 4.7.1 Try again later" });
  // The instance's administrator makes its domain the first time.
  const { stalwartAdmin } = await import("./providers/stalwart.ts");
  await stalwartAdmin({ address: standin.url, login: standin.admin[0], secret: standin.admin[1] }).addDomain("openworkspace.test");
  await made.instances.connect(hedy, { address: standin.url, adminSecret: standin.admin[1] });
  const alice = await made.instances.createMailbox(hedy, { address: "alice@openworkspace.test", kind: "personal", user: "ada", name: "Alice" });
  const bob = await made.instances.createMailbox(hedy, { address: "bob@openworkspace.test", kind: "personal", user: "grace", name: "Bob" });
  return { ...made, hedy, alice: alice.id, bob: bob.id };
}

test("a person sees only their own mailboxes, and reads, searches and is refused another's (MAIL-004, MAIL-023, MAIL-027)", async () => {
  const { service, alice, bob } = await connected();
  const ada = as("ada");
  const grace = as("grace");
  assert.deepEqual((await service.mailboxesFor(ada)).map((mailbox) => mailbox.address), ["alice@openworkspace.test"]);
  assert.deepEqual((await service.mailboxesFor(grace)).map((mailbox) => mailbox.address), ["bob@openworkspace.test"]);
  await assert.rejects(service.folders(ada, bob), { code: "not_found" });

  const sent = await service.send(ada, { mailbox: alice, sendId: "send-0001", to: [{ email: "bob@openworkspace.test" }], subject: "Quarterly plan", text: "See the plan attached.", attachments: [] });
  assert.equal(sent.state, "submitted");
  assert.deepEqual(sent.delivery.map((entry) => [entry.recipient, entry.status]), [["bob@openworkspace.test", "delivered"]]);
  await service.send(ada, { mailbox: alice, sendId: "send-0002", to: [{ email: "bob@openworkspace.test" }], subject: "Lunch", text: "Friday?" });

  const inbox = (await service.folders(grace, bob)).find((folder) => folder.role === "inbox")!;
  assert.equal(inbox.unread, 2);
  const listed = await service.threads(grace, { mailbox: bob, folder: inbox.id });
  assert.deepEqual(listed.threads.map((thread) => thread.subject), ["Lunch", "Quarterly plan"]);
  assert.equal(listed.total, 2);
  // Conditions together: sender, words in the body and the subject.
  assert.deepEqual((await service.threads(grace, { mailbox: bob, from: "alice", body: "plan" })).threads.map((thread) => thread.subject), ["Quarterly plan"]);
  assert.deepEqual((await service.threads(grace, { mailbox: bob, subject: "lunch", after: Date.now() - 60_000 })).threads.map((thread) => thread.subject), ["Lunch"]);
  assert.deepEqual((await service.threads(grace, { mailbox: bob, hasAttachment: true })).threads, []);
  assert.deepEqual((await service.threads(grace, { mailbox: bob, before: Date.now() - 3_600_000 })).threads, []);

  const [message] = await service.thread(grace, bob, listed.threads[0].threadId);
  assert.equal(message.text?.trim(), "Friday?");
  await service.update(grace, bob, [message.id], { unread: false, starred: true });
  assert.deepEqual((await service.threads(grace, { mailbox: bob, starred: true })).threads.map((thread) => thread.subject), ["Lunch"]);
});

test("sending once: a submission confirmed too late is found again, and nobody gets two copies (MAIL-021, MAT-03)", async () => {
  const { service, alice, published } = await connected({ timeoutMs: 400 });
  const ada = as("ada");
  await standin.stub("hold", { count: 1, ms: 1_500 });
  const input = { mailbox: alice, sendId: "send-late-01", to: [{ email: "bob@openworkspace.test" }], cc: [{ email: "carol@later.example" }, { email: "dan@bounce.example" }], subject: "Once", text: "Only once." };
  const first = await service.send(ada, input);
  assert.equal(first.state, "unknown");
  await new Promise((done) => setTimeout(done, 1_600));
  const again = await service.send(ada, input);
  assert.equal(again.state, "submitted");
  const bobs = await (await fetch(`${standin.url}/stub/emails?address=bob@openworkspace.test`)).json() as { subject: string }[];
  assert.equal(bobs.filter((email) => email.subject === "Once").length, 1);
  assert.deepEqual(Object.fromEntries(again.delivery.map((entry) => [entry.recipient, [entry.status, entry.reason ?? ""]])), {
    "bob@openworkspace.test": ["delivered", "250 2.1.5 Message accepted for delivery"],
    "carol@later.example": ["retrying", "451 4.7.1 Try again later"],
    "dan@bounce.example": ["bounced", "550 5.1.1 The address does not exist"],
  });
  // A third try with the same id answers the same send.
  assert.equal((await service.send(ada, input)).messageId, again.messageId);
  assert.equal(published.filter((entry) => entry.type === "mail.message.sent").length, 1);
  await assert.rejects(service.send(as("grace"), { ...input, mailbox: alice }), { code: "not_found" });
});

test("a shared mailbox: readers read, those who may send as it send, and a removed member loses it (MAIL-024, MAT-02)", async () => {
  const { service, instances, hedy, bob } = await connected();
  const shared = await instances.createMailbox(hedy, { address: "support@openworkspace.test", kind: "shared", name: "Support" });
  await instances.setMember(hedy, { mailbox: shared.id, user: "ada", read: true, sendAs: true });
  await instances.setMember(hedy, { mailbox: shared.id, user: "grace", read: true });
  const ada = as("ada");
  const grace = as("grace");
  assert.deepEqual((await service.mailboxesFor(grace)).map((mailbox) => [mailbox.address, mailbox.rights.sendAs]), [["bob@openworkspace.test", true], ["support@openworkspace.test", false]]);
  const sent = await service.send(ada, { mailbox: shared.id, sendId: "support-01", to: [{ email: "bob@openworkspace.test" }], subject: "Your ticket", text: "Solved." });
  assert.deepEqual([sent.from, sent.sender.id], ["support@openworkspace.test", "ada"]);
  const sentFolder = (await service.folders(grace, shared.id)).find((folder) => folder.role === "sent")!;
  assert.deepEqual((await service.threads(grace, { mailbox: shared.id, folder: sentFolder.id })).threads.map((thread) => thread.subject), ["Your ticket"]);
  await assert.rejects(service.send(grace, { mailbox: shared.id, sendId: "support-02", to: [{ email: "bob@openworkspace.test" }], subject: "No", text: "No." }), { code: "forbidden" });
  await assert.rejects(service.send(ada, { mailbox: shared.id, sendId: "support-03", from: "alice@openworkspace.test", to: [{ email: "bob@openworkspace.test" }], subject: "No", text: "No." }), { code: "forbidden" });
  assert.deepEqual((await service.sends(grace, shared.id)).map((entry) => entry.sender.name), ["Ada"]);
  await instances.removeMember(hedy, { mailbox: shared.id, user: "grace" });
  assert.deepEqual((await service.mailboxesFor(grace)).map((mailbox) => mailbox.address), ["bob@openworkspace.test"]);
  await assert.rejects(service.folders(grace, shared.id), { code: "not_found" });
  await assert.rejects(instances.setMember(grace, { mailbox: shared.id, user: "grace", read: true }), { code: "forbidden" });
  void bob;
});

test("a message's HTML is cleaned, remote pictures are held back, and a sheet travels as its title and link (MAIL-050, MAIL-060)", async () => {
  const { service, alice, bob } = await connected();
  const raw = [
    "From: Mallory <mallory@outside.example>", "To: bob@openworkspace.test", "Subject: Offer", "Message-ID: <offer-1@outside.example>", "MIME-Version: 1.0", "Content-Type: text/html; charset=utf-8", "",
    '<p onclick="steal()">Hello <b>Bob</b></p><script>alert(1)</script><form action="https://x.example"><input name="p"></form>',
    '<img src="https://tracker.example/pixel.gif" width="1" height="1"><img src="https://outside.example/logo.png" alt="Logo">',
    '<a href="javascript:alert(1)">bad</a><a href="https://outside.example/page">good</a><div style="background:url(https://x.example/a.png)">styled</div>',
  ].join("\r\n");
  await standin.stub("deliver", { to: "bob@openworkspace.test", raw });
  const grace = as("grace");
  const [thread] = (await service.threads(grace, { mailbox: bob, from: "mallory" })).threads;
  const [message] = await service.thread(grace, bob, thread.threadId);
  assert.equal(message.remoteContent, 2);
  assert.doesNotMatch(message.html!, /script|onclick|<form|<input|javascript:|url\(|src="https:\/\/tracker/);
  assert.match(message.html!, /data-remote="https:\/\/tracker\.example\/pixel\.gif"/);
  assert.match(message.html!, /<a href="https:\/\/outside\.example\/page" target="_blank" rel="noopener noreferrer">good<\/a>/);
  assert.deepEqual(await service.remoteAddresses(grace, bob, message.id), ["https://tracker.example/pixel.gif", "https://outside.example/logo.png"]);

  const ada = as("ada");
  await service.send(ada, { mailbox: alice, sendId: "card-0001", to: [{ email: "bob@openworkspace.test" }], subject: "Budget", text: "The sheet:", cards: [{ fileId: "sheet123", title: "Budget 2027", url: "http://127.0.0.1:4382/d/sheet123" }] });
  const [budget] = (await service.threads(grace, { mailbox: bob, subject: "Budget" })).threads;
  const [card] = await service.thread(grace, bob, budget.threadId);
  assert.deepEqual(card.cards, [{ fileId: "sheet123", title: "Budget 2027", url: "http://127.0.0.1:4382/d/sheet123" }]);
  // Only the title and the link travel: no picture and nothing of the sheet is in the message (MAIL-050).
  const [kept] = (await (await fetch(`${standin.url}/stub/emails?address=bob@openworkspace.test&raw`)).json() as { subject: string; raw: string }[]).filter((email) => email.subject === "Budget");
  assert.match(kept.raw, /Budget 2027/);
  assert.doesNotMatch(kept.raw, /image\/png|<img/);
});

test("the local test starts as a program, makes Alice and Bob for whoever started it, keeps them after a restart, and refuses other domains (MAIL-011, MAT-01)", async () => {
  const made = await setUp();
  const hedy = as("hedy", "owner", true);
  await assert.rejects(made.instances.startTest(as("ada", "admin")), { code: "forbidden" });
  const view = await made.instances.startTest(hedy);
  assert.equal(view.mode, "test");
  assert.deepEqual(view.testAddresses, ["alice@openworkspace.test", "bob@openworkspace.test"]);
  assert.equal(view.health?.ok, true);
  assert.match(view.address!, /^http:\/\/127\.0\.0\.1:\d+$/);
  const [alice, bob] = await made.service.mailboxesFor(hedy);
  assert.deepEqual([alice.address, bob.address, alice.test], ["alice@openworkspace.test", "bob@openworkspace.test", true]);
  await made.service.send(hedy, { mailbox: alice.id, sendId: "local-0001", to: [{ email: "bob@openworkspace.test" }], subject: "Hello Bob", text: "From Alice." });
  await assert.rejects(made.service.send(hedy, { mailbox: alice.id, sendId: "local-0002", to: [{ email: "someone@example.com" }], subject: "Out", text: "No." }), { code: "invalid_input" });

  // The program ends and starts again: the accounts and the mail are still there.
  await stopAllLocal();
  assert.deepEqual(await made.instances.resume(), []);
  assert.deepEqual((await made.service.threads(hedy, { mailbox: bob.id })).threads.map((thread) => thread.subject), ["Hello Bob"]);
  // Starting it again keeps what is there.
  await made.instances.startTest(hedy);
  assert.deepEqual((await made.service.mailboxesFor(hedy)).map((mailbox) => mailbox.id), [alice.id, bob.id]);
  assert.deepEqual((await made.service.threads(hedy, { mailbox: bob.id })).threads.map((thread) => thread.subject), ["Hello Bob"]);
  await stopAllLocal();
});
