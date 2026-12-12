import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { routes } from "@open-workspace/core/api";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, kindGrant, type Headers } from "./testing.ts";

const ALICE = "alice@openworkspace.test", BOB = "bob@openworkspace.test", SUPPORT = "support@openworkspace.test";

interface ToolAnswer { isError?: boolean; content: { text: string }[] }
interface Summary { id: string; from: string; subject: string; unread: boolean; hasAttachment?: boolean }
interface TracePage {
  root: string;
  port: number;
  loseReply(origin: string, cookie: string, input: object): Promise<void>;
  attachments(origin: string, cookie: string, subject: string, link: string, revoke: () => Promise<void>): Promise<void>;
  inspect(origin: string, cookie: string, mailbox: string, deferred: string, missing: string): Promise<void>;
}
interface Delivery {
  available: boolean;
  mailbox: string;
  messageId: string;
  user: string;
  recipients: { recipient: string; status: string; reason?: string; tries?: number; nextAt?: number; queue?: string; host?: string }[];
}

export async function qualifySharedMailbox(t: TestContext, engine: "sqlite" | "postgres", url: string, secret: string, deferred = "defer@openworkspace.test", web?: TracePage) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const { app, call, capability, config, mcp, organization, person, server } = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive,mail" + (web ? ",localization" : ""),
    ...(web && { WORKSPACE_WEB_ROOT: web.root, WORKSPACE_URL: "http://127.0.0.1:" + web.port }),
    ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const hedy = await person("hedy", "owner");
  const ada = await person("ada", "member");
  const grace = await person("grace", "member");
  const ok = async <T = Record<string, unknown>>(id: string, input: object = {}, actor: Headers = hedy) => {
    const answer = await capability(id, input, actor);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  // Delivery and indexing run asynchronously in the native mail server.
  const messagesWhenIndexed = async (read: () => Promise<{ messages: Summary[] }>) => {
    let messages: Summary[] = [];
    await t.waitFor(async () => {
      messages = (await read()).messages;
      assert.ok(messages.length);
    }, { timeout: 20_000, interval: 150 });
    return messages;
  };
  const tool = async <T = Record<string, unknown>>(name: string, input: object, actor: Headers) => {
    const answer = (await mcp("tools/call", { name, arguments: input }, actor)).body.result as ToolAnswer;
    assert.ok(!answer.isError, `${name}: ${answer.content[0]?.text}`);
    return JSON.parse(answer.content[0].text) as T;
  };
  const refusedTool = async (name: string, input: object, actor: Headers) => ((await mcp("tools/call", { name, arguments: input }, actor)).body.result as ToolAnswer).isError;
  const toolNames = async (actor: Headers) => {
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const page = (await mcp("tools/list", cursor ? { cursor } : {}, actor)).body.result as { tools: { name: string }[]; nextCursor?: string };
      names.push(...page.tools.map((entry) => entry.name));
      cursor = page.nextCursor;
    } while (cursor);
    return names;
  };

  // Before a mail server is set up, Web Mail's capabilities say so.
  assert.equal((await capability("mail.message.search", { mailbox: ALICE }, ada)).body.code, "not_configured");
  await ok("admin.setting.change", { key: "mail.native.mode", value: "test", expectedVersion: 0 });
  await ok("admin.setting.change", { key: "mail.native.url", value: url, expectedVersion: 0 });
  await ok("admin.setting.change", { key: "mail.native.secret", value: secret, expectedVersion: 0 });

  // A member reaches Web Mail's tools over MCP, and none of its administration.
  const names = await toolNames(ada);
  for (const name of ["mail_message_search", "mail_thread_get", "mail_message_mark", "mail_attachment_get", "mail_message_send", "mail_message_reply", "mail_message_forward", "mail_shared_list", "mail_shared_member_set"]) {
    assert.ok(names.includes(name), `${name} in ${names.join(", ")}`);
  }
  assert.ok(!names.includes("mail_shared_create") && !names.includes("mail_admin_binding_set"));

  // The administrator gives Ada alice@ and Grace bob@; a member may not.
  assert.equal((await capability("mail.admin.binding.set", { user: "ada", address: BOB, bound: true }, ada)).status, 403);
  await ok("mail.admin.binding.set", { user: "ada", address: ALICE, bound: true });
  await ok("mail.admin.binding.set", { user: "grace", address: BOB, bound: true });
  const overview = await ok<{ bindings: { user: string; address: string }[] }>("mail.admin.overview.get");
  assert.deepEqual(overview.bindings.map((binding) => `${binding.user} ${binding.address}`), [`ada ${ALICE}`, `grace ${BOB}`]);

  // support@ with Ada reading and sending and Grace reading.
  assert.equal((await capability("mail.shared.create", { address: SUPPORT }, ada)).status, 403);
  await ok("mail.shared.create", { address: SUPPORT, name: "Support" });
  await ok("mail.shared.member.set", { mailbox: SUPPORT, user: "ada", read: true, sendAs: true, manage: false });
  await ok("mail.shared.member.set", { mailbox: SUPPORT, user: "grace", read: true, sendAs: false, manage: false });
  assert.equal((await capability("mail.shared.member.set", { mailbox: SUPPORT, user: "grace", read: true, sendAs: true, manage: true }, grace)).status, 403);

  // Both list it after their own mailbox, over HTTP and MCP.
  const listed = (await ok<{ mailboxes: { address: string; kind: string; rights: { sendAs: boolean } }[] }>("mail.mailbox.list", {}, ada)).mailboxes;
  assert.deepEqual(listed.map((mailbox) => `${mailbox.kind} ${mailbox.address} ${mailbox.rights.sendAs}`), [`personal ${ALICE} true`, `shared ${SUPPORT} true`]);
  const graceList = (await tool<{ mailboxes: { address: string; rights: { sendAs: boolean } }[] }>("mail_mailbox_list", {}, grace)).mailboxes;
  assert.deepEqual(graceList.map((mailbox) => `${mailbox.address} ${mailbox.rights.sendAs}`), [`${BOB} true`, `${SUPPORT} false`]);

  // Grace writes to support@ from her own mailbox with a file, over MCP.
  const file = Buffer.from("screenshot").toString("base64");
  await tool("mail_message_send", { mailbox: BOB, to: [SUPPORT], subject: "Help please", text: "My sheet will not open.", attachments: [{ name: "screen.txt", type: "text/plain", content: file }] }, grace);
  // Ada finds it in support@ by sender and files together, reads it and marks it read.
  const after = Date.now() - 60_000;
  const found = await messagesWhenIndexed(() => ok<{ messages: Summary[] }>("mail.message.search", { mailbox: SUPPORT, from: "bob", hasAttachment: true, after }, ada));
  assert.deepEqual(found.map((message) => message.subject), ["Help please"]);
  const thread = await ok<{ messages: { id: string; text: string; attachments: { blobId: string; name: string }[] }[] }>("mail.thread.get", { mailbox: SUPPORT, message: found[0].id }, ada);
  assert.equal(thread.messages[0].text, "My sheet will not open.");
  const attachment = await tool<{ content: string; name: string }>("mail_attachment_get", { mailbox: SUPPORT, message: found[0].id, attachment: thread.messages[0].attachments[0].blobId }, ada);
  assert.equal(attachment.content, file);
  await tool("mail_message_mark", { mailbox: SUPPORT, messages: [found[0].id], seen: true }, ada);
  assert.equal((await ok<{ messages: Summary[] }>("mail.message.search", { mailbox: SUPPORT }, grace)).messages[0].unread, false);

  // Ada replies as support@ over MCP; Grace sees it in support@'s sent mail; the audit names Ada.
  const reply = await tool<{ state: string }>("mail_message_reply", { mailbox: SUPPORT, message: found[0].id, text: "Try reloading it." }, ada);
  assert.equal(reply.state, "submitted");
  const sent = await messagesWhenIndexed(() => tool<{ messages: Summary[] }>("mail_message_search", { mailbox: SUPPORT, folder: "sent" }, grace));
  assert.deepEqual(sent.map((message) => `${message.from} ${message.subject}`), [`${SUPPORT} Re: Help please`]);
  const received = await messagesWhenIndexed(() => ok<{ messages: Summary[] }>("mail.message.search", { mailbox: BOB, subject: "Re: Help" }, grace));
  assert.equal(received[0].from, SUPPORT);
  const audit = await ok<{ actor: { id: string }; capability: string; operation?: { onBehalfOf?: string } }[]>("admin.audit.list", { resource: SUPPORT });
  assert.deepEqual(audit.map((record) => [record.actor.id, record.capability, record.operation?.onBehalfOf]), [["ada", "mail.message.reply", SUPPORT]]);

  // Grace may only read: her send as support@ is refused by the server over HTTP and MCP.
  const refused = await capability("mail.message.send", { mailbox: SUPPORT, to: [ALICE], subject: "From Bob", text: "?" }, grace);
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, "forbidden");
  assert.ok(await refusedTool("mail_message_reply", { mailbox: SUPPORT, message: found[0].id, text: "?" }, grace));

  // Sending once: the same send id twice answers the first outcome, and Alice gets one copy.
  const once1 = await ok<{ send: string; messageId: string }>("mail.message.send", { mailbox: BOB, send: "grace-hello-1", to: [ALICE], subject: "Hello once", text: "Hi" }, grace);
  const once2 = await ok<{ send: string; messageId: string }>("mail.message.send", { mailbox: BOB, send: "grace-hello-1", to: [ALICE], subject: "Hello once", text: "Hi" }, grace);
  assert.deepEqual(once2, once1);
  const receivedOnce = await messagesWhenIndexed(() => ok<{ messages: Summary[] }>("mail.message.search", { mailbox: ALICE, subject: "Hello once" }, ada));
  assert.equal(receivedOnce.length, 1);
  assert.equal((await capability("mail.message.send", { mailbox: BOB, send: "grace-hello-1", to: [ALICE], subject: "Other", text: "Hi" }, grace)).status, 409);

  const origin = web ? await server.app.listen({ port: web.port, host: "127.0.0.1" }) : undefined;
  await t.test("MAT-04: an attached original keeps its file and the sheet card follows the reader's Drive access", async () => {
    const sheet = await call("POST", routes.files, { kind: "sheet", name: "Support budget", parentId: null }, ada);
    assert.equal(sheet.status, 201);
    const id = sheet.body.id as string;
    const link = `${config.url}/#/file/${id}`;
    const privateCell = "Only the sheet's reader may see this cell";
    const tab = { id: "s1", name: "Budget", cellData: { 0: { 0: { v: privateCell } } } };
    const saved = await call("PUT", routes.fileContent(id), { content: { id, sheetOrder: [tab.id], sheets: { s1: tab } }, preview: privateCell }, ada);
    assert.equal(saved.status, 200);
    const subject = "Support handover with original";
    const gif = "R0lGODlhAQABAIABAP///wAAACwAAAAAAQABAAACAkQBADs=";
    const illustrated = ["From: technician@openworkspace.test", "Subject: Shipped part", "MIME-Version: 1.0",
      'Content-Type: multipart/related; boundary="part"', "", "--part", "Content-Type: text/html", "",
      '<p>Part received<img alt="Part label" src="cid:part-label"></p>', "--part", "Content-Type: image/gif",
      "Content-ID: <part-label>", "Content-Transfer-Encoding: base64", "", gif, "--part--", ""].join("\r\n");
    await tool("mail_message_send", { mailbox: SUPPORT, to: [BOB], subject, text: `Support budget\n${link}`, messages: [found[0].id],
      attachments: [{ name: "part.eml", type: "message/rfc822", content: Buffer.from(illustrated).toString("base64") }] }, ada);
    const [entry] = await messagesWhenIndexed(() => ok<{ messages: Summary[] }>("mail.message.search", { mailbox: BOB, folder: "inbox", subject }, grace));
    type Message = {
      id: string; text: string;
      cards: { file: string; link: string; access: string; name?: string }[];
      attachments: { blobId: string; type: string; name: string }[];
    };
    const received = { mailbox: BOB, message: entry.id };
    const read = async () => {
      const thread = await ok<{ messages: Message[] }>("mail.thread.get", received, grace);
      const message = thread.messages.find(row => row.id === entry.id);
      assert.ok(message);
      return message;
    };
    const message = await read();
    assert.deepEqual(message.cards, [{ file: id, link, access: "restricted" }]);
    assert.equal(message.text.trim(), `Support budget\n${link}`);
    assert.deepEqual(message.attachments.map(part => part.name).sort(), ["Help please.eml", "part.eml"]);
    const raw = await tool<{ content: string }>("mail_message_original_get", received, grace);
    const mime = Buffer.from(raw.content, "base64").toString();
    assert.ok(!mime.includes(privateCell) && !mime.includes(Buffer.from(privateCell).toString("base64")));
    const original = message.attachments.find(part => part.name === "Help please.eml");
    assert.equal(original?.type, "message/rfc822");
    const attached = { ...received, attachment: original.blobId };
    const preview = await tool<{ subject: string; text: string; attachments: { part: string; name: string }[] }>("mail_attachment_preview", attached, grace);
    assert.deepEqual([preview.subject, preview.text, preview.attachments.map(part => part.name)], ["Help please", "My sheet will not open.", ["screen.txt"]]);
    const inner = await ok<{ content: string }>("mail.attachment.get", { ...attached, part: preview.attachments[0].part }, grace);
    assert.equal(inner.content, file);
    const rich = message.attachments.find(part => part.name === "part.eml");
    assert.ok(rich);
    const illustratedPreview = await ok<{ html: string }>("mail.attachment.preview", { ...received, attachment: rich.blobId }, grace);
    assert.ok(illustratedPreview.html.includes(`data:image/gif;base64,${gif}`));
    assert.equal((await capability("mail.attachment.preview", attached, ada)).status, 403);
    await ok("drive.access.grant", { id, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada);
    assert.deepEqual((await read()).cards, [{ file: id, link, access: "open", name: "Support budget", kind: "sheet" }]);
    assert.equal((await call("GET", routes.file(id), undefined, grace)).status, 200);
    const revoke = async () => { await ok("drive.access.revoke", { id, subject: { kind: "user", id: "grace" } }, ada); };
    if (web && origin) await web.attachments(origin, grace.cookie, subject, link, revoke);
    else await revoke();
    assert.deepEqual((await read()).cards, [{ file: id, link, access: "restricted" }]);
    assert.ok([403, 404].includes((await call("GET", routes.file(id), undefined, grace)).status));
  });

  await t.test("MAIL-023: moving a labelled message to Trash hides it from All Mail until restored", async () => {
    const id = receivedOnce[0].id;
    const target = { mailbox: ALICE, messages: [id] };
    const { label } = await tool<{ label: { id: string } }>("mail_label_create", { mailbox: ALICE, name: "Projects" }, ada);
    const ids = async (view: { folder: string } | { label: string }) => {
      const result = await ok<{ messages: Summary[] }>("mail.message.search", { mailbox: ALICE, subject: "Hello once", ...view }, ada);
      return result.messages.map(message => message.id);
    };
    await ok("mail.message.label", { ...target, add: [label.id] }, ada);
    await tool("mail_message_move", { ...target, to: "archive" }, ada);
    assert.deepEqual(await ids({ folder: "inbox" }), []);
    assert.deepEqual(await ids({ folder: "all" }), [id]);
    assert.deepEqual(await ids({ label: label.id }), [id]);
    await ok("mail.message.move", { ...target, to: "trash" }, ada);
    assert.deepEqual(await ids({ folder: "trash" }), [id]);
    assert.deepEqual(await ids({ folder: "all" }), []);
    assert.deepEqual(await ids({ label: label.id }), []);
    await tool("mail_message_move", { ...target, to: "inbox" }, ada);
    assert.deepEqual(await ids({ folder: "inbox" }), [id]);
    assert.deepEqual(await ids({ folder: "all" }), [id]);
    assert.deepEqual(await ids({ label: label.id }), [id]);
    await ok("mail.label.delete", { mailbox: ALICE, label: label.id }, ada);
    assert.deepEqual(await ids({ folder: "all" }), [id]);
  });

  let sharedReceipt: string | undefined;
  await t.test("MAT-03: a shared sender, reader and administrator can trace a mixed local delivery", async () => {
    const missing = "nobody@openworkspace.test";
    const expired = "expire@openworkspace.test";
    const subject = "Local delivery receipt";
    const body = "Only Bob has a mailbox.";
    const input = { mailbox: SUPPORT, send: "shared-delivery-1", to: [BOB, deferred, expired, missing], subject, text: body };
    if (web && origin) await web.loseReply(origin, ada.cookie, input);
    const sent = await tool<{ messageId: string; state: string; recipients: { address: string; state: string; status?: string }[] }>("mail_message_send", input, ada);
    assert.equal(sent.state, "partial");
    assert.deepEqual(sent.recipients.map(row => [row.address, row.state]), [[BOB, "accepted"], [deferred, "accepted"], [expired, "accepted"], [missing, "refused"]]);
    assert.deepEqual(await ok("mail.message.send", input, ada), sent);
    const arrived = await messagesWhenIndexed(() => ok<{ messages: Summary[] }>("mail.message.search", { mailbox: BOB, subject }, grace));
    assert.deepEqual(arrived.map(message => [message.from, message.subject]), [[SUPPORT, subject]]);
    const [copy] = await messagesWhenIndexed(() => ok<{ messages: Summary[] }>("mail.message.search", { mailbox: SUPPORT, folder: "sent", subject }, ada));
    sharedReceipt = copy.id;
    const target = { mailbox: SUPPORT, message: copy.id };
    await t.waitFor(async () => {
      const trace = await ok<Delivery>("mail.delivery.get", target, ada);
      assert.equal(trace.recipients.find(row => row.recipient === BOB)?.status, "delivered");
      const retry = trace.recipients.find(row => row.recipient === deferred);
      assert.equal(retry?.status, "retrying");
      assert.ok(retry.tries && retry.tries >= 1);
      assert.equal(trace.recipients.find(row => row.recipient === expired)?.status, "bounced");
    }, { timeout: 12_000, interval: 150 });
    const senderTrace = await ok<Delivery>("mail.delivery.get", target, ada);
    assert.equal(senderTrace.available, true);
    assert.deepEqual([senderTrace.mailbox, senderTrace.messageId, senderTrace.user], [SUPPORT, sent.messageId, "ada"]);
    assert.ok(senderTrace.recipients.length >= 3);
    const byRecipient = Object.fromEntries(senderTrace.recipients.map(row => [row.recipient, row.status]));
    assert.equal(byRecipient[BOB], "delivered");
    assert.equal(byRecipient[deferred], "retrying");
    assert.equal(byRecipient[expired], "bounced");
    const retry = senderTrace.recipients.find(row => row.recipient === deferred)!;
    assert.match(retry.reason ?? "", /^4\d\d /);
    assert.equal(typeof retry.nextAt, "number");
    assert.ok(retry.queue && retry.host);
    assert.match(senderTrace.recipients.find(row => row.recipient === expired)?.reason ?? "", /^550 /);
    assert.deepEqual(await tool<Delivery>("mail_delivery_get", target, grace), senderTrace);
    const matches = await ok<{ sends: Delivery[] }>("mail.admin.delivery.search", { recipient: expired, from: SUPPORT });
    assert.equal(matches.sends.length, 1);
    assert.deepEqual(matches.sends[0].recipients, senderTrace.recipients);
    assert.equal(matches.sends[0].messageId, sent.messageId);
    assert.ok(!JSON.stringify(matches.sends).includes(body));
    assert.equal((await capability("mail.admin.delivery.search", { recipient: expired }, grace)).status, 403);
    if (web && origin) await web.inspect(origin, hedy.cookie, SUPPORT, deferred, missing);
  });

  await t.test("an undoable send started over HTTP can be withdrawn over MCP by its owner", async () => {
    const input = { mailbox: BOB, send: "undo-before-dispatch", to: [ALICE], subject: "Cancelled before dispatch", text: "Draft text", undo: true };
    const queued = await ok<{ send: string; undoUntil: number }>("mail.message.send", input, grace);
    assert.equal(queued.send, input.send);
    assert.equal((await ok<{ state: string }>("mail.outbox.get", { mailbox: BOB, send: queued.send }, grace)).state, "waiting");
    assert.equal((await tool<{ cancelled: boolean }>("mail_outbox_undo", { mailbox: BOB, send: queued.send }, grace)).cancelled, true);
    assert.equal((await tool<{ state: string }>("mail_outbox_get", { mailbox: BOB, send: queued.send }, grace)).state, "cancelled");
  });

  await t.test("a member inherits the admin period, can override it, and each send keeps its original deadline", async () => {
    type Preference = { organizationSeconds: number; personalSeconds: number | null; effectiveSeconds: number; version: number; lockedReason?: string };
    const key = "mail.undoSendSeconds";
    const identity = { workspace: "default", member: "grace" };
    const guard = { expectedWorkspace: identity.workspace, expectedMember: identity.member };
    const read = () => ok<Preference>("mail.undo.preference.get", {}, grace);
    const update = (seconds: number | null, expectedVersion: number) => tool<Preference>("mail_undo_preference_update", { ...guard, seconds, expectedVersion }, grace);
    assert.deepEqual(await read(), { ...identity, organizationSeconds: 15, personalSeconds: null, effectiveSeconds: 15, version: 0 });
    assert.equal((await capability("admin.setting.change", { key, value: "30", expectedVersion: 0 }, grace)).status, 403);
    await ok("admin.setting.change", { key, value: "30", expectedVersion: 0 });
    assert.equal((await read()).effectiveSeconds, 30);
    await organization("undo-other", "Another workspace");
    await person("grace", "member", "undo-other");
    assert.equal((await call("PUT", "/workspace-api/session/workspace", { workspace: "undo-other" }, grace)).status, 200);
    assert.equal((await read()).effectiveSeconds, 15);
    assert.equal((await capability("mail.undo.preference.update", { ...guard, seconds: 5, expectedVersion: 0 }, grace)).status, 409);
    assert.equal((await read()).version, 0);
    assert.equal((await call("PUT", "/workspace-api/session/workspace", { workspace: "default" }, grace)).status, 200);
    assert.equal((await capability("mail.undo.preference.update", { ...guard, seconds: 5, expectedVersion: 0 }, ada)).status, 409);
    const grant = kindGrant("workspace.setting", "read", "change");
    const scoped = await app("Mail preference", grace, { items: [{ ...grant, resource: { ...grant.resource, id: key } }] });
    const unrelated = await app("Unrelated preference", grace, { items: [{ ...grant, resource: { ...grant.resource, id: "another.setting" } }] });
    assert.equal((await capability("mail.undo.preference.get", {}, scoped.headers)).status, 200);
    assert.equal((await capability("mail.undo.preference.get", {}, unrelated.headers)).status, 403);
    assert.equal((await capability("mail.undo.preference.update", { ...guard, seconds: 5, expectedVersion: 0 }, unrelated.headers)).status, 403);
    const before = Date.now();
    const input = { mailbox: BOB, send: "fixed-undo-deadline", to: [ALICE], subject: "Original cancellation period", undo: true };
    const first = await ok<{ undoUntil: number }>("mail.message.send", input, grace);
    assert.ok(first.undoUntil >= before + 30_000 && first.undoUntil <= Date.now() + 30_000);
    const custom = await update(10, 0);
    assert.deepEqual(custom, { ...identity, organizationSeconds: 30, personalSeconds: 10, effectiveSeconds: 10, version: 1 });
    assert.equal((await ok<Preference>("mail.undo.preference.get", {}, ada)).effectiveSeconds, 30);
    await ok("admin.setting.change", { key, value: "5", expectedVersion: 1 });
    const replay = await ok<{ undoUntil: number }>("mail.message.send", input, grace);
    assert.equal(replay.undoUntil, first.undoUntil);
    assert.equal((await read()).effectiveSeconds, 10);
    const nextTime = Date.now(), second = { ...input, send: "personal-undo-deadline" };
    const next = await ok<{ undoUntil: number }>("mail.message.send", second, grace);
    assert.ok(next.undoUntil >= nextTime + 10_000 && next.undoUntil <= Date.now() + 10_000);
    for (const send of [input.send, second.send]) await ok("mail.outbox.undo", { mailbox: BOB, send }, grace);
    assert.equal((await capability("mail.undo.preference.update", { ...guard, seconds: 20, expectedVersion: 0 }, grace)).status, 409);
    assert.equal((await capability("mail.undo.preference.update", { ...guard, seconds: 7, expectedVersion: 1 }, grace)).status, 400);
    const reset = await update(null, custom.version);
    assert.deepEqual(reset, { ...identity, organizationSeconds: 5, personalSeconds: null, effectiveSeconds: 5, version: 2 });
    await ok("admin.setting.change", { key, value: "20", lock: "Organization policy", expectedVersion: 2 });
    assert.equal((await read()).lockedReason, "Organization policy");
    assert.equal((await capability("mail.undo.preference.update", { ...guard, seconds: 5, expectedVersion: reset.version }, grace)).status, 403);
  });

  // Grace is taken off: after a refresh her list has no support@, and opening it directly is refused.
  await ok("mail.shared.member.set", { mailbox: SUPPORT, user: "grace", read: false, sendAs: false, manage: false });
  assert.deepEqual((await ok<{ mailboxes: { address: string }[] }>("mail.mailbox.list", {}, grace)).mailboxes.map((mailbox) => mailbox.address), [BOB]);
  assert.equal((await capability("mail.message.search", { mailbox: SUPPORT }, grace)).status, 403);
  assert.ok(await refusedTool("mail_thread_get", { mailbox: SUPPORT, message: found[0].id }, grace));
  assert.ok(sharedReceipt);
  assert.ok(await refusedTool("mail_delivery_get", { mailbox: SUPPORT, message: sharedReceipt }, grace));
  // Nobody reaches another's personal mailbox.
  assert.equal((await capability("mail.message.search", { mailbox: ALICE }, grace)).status, 403);

  // The administrator removes support@: Ada loses it too.
  await ok("mail.shared.remove", { mailbox: SUPPORT });
  assert.deepEqual((await ok<{ mailboxes: { address: string }[] }>("mail.mailbox.list", {}, ada)).mailboxes.map((mailbox) => mailbox.address), [ALICE]);
  assert.deepEqual((await ok<{ shared: unknown[] }>("mail.shared.list")).shared, []);
}
