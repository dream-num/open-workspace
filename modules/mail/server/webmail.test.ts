import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ConfigValue } from "@open-workspace/core/configuration";
import { memoryAudit } from "@open-workspace/server-core/audit";
import { memoryMail } from "./memory.ts";
import { stalwartClient, stalwartProvider } from "./providers/stalwart.ts";
import { createMail } from "./service.ts";
import { mailSettingsOf } from "./settings.ts";
import { textOfHtml } from "./text.ts";

/*
 * Web Mail's service (E2) against the JMAP stand-in of tests/support, not a running Stalwart: finding mail by every
 * condition together (MAIL-027, MAT-15's search), reading, replying and forwarding with files (MAIL-020), sending once
 * after a timeout (MAIL-021), and shared mailboxes with their members' rights, the real sender in the audit and
 * removal (MAIL-024, MAT-02). What a person sees is in tests/mail.spec.ts.
 */

const standIn = fileURLToPath(new URL("../../../tests/support/jmap-server.mjs", import.meta.url));
const SECRET = "stand-in-admin-secret";
const ALICE = "alice@openworkspace.test", BOB = "bob@openworkspace.test", SUPPORT = "support@openworkspace.test";

async function launch(context: TestContext, env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [standIn], { env: { ...process.env, PORT: "0", JMAP_SEED: "1", STALWART_RECOVERY_ADMIN: `admin:${SECRET}`, ...env }, stdio: ["ignore", "pipe", "inherit"] });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

const as = (id: string, role: "owner" | "admin" | "member" = "member"): ExecutionContext => ({
  workspace: "default", role, actor: { kind: "person", id, name: id[0].toUpperCase() + id.slice(1) }, scopes: ["read", "write"], channel: "http", requestId: `request-${id}`,
} as unknown as ExecutionContext);

function setUp(url: string, options: { timeoutMs?: number; fetch?: typeof fetch } = {}, authorization: Pick<Parameters<typeof createMail>[0], "memberships" | "serviceAccounts"> = {}) {
  const values: Record<string, ConfigValue> = { "mail.stalwart.mode": "test", "mail.stalwart.url": url };
  const settings = mailSettingsOf({ value: async <T extends ConfigValue>(key: string) => values[key] as T | undefined, secret: async () => SECRET });
  const published: { type: string; data: Record<string, unknown> }[] = [];
  const audit = memoryAudit();
  const repository = memoryMail();
  const people = ["ada", "grace", "hedy"].map((id) => ({ id, name: id[0].toUpperCase() + id.slice(1) }));
  const mail = createMail({
    ...authorization, settings, repository, audit, provider: stalwartProvider((workspace) => settings.connection(workspace), options),
    events: { publish: async (_context: unknown, type: string, data: Record<string, unknown>) => { published.push({ type, data }); } } as never,
    people: async (_workspace, ids) => people.filter((person) => ids.includes(person.id)), wait: async () => {},
  });
  return { mail, published, audit, repository };
}

/** Puts a message straight into a mailbox, as mail brought in would be, with its own date and files. */
async function seed(url: string, address: string, message: { from: string; subject: string; text: string; receivedAt: string; file?: string; sentAt?: string; language?: string[] }) {
  const login = `Basic ${Buffer.from(`${address}%admin:${SECRET}`).toString("base64")}`;
  const session = await (await fetch(`${url}/.well-known/jmap`, { headers: { authorization: login } })).json() as { primaryAccounts: Record<string, string> };
  const accountId = session.primaryAccounts["urn:ietf:params:jmap:mail"];
  const attachments = [];
  if (message.file) {
    const blob = await (await fetch(`${url}/jmap/upload/${accountId}/`, { method: "POST", headers: { authorization: login, "content-type": "text/plain" }, body: message.file })).json() as { blobId: string };
    attachments.push({ blobId: blob.blobId, name: "notes.txt", type: "text/plain" });
  }
  await fetch(`${url}/jmap/`, {
    method: "POST", headers: { authorization: login, "content-type": "application/json" },
    body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], methodCalls: [["Email/set", { accountId, create: { m: {
      mailboxIds: { inbox: true }, keywords: {}, from: [{ email: message.from }], to: [{ email: address }], subject: message.subject, receivedAt: message.receivedAt,
      bodyValues: { b: { value: message.text } }, textBody: [{ partId: "b", type: "text/plain", ...(message.language ? { language: message.language } : {}) }], attachments,
      ...(message.sentAt ? { sentAt: message.sentAt } : {}),
    } } }, "s"]] }),
  });
}

test("a person finds mail by sender, dates and files together, within a folder or the whole mailbox (MAIL-027, MAT-15)", async (t) => {
  const url = await launch(t);
  const { mail } = setUp(url);
  const hedy = as("hedy", "owner");
  await seed(url, BOB, { from: "carol@example.com", subject: "Invoice March", text: "The invoice for March is attached.", receivedAt: "2024-03-10T09:00:00Z", file: "total: 120" });
  await seed(url, BOB, { from: "carol@example.com", subject: "Invoice April", text: "No file this time.", receivedAt: "2024-04-10T09:00:00Z" });
  await seed(url, BOB, { from: "dave@example.com", subject: "Invoice March", text: "Mine has a file too.", receivedAt: "2024-03-12T09:00:00Z", file: "total: 80" });
  await seed(url, BOB, { from: "carol@example.com", subject: "Lunch", text: "Friday?", receivedAt: "2025-01-02T09:00:00Z", file: "menu" });

  const subjects = async (query: Record<string, unknown>) => (await mail.search(hedy, { mailbox: BOB, ...query })).messages.map((message) => `${message.from} ${message.subject}`);
  assert.equal((await mail.search(hedy, { mailbox: BOB })).total, 4);
  // Sender, a range of dates and having files, together: one message.
  assert.deepEqual(await subjects({ from: "carol", after: Date.parse("2024-01-01"), before: Date.parse("2024-12-31"), hasAttachment: true }), ["carol@example.com Invoice March"]);
  assert.deepEqual(await subjects({ subject: "invoice", body: "file" }), ["carol@example.com Invoice April", "dave@example.com Invoice March"]);
  assert.deepEqual(await subjects({ text: "friday" }), ["carol@example.com Lunch"]);
  assert.deepEqual(await subjects({ to: "bob@", hasAttachment: false }), ["carol@example.com Invoice April"]);
  // Sent mail is its own folder; the whole mailbox holds both.
  await mail.send(hedy, { mailbox: BOB, to: [ALICE], subject: "Invoice question", text: "Which one?" });
  assert.deepEqual(await subjects({ folder: "sent" }), ["bob@openworkspace.test Invoice question"]);
  assert.deepEqual(await subjects({ folder: "inbox", subject: "question" }), []);
  assert.equal((await mail.search(hedy, { mailbox: BOB, folder: "all", subject: "invoice" })).total, 4);
  // Pages.
  const page = await mail.search(hedy, { mailbox: BOB, folder: "all", limit: 2, position: 2 });
  assert.equal(page.messages.length, 2);
  assert.equal(page.position, 2);
  // Dates the wrong way round are refused, and a mailbox the person may not use is refused the same as one that is not there.
  await assert.rejects(mail.search(hedy, { mailbox: BOB, after: 2, before: 1 }), { code: "invalid_input" });
  await assert.rejects(mail.search(as("grace"), { mailbox: BOB }), { code: "forbidden" });
  await assert.rejects(mail.search(hedy, { mailbox: "nobody@openworkspace.test" }), { code: "forbidden" });
  // Each condition Stalwart answers is offered.
  const [alice] = await mail.mailboxes(hedy);
  assert.ok(alice.conditions?.every((condition) => condition.available));
});

test("a person reads a conversation, replies to all and forwards with its files, and marks it read (MAIL-020)", async (t) => {
  const url = await launch(t);
  const { mail, published } = setUp(url);
  const hedy = as("hedy", "owner");
  const sent = await mail.send(hedy, { mailbox: ALICE, to: [BOB], cc: ["carol@openworkspace.test"], subject: "Plan", text: "Here is the plan.", attachments: [{ name: "plan.txt", type: "text/plain", content: Buffer.from("step one").toString("base64") }] });
  // carol is not a mailbox of the instance: the server refuses her and takes Bob.
  assert.equal(sent.state, "partial");
  const [received] = (await mail.search(hedy, { mailbox: BOB })).messages;
  assert.equal(received.subject, "Plan");
  assert.equal(received.unread, true);
  assert.equal(received.hasAttachment, true);
  const thread = await mail.thread(hedy, { mailbox: BOB, message: received.id });
  assert.equal(thread.messages.length, 1);
  assert.equal(thread.historyComplete, true);
  const [message] = thread.messages;
  assert.equal(message.text, "Here is the plan.");
  assert.deepEqual(message.cc, ["carol@openworkspace.test"]);
  assert.deepEqual(message.folders, ["inbox"]);
  const file = await mail.attachment(hedy, { mailbox: BOB, message: message.id, attachment: message.attachments[0].blobId });
  assert.equal(Buffer.from(file.content, "base64").toString(), "step one");
  assert.equal(file.name, "plan.txt");
  await assert.rejects(mail.attachment(hedy, { mailbox: BOB, message: message.id, attachment: "Bnothere" }), { code: "not_found" });

  await mail.mark(hedy, { mailbox: BOB, messages: [received.id], seen: true });
  assert.equal((await mail.search(hedy, { mailbox: BOB })).messages[0].unread, false);

  // Replying to all goes to Alice with carol copied, Re: before the subject, in the same conversation.
  const reply = await mail.reply(hedy, { mailbox: BOB, message: received.id, all: true, text: "Looks good.", ifUnanswered: true });
  assert.deepEqual(reply.recipients.map((recipient) => recipient.address), [ALICE, "carol@openworkspace.test"]);
  const [answer] = (await mail.search(hedy, { mailbox: ALICE })).messages;
  assert.equal(answer.subject, "Re: Plan");
  const conversation = await mail.thread(hedy, { mailbox: ALICE, message: answer.id });
  assert.deepEqual(conversation.messages.map((entry) => entry.subject), ["Plan", "Re: Plan"]);
  assert.match(conversation.messages[1].text, /^Looks good\.\n\nOn .+, alice@openworkspace\.test wrote:\n> Here is the plan\.$/);
  assert.deepEqual(conversation.messages[0].folders, ["sent"]);

  // Forwarding carries the files.
  await mail.forward(hedy, { mailbox: BOB, message: received.id, to: [ALICE], text: "FYI" });
  const forwarded = (await mail.search(hedy, { mailbox: ALICE, subject: "Fwd" })).messages[0];
  const read = (await mail.thread(hedy, { mailbox: ALICE, message: forwarded.id })).messages.find((entry) => entry.id === forwarded.id)!;
  assert.equal(read.subject, "Fwd: Plan");
  assert.match(read.text, /^FYI\n\n---------- Forwarded message ---------\nFrom: alice@openworkspace\.test\n/);
  assert.deepEqual(read.attachments.map((attachment) => attachment.name), ["plan.txt"]);
  assert.equal(Buffer.from((await mail.attachment(hedy, { mailbox: ALICE, message: read.id, attachment: read.attachments[0].blobId })).content, "base64").toString(), "step one");

  assert.deepEqual(published.map((event) => event.type).filter((type) => type !== "mail.delivery.changed"), ["mail.message.sent", "mail.message.marked", "mail.message.sent", "mail.message.sent"]);
  assert.deepEqual(published.filter((event) => event.type === "mail.message.sent").map((event) => event.data.kind), ["new", "reply", "forward"]);
  // Events say what happened, never what was written.
  assert.ok(!JSON.stringify(published).includes("plan"));
  // Too much to carry, or nobody to send to, is refused before anything is sent.
  await assert.rejects(mail.send(hedy, { mailbox: ALICE, to: [], subject: "Nobody" }), { code: "invalid_input" });
  await assert.rejects(mail.send(hedy, { mailbox: ALICE, to: ["not an address"] }), { code: "invalid_input" });
  await assert.rejects(mail.send(hedy, { mailbox: ALICE, to: [BOB], attachments: [{ name: "big.bin", content: Buffer.alloc(26 * 1024 * 1024).toString("base64") }] }), { code: "invalid_input" });
});

test("a send that times out is looked for before it is tried again, and never delivered twice (MAIL-021)", async (t) => {
  const url = await launch(t, { JMAP_SLOW_SUBMISSION_MS: "1500" });
  // The workspace gives up on the instance after 300 ms; the stand-in answers the first submission after 1.5 s.
  const { mail, repository } = setUp(url, { timeoutMs: 300 });
  const hedy = as("hedy", "owner");
  const input = { mailbox: ALICE, send: "send-1", to: [BOB], subject: "Once", text: "Only once." };
  await assert.rejects(mail.send(hedy, input), (error: Error & { code?: string; retryable?: boolean }) => error.code === "unavailable" && /same send id/.test(error.message));
  assert.equal((await repository.send("default", "send-1"))?.state, "pending");
  // The submission did go out meanwhile. Tried again with the same id, it is found and not sent again.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const again = await mail.send(hedy, input);
  assert.equal(again.state, "submitted");
  assert.equal(again.found, true);
  const third = await mail.send(hedy, input);
  assert.deepEqual(third, again);
  const inbox = (await mail.search(hedy, { mailbox: BOB, subject: "Once" })).messages;
  assert.equal(inbox.length, 1, "Bob has one copy");
  assert.equal((await mail.search(hedy, { mailbox: ALICE, folder: "sent", subject: "Once" })).messages.length, 1);
  // The same id for another message is refused.
  await assert.rejects(mail.send(hedy, { ...input, text: "Something else." }), { code: "conflict" });

  // A retry whose first attempt never reached the instance sends it once; one that left a draft unsent discards it first.
  const client = stalwartClient({ url, user: "admin", secret: SECRET });
  const message = { send: "send-2", messageId: "<never-sent@openworkspace.test>", from: ALICE, to: [BOB], subject: "Never sent", text: "" };
  assert.equal((await client.send(ALICE, message, { retry: true })).found, undefined);
  assert.equal((await client.search({ address: BOB }, { subject: "Never sent", limit: 10 })).total, 1);
  const login = `Basic ${Buffer.from(`${ALICE}%admin:${SECRET}`).toString("base64")}`;
  const accountId = ((await (await fetch(`${url}/.well-known/jmap`, { headers: { authorization: login } })).json()) as { primaryAccounts: Record<string, string> }).primaryAccounts["urn:ietf:params:jmap:mail"];
  await fetch(`${url}/jmap/`, { method: "POST", headers: { authorization: login, "content-type": "application/json" }, body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], methodCalls: [["Email/set", { accountId, create: { d: {
    mailboxIds: { drafts: true }, keywords: { $draft: true }, from: [{ email: ALICE }], to: [{ email: BOB }], subject: "Left as a draft", messageId: ["left@openworkspace.test"], bodyValues: { b: { value: "" } }, textBody: [{ partId: "b", type: "text/plain" }],
  } } }, "d"]] }) });
  assert.equal((await client.search({ address: ALICE }, { folder: "drafts", limit: 10 })).total, 1);
  await client.send(ALICE, { ...message, send: "send-3", messageId: "left@openworkspace.test", subject: "Left as a draft" }, { retry: true });
  assert.equal((await client.search({ address: ALICE }, { folder: "drafts", limit: 10 })).total, 0);
  assert.equal((await client.search({ address: ALICE }, { folder: "sent", subject: "Left as a draft", limit: 10 })).total, 1);
  assert.equal((await client.search({ address: BOB }, { subject: "Left as a draft", limit: 10 })).total, 1);
});

test("shared mailboxes: members read and send as rights allow, sent mail stays shared, the audit names the sender, removal ends access (MAIL-024, MAT-02)", async (t) => {
  const url = await launch(t);
  const { mail, published, audit } = setUp(url);
  const hedy = as("hedy", "owner"), ada = as("ada"), grace = as("grace");
  // Ada's mailbox is alice@ and Grace's bob@; both reach support@ through them.
  await mail.bind(hedy, { user: "ada", address: ALICE, bound: true });
  await mail.bind(hedy, { user: "grace", address: BOB, bound: true });
  await assert.rejects(mail.bind(ada, { user: "ada", address: BOB, bound: true }), { code: "forbidden" });
  await assert.rejects(mail.bind(hedy, { user: "ada", address: "nobody@openworkspace.test", bound: true }), { code: "not_found" });
  await assert.rejects(mail.bind(hedy, { user: "stranger", address: BOB, bound: true }), { code: "invalid_input" });
  assert.deepEqual((await mail.mailboxes(ada)).map((mailbox) => `${mailbox.kind} ${mailbox.address}`), [`personal ${ALICE}`]);

  await assert.rejects(mail.sharedCreate(ada, { address: SUPPORT }), { code: "forbidden" });
  await assert.rejects(mail.sharedCreate(hedy, { address: ALICE }), { code: "conflict" });
  await assert.rejects(mail.sharedCreate(hedy, { address: "support@elsewhere.example" }), { code: "invalid_input" });
  const made = await mail.sharedCreate(hedy, { address: SUPPORT, name: "Support" });
  assert.deepEqual(made.members, []);
  await assert.rejects(mail.sharedCreate(hedy, { address: SUPPORT }), { code: "conflict" });
  await mail.sharedMemberSet(hedy, { mailbox: SUPPORT, user: "ada", read: true, sendAs: true, manage: false });
  const both = await mail.sharedMemberSet(hedy, { mailbox: SUPPORT, user: "grace", read: true, sendAs: false, manage: false });
  assert.deepEqual(both.members.map((member) => [member.name, member.read, member.sendAs]), [["Ada", true, true], ["Grace", true, false]]);
  // Hedy has no mailbox of her own bound, so she cannot be a member who reads.
  await assert.rejects(mail.sharedMemberSet(hedy, { mailbox: SUPPORT, user: "hedy", read: true, sendAs: false, manage: false }), { code: "precondition_failed" });
  // Grace does not manage it.
  await assert.rejects(mail.sharedMemberSet(grace, { mailbox: SUPPORT, user: "grace", read: true, sendAs: true, manage: true }), { code: "forbidden" });
  assert.deepEqual(await mail.sharedList(grace), []);
  assert.deepEqual((await mail.sharedList(hedy)).map((shared) => shared.address), [SUPPORT]);

  // Both see support@ in their menu after their own, with their rights.
  assert.deepEqual((await mail.mailboxes(ada)).map((mailbox) => `${mailbox.kind} ${mailbox.address} ${mailbox.rights.sendAs}`), [`personal ${ALICE} true`, `shared ${SUPPORT} true`]);
  assert.deepEqual((await mail.mailboxes(grace)).map((mailbox) => `${mailbox.kind} ${mailbox.address} ${mailbox.rights.sendAs}`), [`personal ${BOB} true`, `shared ${SUPPORT} false`]);

  // A customer writes to support@; both members find it there, and only there.
  await mail.send(hedy, { mailbox: BOB, to: [SUPPORT], subject: "Help please", text: "My sheet will not open." });
  const [question] = (await mail.search(ada, { mailbox: SUPPORT })).messages;
  assert.equal(question.subject, "Help please");
  assert.equal((await mail.search(grace, { mailbox: SUPPORT })).messages[0].id, question.id);
  assert.deepEqual((await mail.search(ada, { mailbox: ALICE, subject: "Help" })).messages, []);

  // Alice replies as support@: it goes out from support@, is kept in support@'s sent mail, and the audit names Ada.
  const reply = await mail.reply(ada, { mailbox: SUPPORT, message: question.id, text: "Try reloading it." });
  assert.equal(reply.state, "submitted");
  const back = (await mail.search(grace, { mailbox: BOB, subject: "Re: Help please" })).messages[0];
  assert.equal(back.from, SUPPORT);
  assert.deepEqual((await mail.search(grace, { mailbox: SUPPORT, folder: "sent" })).messages.map((message) => message.subject), ["Re: Help please"]);
  assert.deepEqual((await mail.search(ada, { mailbox: ALICE, folder: "sent" })).messages, [], "not in the member's own sent mail");
  const records = await audit.list({ workspace: "default", resource: SUPPORT, limit: 10 });
  assert.deepEqual(records.map((record) => [record.actor.id, record.capability, record.operation?.onBehalfOf]), [["ada", "mail.message.reply", SUPPORT]]);
  assert.deepEqual(published.find((event) => event.type === "mail.message.sent" && event.data.mailbox === SUPPORT)?.data.shared, true);

  // Bob may only read: his send as support@ is refused by the server, and so are his reply and forward.
  await assert.rejects(mail.send(grace, { mailbox: SUPPORT, to: [ALICE], subject: "From Bob", text: "?" }), { code: "forbidden" });
  await assert.rejects(mail.reply(grace, { mailbox: SUPPORT, message: question.id, text: "?" }), { code: "forbidden" });
  await assert.rejects(mail.forward(grace, { mailbox: SUPPORT, message: question.id, to: [ALICE] }), { code: "forbidden" });

  // Bob's access is taken away: the menu no longer lists it, opening it is refused, and the mail server takes him out.
  const admin = stalwartClient({ url, user: "admin", secret: SECRET });
  const mixed = { send: "support-mixed", messageId: "mixed@openworkspace.test", from: SUPPORT, to: [BOB, "check@outside.invalid"], subject: "Mixed replies", text: "Two recipients" };
  const shared = { address: SUPPORT, via: ALICE };
  assert.equal((await admin.send(shared, mixed)).state, "partial");
  // The original was removed from Alice after filing in shared Sent. Losing the reply cannot turn a refusal into success.
  await assert.rejects(admin.send(shared, mixed, { retry: true }), { code: "unavailable", message: /sent copy was found/ });
  assert.equal((await mail.search(ada, { mailbox: ALICE, folder: "sent", subject: mixed.subject })).messages.length, 0);
  assert.equal((await mail.search(ada, { mailbox: SUPPORT, folder: "sent", subject: mixed.subject })).messages.length, 1);
  assert.equal((await mail.search(grace, { mailbox: BOB, subject: mixed.subject })).messages.length, 1);
  const groupsOf = async (address: string) => {
    const response = await fetch(`${url}/jmap/`, { method: "POST", headers: { authorization: `Basic ${Buffer.from(`admin:${SECRET}`).toString("base64")}`, "content-type": "application/json" }, body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"], methodCalls: [["x:Account/get", { ids: null }, "a"]] }) });
    const list = ((await response.json()) as { methodResponses: [string, { list: { emailAddress: string; memberGroupIds?: Record<string, boolean> }[] }][] }).methodResponses[0][1].list;
    return Object.keys(list.find((entry) => entry.emailAddress === address)?.memberGroupIds ?? {}).length;
  };
  assert.equal(await groupsOf(BOB), 1);
  await mail.sharedMemberSet(hedy, { mailbox: SUPPORT, user: "grace", read: false, sendAs: false, manage: false });
  assert.deepEqual((await mail.mailboxes(grace)).map((mailbox) => mailbox.address), [BOB]);
  await assert.rejects(mail.search(grace, { mailbox: SUPPORT }), { code: "forbidden" });
  assert.equal(await groupsOf(BOB), 0);
  assert.equal(await groupsOf(ALICE), 1);
  assert.ok(await admin.domains());

  // Removing the mailbox ends Ada's access too; its mail stays on the server.
  await assert.rejects(mail.sharedRemove(ada, { mailbox: SUPPORT }), { code: "forbidden" });
  await mail.sharedRemove(hedy, { mailbox: SUPPORT });
  assert.deepEqual((await mail.mailboxes(ada)).map((mailbox) => mailbox.address), [ALICE]);
  await assert.rejects(mail.search(ada, { mailbox: SUPPORT }), { code: "forbidden" });
  assert.equal(await groupsOf(ALICE), 0);
  assert.deepEqual(published.filter((event) => event.type.startsWith("mail.shared.") || event.type === "mail.binding.changed").map((event) => event.type),
    ["mail.binding.changed", "mail.binding.changed", "mail.shared.created", "mail.shared.member.changed", "mail.shared.member.changed", "mail.shared.member.changed", "mail.shared.removed"]);
  // Taking a person's mailbox away.
  await mail.bind(hedy, { user: "grace", address: BOB, bound: false });
  assert.deepEqual(await mail.mailboxes(grace), []);
  await assert.rejects(mail.bind(hedy, { user: "grace", address: BOB, bound: false }), { code: "not_found" });
});

test("a message with HTML only is read as its text, with nothing of the markup", () => {
  assert.equal(textOfHtml("<html><head><style>p{}</style></head><body><p>Hello&nbsp;<b>Bob</b></p><script>alert(1)</script><p>A &amp; B &#x263A;</p><img src=\"https://tracker.example/p.gif\"></body></html>"), "Hello Bob\nA & B ☺");
});

test("a message keeps its own date with its sender's offset and its declared language, apart from when it arrived (G7, GLB-049)", async (t) => {
  const url = await launch(t);
  const { mail } = setUp(url);
  const hedy = as("hedy", "owner");
  // Written in Shanghai at 09:00 on its sender's clock, received an hour and a half later; its text says it is Chinese.
  await seed(url, BOB, { from: "li@example.cn", subject: "季度报告", text: "附件是报告。", sentAt: "2026-12-03T09:00:00+08:00", receivedAt: "2026-12-03T02:30:00Z", language: ["zh-CN"] });
  const [summary] = (await mail.search(hedy, { mailbox: BOB, subject: "季度报告" })).messages;
  assert.deepEqual(summary.sent, { at: Date.parse("2026-12-03T01:00:00Z"), offset: "+08:00" });
  assert.equal(summary.receivedAt, Date.parse("2026-12-03T02:30:00Z"), "when it arrived stays apart from when it was sent");
  const read = await mail.thread(hedy, { mailbox: BOB, message: summary.id });
  const message = read.messages.find((entry) => entry.id === summary.id)!;
  assert.deepEqual([message.sent, message.receivedAt, message.language, message.subject], [summary.sent, summary.receivedAt, ["zh-CN"], "季度报告"]);
  // The provider says what it keeps, for the page and for programs.
  const mailboxes = await mail.mailboxes(hedy);
  assert.deepEqual(mailboxes.find((entry) => entry.address === BOB)?.regional, { sentDate: "offset", receivedDate: true, contentLanguage: true, storage: "organization" });
});

test("a withdrawn organization grant stops Stalwart uploads and submission at their release points", async t => {
  const url = await launch(t);
  for (const revokeAfter of ["identity", "upload"]) {
    let authorized = true, uploads = 0, submissions = 0;
    const client = stalwartClient({ url, user: "admin", secret: SECRET }, { fetch: async (url, init) => {
      const calls = typeof init?.body === "string" && init.body.startsWith("{")
        ? (JSON.parse(init.body).methodCalls ?? []) as [string, object, string][] : [];
      const upload = String(url).includes("/jmap/upload/");
      if (upload) ++uploads;
      if (calls.some(([name]) => name === "EmailSubmission/set")) ++submissions;
      const response = await fetch(url, init);
      if ((revokeAfter === "identity" && calls.some(([name]) => name === "Identity/get")) || (revokeAfter === "upload" && upload)) authorized = false;
      return response;
    } });
    const authorize = async () => { if (!authorized) throw new Error("The approved organization sender changed."); };
    await assert.rejects(client.send(ALICE, {
      send: "withdraw-" + revokeAfter, messageId: "<withdraw-" + revokeAfter + "@openworkspace.test>", from: ALICE, to: [BOB],
      subject: "Withdrawn", text: "Should stay unsent", attachments: [{ name: "note.txt", type: "text/plain", bytes: Uint8Array.of(65) }],
    }, { authorize }), /approved organization sender changed/);
    assert.equal(uploads, revokeAfter === "identity" ? 0 : 1);
    assert.equal(submissions, 0);
  }
});

test("a change of administrator or service account during Stalwart verification prevents a sender grant", async t => {
  const url = await launch(t);
  for (const changed of ["administrator", "service"]) {
    let verified = false;
    const { mail, repository } = setUp(url, { fetch: async (url, init) => {
      const response = await fetch(url, init);
      if (typeof init?.body === "string" && init.body.includes("x:Account/get")) verified = true;
      return response;
    } }, {
      memberships: { of: async () => [{ id: "default", name: "Default", role: verified && changed === "administrator" ? "member" : "owner" }] },
      serviceAccounts: { of: async id => ({ id, workspace: "default", name: "Operations", scopes: ["write"], active: !(verified && changed === "service") }), people: async () => [] },
    });
    await assert.rejects(mail.bindSender(as("ada", "owner"), { serviceAccount: "operations", address: ALICE, bound: true }), { code: changed === "administrator" ? "forbidden" : "invalid_input" });
    assert.ok(verified);
    assert.deepEqual(await repository.bindings("default"), []);
  }
});
