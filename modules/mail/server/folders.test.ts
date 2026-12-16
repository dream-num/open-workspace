import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ConfigValue } from "@open-workspace/core/configuration";
import { WorkspaceError } from "@open-workspace/core/errors";
import { sealer } from "@open-workspace/server-core/config/sealer";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { memoryMail } from "./memory.ts";
import { nativeProvider } from "./providers/native.ts";
import { readMailEvents } from "./providers/jmap-events.ts";
import { createMail } from "./service.ts";
import { mailSettingsOf } from "./settings.ts";

/*
 * E2's second part against the native mail stand-in of tests/support: drafts kept in the mailbox's
 * Drafts, saved again in place, reopened, sent once and discarded (MAIL-023, MAIL-021); each folder's and label's
 * counts; labels made, renamed, put on, taken off and deleted; Archive, Delete to the Trash and Move to Inbox;
 * and new mail found in a watched inbox and published. The ways in are in apps/api/src/mail-folders.test.ts, what a
 * person sees in tests/mail-folders.spec.ts.
 */

const standIn = fileURLToPath(new URL("../../../tests/support/native-mail-server.mjs", import.meta.url));
const SECRET = "stand-in-admin-secret";
const ALICE = "alice@openworkspace.test", BOB = "bob@openworkspace.test";

async function launch(context: TestContext) {
  const child = spawn(process.execPath, [standIn], { env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: SECRET }, stdio: ["ignore", "pipe", "inherit"] });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

const as = (id: string, role: "owner" | "member" = "member"): ExecutionContext => ({
  workspace: "default", role, actor: { kind: "person", id, name: id[0].toUpperCase() + id.slice(1) }, scopes: ["read", "write"], channel: "http", requestId: `request-${id}`,
} as unknown as ExecutionContext);

function setUp(context: TestContext, url: string, watchEveryMs = 60_000, fetcher?: typeof fetch) {
  const values: Record<string, ConfigValue> = { "mail.native.mode": "test", "mail.native.url": url };
  const settings = mailSettingsOf({ value: async <T extends ConfigValue>(key: string) => values[key] as T | undefined, secret: async () => SECRET });
  const published: { type: string; data: Record<string, unknown> }[] = [];
  const mail = createMail({
    settings, repository: memoryMail(), provider: nativeProvider((workspace) => settings.nativeConnection(workspace), { fetch: fetcher }), watchEveryMs,
    events: { publish: async (_context: unknown, type: string, data: Record<string, unknown>) => { published.push({ type, data }); } } as never,
    people: async (_workspace, ids) => ids.map((id) => ({ id, name: id })), wait: async () => {},
  });
  context.after(() => mail.stopWatching());
  return { mail, published };
}

const code = (expected: string) => (error: unknown) => error instanceof WorkspaceError && error.code === expected;

test("a draft is kept in the mailbox's Drafts as it is written, opened again, sent once and gone from the Drafts (MAIL-023, MAIL-021)", async (t) => {
  const url = await launch(t);
  const { mail, published } = setUp(t, url);
  const hedy = as("hedy", "owner");

  // Written as one types: an address not yet whole is left out of the draft, and nothing is sent.
  const first = await mail.draftSave(hedy, { mailbox: ALICE, to: [BOB, "carol@"], subject: "Plan", text: "First words", attachments: [{ name: "plan.txt", type: "text/plain", content: Buffer.from("step one").toString("base64") }] });
  assert.deepEqual(first.draft.to, [BOB]);
  assert.equal(first.draft.attachments.length, 1);
  const drafts = await mail.search(hedy, { mailbox: ALICE, folder: "drafts" });
  assert.deepEqual(drafts.messages.map((message) => message.id), [first.draft.id]);
  assert.equal((await mail.search(hedy, { mailbox: BOB })).total, 0, "a draft goes nowhere");

  // Saved again, it takes the first one's place and keeps its file; the old id is gone.
  const second = await mail.draftSave(hedy, { mailbox: ALICE, draft: first.draft.id, to: [BOB], subject: "Plan", text: "First words, and more" });
  assert.notEqual(second.draft.id, first.draft.id);
  assert.deepEqual(second.draft.attachments.map((file) => file.name), ["plan.txt"]);
  assert.deepEqual((await mail.search(hedy, { mailbox: ALICE, folder: "drafts" })).messages.map((message) => message.id), [second.draft.id]);
  assert.equal((await mail.folders(hedy, { mailbox: ALICE })).folders.find((entry) => entry.folder === "drafts")?.total, 1);
  await assert.rejects(mail.draftGet(hedy, { mailbox: ALICE, draft: first.draft.id }), code("not_found"));

  // Opened again as it was left.
  const opened = (await mail.draftGet(hedy, { mailbox: ALICE, draft: second.draft.id })).draft;
  assert.deepEqual([opened.to, opened.subject, opened.text, opened.attachments.map((file) => file.name)], [[BOB], "Plan", "First words, and more", ["plan.txt"]]);
  assert.deepEqual(published.filter((event) => event.type === "mail.draft.changed").map((event) => [event.data.state, event.data.replaces ?? ""]), [["saved", ""], ["saved", first.draft.id]]);

  // Sent as it is, once: the same send id again answers the first outcome, though the draft is gone.
  const sent = await mail.draftSend(hedy, { mailbox: ALICE, draft: second.draft.id, send: "draft-send-1" });
  assert.equal(sent.state, "submitted");
  const again = await mail.draftSend(hedy, { mailbox: ALICE, draft: second.draft.id, send: "draft-send-1" });
  assert.deepEqual(again, sent);
  const arrived = await mail.search(hedy, { mailbox: BOB });
  assert.deepEqual(arrived.messages.map((message) => [message.subject, message.hasAttachment]), [["Plan", true]]);
  assert.equal((await mail.search(hedy, { mailbox: ALICE, folder: "drafts" })).total, 0, "a sent draft leaves the Drafts");
  assert.equal((await mail.search(hedy, { mailbox: ALICE, folder: "sent" })).total, 1);
  assert.equal(published.filter((event) => event.type === "mail.message.sent").length, 1);
  assert.equal(published.find((event) => event.type === "mail.message.sent")?.data.draft, second.draft.id);

  // A reply's draft keeps its conversation; a draft written in the composer goes with the message sent from it.
  const reply = await mail.draftSave(hedy, { mailbox: BOB, reply: arrived.messages[0].id, text: "Agreed" });
  assert.deepEqual([reply.draft.to, reply.draft.subject], [[ALICE], "Re: Plan"]);
  assert.ok(reply.draft.inReplyTo);
  await mail.reply(hedy, { mailbox: BOB, message: arrived.messages[0].id, text: "Agreed", draft: reply.draft.id, keep: [] });
  assert.equal((await mail.search(hedy, { mailbox: BOB, folder: "drafts" })).total, 0);
  const thread = await mail.thread(hedy, { mailbox: ALICE, message: (await mail.search(hedy, { mailbox: ALICE })).messages[0].id });
  assert.deepEqual(thread.messages.map((message) => message.subject), ["Plan", "Re: Plan"]);

  // Discarded, a draft is gone and not in the Trash; a message that is not a draft is kept intact.
  const scrap = await mail.draftSave(hedy, { mailbox: ALICE, subject: "Scrap" });
  await mail.draftDiscard(hedy, { mailbox: ALICE, draft: scrap.draft.id });
  assert.equal((await mail.search(hedy, { mailbox: ALICE, folder: "drafts" })).total, 0);
  assert.equal((await mail.search(hedy, { mailbox: ALICE, folder: "trash" })).total, 0);
  await mail.draftDiscard(hedy, { mailbox: BOB, draft: arrived.messages[0].id }).catch((err) => {
    assert.ok(code("invalid_input")(err));
  });
  assert.equal((await mail.search(hedy, { mailbox: BOB, folder: "inbox" })).total, 1, "a non-draft message is never removed by draftDiscard");

  // Someone who may not use a mailbox keeps no draft in it.
  await assert.rejects(mail.draftSave(as("ada"), { mailbox: ALICE, subject: "Not mine" }), code("forbidden"));
});

test("new reply drafts default independent fields from the selected message without addressing unrelated people", async (t) => {
  const url = await launch(t);
  const { mail } = setUp(t, url);
  const owner = as("hedy", "owner");
  const headers = { authorization: `Bearer ${SECRET}`, "x-workspace-id": "default", "content-type": "application/json" };
  const mbxList = (await (await fetch(`${url}/internal/v1/mailboxes?workspaceId=default&address=${encodeURIComponent(ALICE)}`, { headers })).json()) as { mailboxes: { id: string }[] };
  const mailboxId = mbxList.mailboxes[0].id;
  const seedRaw = async (folderRole: string, rawLines: string[]) => {
    const res = (await (await fetch(`${url}/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/import`, {
      method: "POST",
      headers,
      body: JSON.stringify({ folderRole, rawBytesBase64: Buffer.from(rawLines.join("\r\n"), "utf8").toString("base64"), flags: [] }),
    })).json()) as { messageId: string };
    return { id: res.messageId };
  };
  const received = await seedRaw("inbox", [
    `From: ${BOB}`,
    `To: ${ALICE}`,
    "Cc: copy@example.com",
    `Reply-To: ${ALICE}, incomplete@, review@example.com`,
    "Subject: Re: Budget",
    "",
    "Budget body",
  ]);
  const outgoing = await seedRaw("sent", [
    `From: ${ALICE}`,
    `To: ${BOB}`,
    `Reply-To: ${ALICE}`,
    "Subject: Plan",
    "",
    "Plan body",
  ]);

  const save = (input: Pick<Parameters<typeof mail.draftSave>[1], "draft" | "to" | "subject" | "reply">) =>
    mail.draftSave(owner, { mailbox: ALICE, text: "Editable text", ...input }).then(result => result.draft);
  const first = await save({ reply: received.id });
  assert.deepEqual([first.to, first.cc, first.bcc, first.subject, first.text], [["review@example.com"], [], [], "Re: Budget", "Editable text"]);
  assert.deepEqual((await mail.draftGet(owner, { mailbox: ALICE, draft: first.id })).draft.to, first.to);
  const own = await save({ reply: outgoing.id });
  assert.deepEqual([own.to, own.subject], [[BOB], "Re: Plan"]);
  const clearRecipients = await save({ reply: received.id, to: [] });
  assert.deepEqual([clearRecipients.to, clearRecipients.subject], [[], "Re: Budget"]);
  const clearSubject = await save({ reply: received.id, subject: "" });
  assert.deepEqual([clearSubject.to, clearSubject.subject], [["review@example.com"], ""]);
  const edit = await save({ draft: first.id, reply: outgoing.id });
  assert.deepEqual([edit.to, edit.subject, edit.inReplyTo], [[], "", first.inReplyTo]);
  assert.equal((await mail.search(owner, { mailbox: BOB })).total, 0);
});

test("folders and labels count their mail, labels are made, put on, taken off and deleted, and mail is archived, deleted and restored", async (t) => {
  const url = await launch(t);
  const { mail, published } = setUp(t, url);
  const hedy = as("hedy", "owner");
  for (const subject of ["One", "Two", "Three"]) await mail.send(hedy, { mailbox: ALICE, to: [BOB], subject, text: subject });
  const inbox = async () => (await mail.search(hedy, { mailbox: BOB })).messages;
  const [three, two, one] = await inbox();
  const count = async (folder: string) => (await mail.folders(hedy, { mailbox: BOB })).folders.find((entry) => entry.folder === folder);
  assert.deepEqual(await count("inbox"), { folder: "inbox", total: 3, unread: 3 });
  await mail.mark(hedy, { mailbox: BOB, messages: [one.id], seen: true });
  assert.equal((await count("inbox"))?.unread, 2);

  // Labels: made once by name, renamed, put on several messages, found by.
  const work = (await mail.labelCreate(hedy, { mailbox: BOB, name: "Work" })).label;
  await assert.rejects(mail.labelCreate(hedy, { mailbox: BOB, name: "work" }), code("conflict"));
  await assert.rejects(mail.labelCreate(hedy, { mailbox: BOB, name: "   " }), code("invalid_input"));
  const renamed = (await mail.labelRename(hedy, { mailbox: BOB, label: work.id, name: "Projects" })).label;
  assert.equal(renamed.name, "Projects");
  await mail.label(hedy, { mailbox: BOB, messages: [one.id, two.id], add: [work.id] });
  const labelled = await mail.search(hedy, { mailbox: BOB, label: work.id });
  assert.deepEqual(labelled.messages.map((message) => message.subject), ["Two", "One"]);
  assert.deepEqual(labelled.messages.map((message) => message.labels), [[work.id], [work.id]]);
  assert.deepEqual((await mail.folders(hedy, { mailbox: BOB })).labels, [{ id: work.id, name: "Projects", total: 2, unread: 1 }]);
  await mail.label(hedy, { mailbox: BOB, messages: [two.id], remove: [work.id] });
  assert.equal((await mail.search(hedy, { mailbox: BOB, label: work.id })).total, 1);
  await assert.rejects(mail.label(hedy, { mailbox: BOB, messages: [two.id] }), code("invalid_input"));

  // Archived, a message leaves the inbox and stays in All Mail with its label.
  await mail.move(hedy, { mailbox: BOB, messages: [one.id], to: "archive" });
  assert.deepEqual((await inbox()).map((message) => message.subject), ["Three", "Two"]);
  assert.ok((await mail.search(hedy, { mailbox: BOB, folder: "all" })).messages.some((message) => message.id === one.id));
  assert.equal((await mail.search(hedy, { mailbox: BOB, label: work.id })).total, 1);
  // Archived with nothing else to keep it, it is kept all the same.
  await mail.move(hedy, { mailbox: BOB, messages: [two.id], to: "archive" });
  assert.ok((await mail.search(hedy, { mailbox: BOB, folder: "all" })).messages.some((message) => message.id === two.id));

  // Deleted, it is in the Trash only: not in All Mail or the inbox; restored, it is back in the inbox.
  await mail.move(hedy, { mailbox: BOB, messages: [three.id], to: "trash" });
  assert.deepEqual((await mail.search(hedy, { mailbox: BOB, folder: "trash" })).messages.map((message) => message.id), [three.id]);
  assert.ok(!(await mail.search(hedy, { mailbox: BOB, folder: "all" })).messages.some((message) => message.id === three.id));
  assert.equal((await count("trash"))?.total, 1);
  assert.deepEqual((await mail.thread(hedy, { mailbox: BOB, message: three.id })).messages[0].folders, ["trash"]);
  await mail.move(hedy, { mailbox: BOB, messages: [three.id, one.id], to: "inbox" });
  assert.deepEqual((await inbox()).map((message) => message.subject), ["Three", "One"]);
  assert.equal((await mail.search(hedy, { mailbox: BOB, folder: "trash" })).total, 0);

  // A deleted label leaves its messages in All Mail.
  await mail.labelDelete(hedy, { mailbox: BOB, label: work.id });
  assert.deepEqual((await mail.folders(hedy, { mailbox: BOB })).labels, []);
  assert.equal((await mail.search(hedy, { mailbox: BOB, folder: "all" })).total, 3);

  assert.deepEqual(published.filter((event) => event.type === "mail.label.changed").map((event) => event.data.state), ["created", "renamed", "deleted"]);
  assert.deepEqual(published.filter((event) => event.type === "mail.message.moved").map((event) => event.data.to), ["archive", "archive", "trash", "inbox"]);
  assert.equal(published.filter((event) => event.type === "mail.message.labeled").length, 2);
  // None of these events carries a subject or text.
  assert.ok(!JSON.stringify(published.filter((event) => event.type !== "mail.message.sent")).includes("Three"));
});

test("SSE event reader preserves multibyte account names across chunks and accepts CR, LF and CRLF", async () => {
  const account = "inbox-\u{1f4e7}";
  const source = "event: state\rdata: " + JSON.stringify({ "@type": "StateChange", changed: { [account]: { Email: "2" } } }) + "\r\n\n";
  const stream = new ReadableStream<Uint8Array>({ start(controller) {
    for (const byte of Buffer.from(source)) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } });
  let state = 0;
  await readMailEvents(stream, account, () => state++, () => {});
  assert.equal(state, 1);
});

test("native mail SSE stream pushes new mail and falls back to polling after disconnection", async (t) => {
  const url = await launch(t);
  let events: ReadableStreamDefaultController<Uint8Array> | undefined;
  let offline = false;
  let queries = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const endpoint = new URL(String(input));
    assert.equal(endpoint.origin, url, "credentials stay at the configured mail origin");
    if (endpoint.pathname.endsWith("/events")) {
      assert.equal(new Headers(init?.headers).get("accept"), "text/event-stream");
      if (offline) return Response.error();
      const stream = new ReadableStream<Uint8Array>({ start(controller) { events = controller; } });
      return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
    }
    if (endpoint.pathname.endsWith("/search")) queries++;
    return fetch(input, init);
  };
  const { mail, published } = setUp(t, url, 100, fetcher);
  t.after(() => { try { events?.close(); } catch { /* already closed */ } });
  const owner = as("hedy", "owner");
  const arrived = () => published.filter((event) => event.type === "mail.message.arrived");
  await mail.watch(owner, { mailbox: BOB });
  await t.waitFor(() => assert.ok(events && queries >= 2));
  const before = queries;
  await mail.send(owner, { mailbox: ALICE, to: [BOB], subject: "Push", text: "First arrival" });
  const emit = (text: string) => events!.enqueue(Buffer.from(text));
  emit(": keepalive\n\nevent: ping\ndata: {}\n\n");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(queries, before);
  assert.equal(arrived().length, 0);
  emit('event: arrived\ndata: {"mailboxId":"bob","messageId":"m1","modseq":2}\n\n');
  await t.waitFor(() => assert.equal(arrived().length, 1));
  offline = true;
  events!.close();
  await mail.send(owner, { mailbox: ALICE, to: [BOB], subject: "Poll", text: "Second arrival" });
  await t.waitFor(() => assert.equal(arrived().length, 2));
});

test("new mail in a watched inbox is published as it arrives, and only new mail (MAIL-023)", async (t) => {
  const url = await launch(t);
  const { mail, published } = setUp(t, url);
  const hedy = as("hedy", "owner");
  await mail.send(hedy, { mailbox: ALICE, to: [BOB], subject: "Before", text: "Already there" });
  const watched = await mail.watch(hedy, { mailbox: BOB });
  assert.ok(watched.until > Date.now());
  assert.equal(published.filter((event) => event.type === "mail.message.arrived").length, 0, "what was there before is not new");

  await mail.send(hedy, { mailbox: ALICE, to: [BOB], subject: "After", text: "New" });
  await mail.watch(hedy, { mailbox: BOB });
  await t.waitFor(() => assert.equal(published.filter((event) => event.type === "mail.message.arrived").length, 1));
  const arrived = published.filter((event) => event.type === "mail.message.arrived");
  assert.equal(arrived.length, 1);
  const newest = (await mail.search(hedy, { mailbox: BOB })).messages[0];
  assert.deepEqual(arrived[0].data, { mailbox: BOB, messages: [newest.id] });

  // A message moved back into the inbox is not new mail.
  await mail.move(hedy, { mailbox: BOB, messages: [newest.id], to: "archive" });
  await mail.watch(hedy, { mailbox: BOB });
  await mail.move(hedy, { mailbox: BOB, messages: [newest.id], to: "inbox" });
  await mail.watch(hedy, { mailbox: BOB });
  assert.equal(published.filter((event) => event.type === "mail.message.arrived").length, 1);

  await assert.rejects(mail.watch(as("ada"), { mailbox: BOB }), code("forbidden"));
});

test("formatted HTML drafts round-trip and stay hidden from Drafts while queued in the Undo Send window", async (t) => {
  const url = await launch(t);
  const values: Record<string, ConfigValue> = { "mail.native.mode": "test", "mail.native.url": url };
  const settings = mailSettingsOf({ value: async <T extends ConfigValue>(key: string) => values[key] as T | undefined, secret: async () => SECRET });
  const repository = memoryMail();
  await repository.putBinding({ workspace: "default", user: "hedy", provider: "native", address: ALICE, name: "Alice", kind: "personal", state: "active", createdAt: Date.now() });
  const tasks = createTasks({ repository: memoryTasks() });
  const mail = createMail({
    settings,
    repository,
    provider: nativeProvider((workspace) => settings.nativeConnection(workspace)),
    undo: { tasks, cipher: sealer(Buffer.alloc(32, 1)) },
    events: { publish: async () => {}, subscribe: () => {} } as never,
    people: async (_workspace, ids) => ids.map((id) => ({ id, name: id })),
    wait: async () => {},
  });
  t.after(() => mail.stopWatching());
  const hedy = as("hedy", "owner");

  const saved = await mail.draftSave(hedy, {
    mailbox: ALICE,
    to: [BOB],
    subject: "Styled draft",
    text: "Important update",
    html: "<div><strong>Important</strong> update<script>alert(1)</script></div>",
  });
  assert.ok(saved.draft.html?.includes("<strong>Important</strong>"));
  assert.ok(!saved.draft.html?.includes("<script"));
  const reopened = await mail.draftGet(hedy, { mailbox: ALICE, draft: saved.draft.id });
  assert.ok(reopened.draft.html?.includes("<strong>Important</strong>"));
  assert.equal((await mail.search(hedy, { mailbox: ALICE, folder: "drafts" })).total, 1);

  const held = await mail.schedule(hedy, "mail.draft.send", { mailbox: ALICE, draft: saved.draft.id, send: "undo-draft-1" });
  assert.ok(held.remainingMs > 0);
  assert.equal((await mail.search(hedy, { mailbox: ALICE, folder: "drafts" })).total, 0, "queued draft leaves Drafts immediately");

  await mail.undoSend(hedy, ALICE, "undo-draft-1");
  assert.equal((await mail.search(hedy, { mailbox: ALICE, folder: "drafts" })).total, 1, "cancelled send returns draft to Drafts");
});
