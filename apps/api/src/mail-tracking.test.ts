import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { routes } from "@open-workspace/core/api";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { compressRtf, writeMsg } from "@open-workspace/mail-server/msg-fixture";
import { randomUUID } from "node:crypto";
import type { MentionTask } from "@open-workspace/core/mention-task";
import type { TaskReach } from "@open-workspace/core/task";
import { IDENTITY } from "@open-workspace/server-core/identity";
import type { ServerModule } from "@open-workspace/server-core/module";
import { MENTION_TASK_RECORD, TASK_BEARER } from "@open-workspace/server-core/task-credentials";
import { installed } from "./modules.ts";
import { withoutTaskProviders } from "./task-stand-in.testing.ts";
import { accountsServer, almostNothing, kindGrant, bearer, PAGE, type Headers } from "./testing.ts";

/** A task's bearer for Ada and its recorded reach, standing in for Identity's and Automation's (AGP-084). */
const credentials = new Map<string, { task: string; grant: string; reach: TaskReach }>();
const taskStandIn: ServerModule = {
  manifest: { id: "mailtaskfixture", platform: 1, version: "1", requires: [IDENTITY], provides: [TASK_BEARER, MENTION_TASK_RECORD] },
  start(_context, services) {
    const identity = services.get(IDENTITY);
    services.provide(TASK_BEARER, async request => {
      const credential = credentials.get(request.headers.authorization?.split(" ")[1] ?? "");
      if (!credential) return;
      const principal = await identity.delegation!(credential.grant, { id: "ada", name: "ada" });
      if (principal?.via) return { ...principal, via: { ...principal.via, task: credential.task } };
    });
    services.provide(MENTION_TASK_RECORD, async (workspace, task) => {
      const record = [...credentials.values()].find(entry => entry.task === task);
      const principal = record && await identity.delegation!(record.grant, { id: "ada", name: "ada" });
      if (!record || !principal?.via || principal.workspace?.id !== workspace) return;
      return { id: task, workspace, connector: principal.via.client, author: "ada", conversation: "room", thread: "thread", message: "mention",
        state: "running", files: record.reach.targets.map(target => target.id), reach: record.reach } as MentionTask;
    });
    return {};
  },
};

/*
 * E4 through the server's ways in, on both databases, over HTTP and MCP (MAIL-030, MAIL-040, MAIL-050, MAIL-060;
 * MAT-03, MAT-04, MAT-09, MAT-10): Ada (alice@) puts a sheet in a message to Grace (bob@), a temporary and a permanent
 * failure, with an earlier message attached whole and an Outlook .msg; the composer's check says Grace cannot open the
 * sheet; Grace sees a restricted card, opens the attached message and the .msg in place and reads their files; once Ada shares the sheet the card opens,
 * and once she takes it back it is restricted again. Ada sees each recipient's delivery, the administrator finds it in
 * the Admin search, a member may not. The mail server is the native mail stand-in of tests/support.
 */

const SECRET = "mail-tracking-api-secret";
const standIn = fileURLToPath(new URL("../../../tests/support/native-mail-server.mjs", import.meta.url));
const ALICE = "alice@openworkspace.test", BOB = "bob@openworkspace.test";

async function launch(context: TestContext) {
  const child = spawn(process.execPath, [standIn], { env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: SECRET }, stdio: ["ignore", "pipe", "inherit"] });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

interface ToolAnswer { isError?: boolean; content: { text: string }[] }
interface Card { file: string; link: string; access: string; name?: string }
interface Message { id: string; text: string; attachments: { blobId: string; name: string; type: string }[]; cards?: Card[]; protection?: string }

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: delivery per recipient, a message attached whole and opened in place, and a sheet card that follows sharing (MAT-03, MAT-04, MAT-09)`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const url = await launch(t);
    const { capability, call, mcp, person, app, database } = await accountsServer(t, {
      WORKSPACE_MODULES: "files,drive,organization,authorization,admin,mail,mailtaskfixture",
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, [...installed, taskStandIn], { accounts: withoutTaskProviders }).finally(() => { if (pg) t.after(() => pg.stop()); });
    const hedy = await person("hedy", "owner");
    const ada = await person("ada", "member");
    const grace = await person("grace", "member");
    const ok = async <T = Record<string, unknown>>(id: string, input: object = {}, actor: Headers = hedy) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const tool = async <T = Record<string, unknown>>(name: string, input: object, actor: Headers) => {
      const answer = (await mcp("tools/call", { name, arguments: input }, actor)).body.result as ToolAnswer;
      assert.ok(!answer.isError, `${name}: ${answer.content[0]?.text}`);
      return JSON.parse(answer.content[0].text) as T;
    };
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

    await ok("admin.setting.change", { key: "mail.native.mode", value: "test", expectedVersion: 0 });
    await ok("admin.setting.change", { key: "mail.native.url", value: url, expectedVersion: 0 });
    await ok("admin.setting.change", { key: "mail.native.secret", value: SECRET, expectedVersion: 0 });
    await ok("mail.admin.binding.set", { user: "ada", address: ALICE, bound: true });
    await ok("mail.admin.binding.set", { user: "grace", address: BOB, bound: true });
    const names = await toolNames(ada);
    for (const name of ["mail_message_original_get", "mail_attachment_preview", "mail_remote_get", "mail_delivery_get", "mail_card_check"]) assert.ok(names.includes(name), name);
    assert.ok(!names.includes("mail_admin_delivery_search"));

    // Ada's sheet, which Grace may not open.
    const made = await call("POST", routes.files, { kind: "sheet", name: "Budget 2027", parentId: null }, ada);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const sheet = made.body.id as string;
    const link = `${PAGE}/#/file/${sheet}`;

    // The composer's check: Grace's mailbox cannot open it, an outside address is outside; Ada may share it.
    const check = await ok<{ share: boolean; grantable?: string[]; recipients: { address: string; access: string; shareable?: boolean }[] }>("mail.card.check", { mailbox: ALICE, file: sheet, recipients: [BOB, "carol@outside.example"] }, ada);
    assert.equal(check.share, true);
    assert.deepEqual(check.grantable, ["viewer", "commenter", "editor"], "the roles the composer's dialog offers (OD3)");
    assert.deepEqual(check.recipients.map((recipient) => `${recipient.address} ${recipient.access}`), [`${BOB} no_access`, "carol@outside.example outside"]);
    assert.deepEqual((await tool<typeof check>("mail_card_check", { mailbox: ALICE, file: sheet, recipients: [BOB] }, ada)).recipients.map((recipient) => [recipient.access, recipient.shareable]), [["no_access", true]]);
    // In a shared drive that keeps its files to its members, Ada may share and Grace may not be let in from here.
    const board = await ok<{ id: string; settingsVersion: number }>("drive.drive.create", { name: "Board" }, ada);
    const minutes = (await call("POST", routes.files, { kind: "doc", name: "Minutes", parentId: board.id }, ada)).body as { id: string };
    const { settingsVersion } = await ok<{ settingsVersion: number }>("drive.drive.get", { id: board.id }, ada);
    await ok("drive.drive.update", { id: board.id, settings: { allowNonMembers: false }, expectedVersion: settingsVersion }, ada);
    const within = { mailbox: ALICE, file: minutes.id, recipients: [BOB] };
    assert.deepEqual((await ok<typeof check>("mail.card.check", within, ada)).recipients.map((recipient) => [recipient.access, recipient.shareable]), [["no_access", false]]);
    assert.deepEqual((await tool<typeof check>("mail_card_check", within, ada)).recipients.map((recipient) => [recipient.access, recipient.shareable]), [["no_access", false]]);
    assert.equal((await capability("mail.card.check", { mailbox: BOB, file: sheet, recipients: [ALICE] }, grace)).status, 404);
    // A task's bearer for Ada holds the sheet and no mailbox. The check answers for a mailbox, which is outside its reach (AGP-084).
    await app("Mail task", ada, almostNothing);
    const grant = (await database.apps.grantsOf("ada"))[0].grant.id;
    const item = randomUUID();
    await database.apps.putGrantItem({ id: item, grant, acts: ["read"], resource: { kind: "drive.file", id: sheet }, source: "consent", confirm: false, createdAt: Date.now(), grantedBy: "ada" });
    const target = { workspace: "default", type: "drive.file", id: sheet };
    credentials.set("mail-task", { task: randomUUID(), grant, reach: { capability: "mail.card.check", channel: "http", targets: [target], uses: [{ resource: target, action: "read" }],
      acts: [{ act: "read", resource: "drive.file" }], items: [item] } });
    const asTask = bearer("mail-task");
    const taskOverHttp = await capability("mail.card.check", { mailbox: ALICE, file: sheet, recipients: [BOB] }, asTask);
    assert.deepEqual([taskOverHttp.status, taskOverHttp.body.code], [403, "forbidden"]);
    const taskOverMcp = (await mcp("tools/call", { name: "mail_card_check", arguments: { mailbox: ALICE, file: sheet, recipients: [BOB] } }, asTask)).body.result as ToolAnswer & { structuredContent?: { code: string } };
    assert.deepEqual([taskOverMcp.isError, taskOverMcp.structuredContent?.code], [true, "forbidden"]);

    // An earlier message from Grace, which Ada attaches whole, with the sheet's title and link, to Grace and two failures.
    await ok("mail.message.send", { mailbox: BOB, to: [ALICE], subject: "Notes", text: "The notes.", attachments: [{ name: "notes.txt", type: "text/plain", content: Buffer.from("step one").toString("base64") }] }, grace);
    const [notes] = (await ok<{ messages: { id: string }[] }>("mail.message.search", { mailbox: ALICE }, ada)).messages;
    const eml = await tool<{ name: string; type: string; content: string }>("mail_message_original_get", { mailbox: ALICE, message: notes.id }, ada);
    assert.equal(eml.name, "Notes.eml");
    assert.match(Buffer.from(eml.content, "base64").toString(), /^Subject: /m);
    const outlook = Buffer.from(await writeMsg({
      subject: "Outlook figures", from: { address: "dan@outlook.example" }, to: [ALICE], date: new Date("2026-11-20T10:00:00Z"), text: "The figures.",
      html: "<p>The <i>figures</i><script>alert(1)</script></p>", files: [{ name: "figures.csv", type: "text/csv", bytes: Buffer.from("a,b\n1,2") }],
    })).toString("base64");
    const sent = await tool<{ recipients: { address: string; state: string; status?: string }[] }>("mail_message_send", {
      mailbox: ALICE, to: [BOB, "defer@openworkspace.test", "expire@openworkspace.test", "nobody@openworkspace.test"], subject: "The budget", text: `Here.\n\nBudget 2027\n${link}\n`, messages: [notes.id],
      attachments: [{ name: "Figures.msg", type: "application/vnd.ms-outlook", content: outlook }],
    }, ada);
    assert.deepEqual(sent.recipients.map((recipient) => [recipient.address, recipient.state]), [
      [BOB, "accepted"], ["defer@openworkspace.test", "accepted"], ["expire@openworkspace.test", "accepted"], ["nobody@openworkspace.test", "refused"],
    ]);
    // OD3: the sheet records that it was sent from Ada's mailbox, read by its sender, over HTTP and MCP.
    const sentIn = await ok<{ app: string; place: string; by: { id: string }; times: number }[]>("drive.file.sent.list", { id: sheet }, ada);
    assert.deepEqual(sentIn.map((entry) => [entry.app, entry.place, entry.by.id, entry.times]), [["mail", ALICE, "ada", 1]]);
    assert.deepEqual(await tool<typeof sentIn>("drive_file_sent_list", { id: sheet }, ada), sentIn);
    // An app of Ada's reads it where it was given the mailbox to read beside the file, over HTTP and MCP.
    for (const [items, seen] of [
      [[kindGrant("drive.file", "read")], []],
      [[kindGrant("drive.file", "read"), kindGrant("mail.message", "read")], []],
      [[kindGrant("drive.file", "read"), kindGrant("mail.mailbox", "read")], [ALICE]],
    ] as const) {
      const { headers } = await app(`Files and ${items.at(-1)!.resource.kind}`, ada, { scope: "read", items: [...items] });
      assert.deepEqual((await ok<typeof sentIn>("drive.file.sent.list", { id: sheet }, headers)).map((entry) => entry.place), seen);
      assert.deepEqual((await tool<typeof sentIn>("drive_file_sent_list", { id: sheet }, headers)).map((entry) => entry.place), seen);
    }
    // OD3: what a reply quotes is not sent again by the one who answers; a file put into the reply is.
    assert.equal((await capability("drive.access.grant", { id: sheet, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada)).status, 200);
    const [budget] = (await ok<{ messages: { id: string }[] }>("mail.message.search", { mailbox: BOB, subject: "The budget" }, grace)).messages;
    await ok("mail.message.reply", { mailbox: BOB, message: budget.id, text: "Thank you." }, grace);
    const placesOf = async (id: string, as: Record<string, string>) => (await ok<typeof sentIn>("drive.file.sent.list", { id }, as)).map((entry) => [entry.place, entry.by.id, entry.times]);
    assert.deepEqual(await placesOf(sheet, grace), []);
    const answer = (await call("POST", routes.files, { kind: "doc", name: "Answer", parentId: null }, grace)).body as { id: string };
    const replied = await tool<{ send: string }>("mail_message_reply", { mailbox: BOB, message: budget.id, text: `Here.\n\nAnswer\n${PAGE}/#/file/${answer.id}\n` }, grace);
    assert.ok(replied.send);
    assert.deepEqual([await placesOf(answer.id, grace), await placesOf(sheet, grace)], [[[BOB, "grace", 1]], []]);
    assert.equal((await capability("drive.access.revoke", { id: sheet, subject: { kind: "user", id: "grace" } }, ada)).status, 200);
    // OD3: a mail merge is one sending, however many it goes to, over HTTP and MCP.
    const merged = (await call("POST", routes.files, { kind: "doc", name: "Merged", parentId: null }, ada)).body as { id: string };
    const merge = { mailbox: ALICE, subject: "Hello {{name}}", text: `Dear {{name}}\n\nMerged\n${PAGE}/#/file/${merged.id}\n`,
      recipients: [{ address: BOB, fields: { name: "Bob" } }, { address: "defer@openworkspace.test", fields: { name: "Carol" } }] };
    assert.equal((await ok<{ sent: number }>("mail.bulk.send", merge, ada)).sent, 2);
    assert.deepEqual(await placesOf(merged.id, ada), [[ALICE, "ada", 1]]);
    assert.equal((await tool<{ sent: number }>("mail_bulk_send", merge, ada)).sent, 2);
    assert.deepEqual(await placesOf(merged.id, ada), [[ALICE, "ada", 2]]);
    // OD3: an upload from the composer goes to Mail/<mailbox> in Ada's Drive, the same folder each time, over HTTP and MCP.
    const folder = await ok<{ mailbox: string; folder: string }>("mail.upload.prepare", { mailbox: ALICE }, ada);
    assert.equal(folder.mailbox, ALICE);
    assert.deepEqual(await tool<typeof folder>("mail_upload_prepare", { mailbox: ALICE }, ada), folder);
    const adasFiles = (await call("GET", routes.files, undefined, ada)).body as { id: string; name: string; parentId: string | null }[];
    const place = adasFiles.find((file) => file.id === folder.folder)!;
    assert.deepEqual([place.name, adasFiles.find((file) => file.id === place.parentId)?.name], [ALICE, "Mail"]);
    assert.ok([403, 404].includes((await capability("mail.upload.prepare", { mailbox: ALICE }, grace)).status), "only who may send from the mailbox");

    // Grace reads it: a restricted card, the attached message opened in place with its file.
    const [received] = (await tool<{ messages: { id: string }[] }>("mail_message_search", { mailbox: BOB, subject: "budget" }, grace)).messages;
    const read = async (actor: Headers) => (await ok<{ messages: Message[] }>("mail.thread.get", { mailbox: BOB, message: received.id }, actor)).messages[0];
    const message = await read(grace);
    assert.deepEqual(message.cards, [{ file: sheet, link, access: "restricted" }]);
    assert.equal(message.protection, "ordinary");
    const attached = message.attachments.find((file) => file.type === "message/rfc822")!;
    assert.equal(attached.name, "Notes.eml");
    const preview = await tool<{ subject: string; text: string; attachments: { part: string; name: string }[] }>("mail_attachment_preview", { mailbox: BOB, message: received.id, attachment: attached.blobId }, grace);
    assert.deepEqual([preview.subject, preview.text, preview.attachments.map((file) => file.name)], ["Notes", "The notes.", ["notes.txt"]]);
    const inner = await ok<{ content: string }>("mail.attachment.get", { mailbox: BOB, message: received.id, attachment: attached.blobId, part: preview.attachments[0].part }, grace);
    assert.equal(Buffer.from(inner.content, "base64").toString(), "step one");
    // The Outlook .msg is passed on as it is and opened in place the same way, over HTTP and MCP; Ada may not read Bob's.
    const msg = message.attachments.find((file) => file.name === "Figures.msg")!;
    assert.equal((await ok<{ content: string }>("mail.attachment.get", { mailbox: BOB, message: received.id, attachment: msg.blobId }, grace)).content, outlook);
    type Preview = { from: string; to: string[]; subject: string; date?: number; text: string; html?: string; attachments: { part: string; name: string }[] };
    const opened = await ok<Preview>("mail.attachment.preview", { mailbox: BOB, message: received.id, attachment: msg.blobId }, grace);
    assert.deepEqual([opened.from, opened.to, opened.subject, opened.date, opened.text, opened.attachments.map((file) => file.name)],
      ["dan@outlook.example", [ALICE], "Outlook figures", Date.parse("2026-11-20T10:00:00Z"), "The figures.", ["figures.csv"]]);
    assert.match(opened.html!, /<p>The <i>figures<\/i><\/p>/);
    assert.deepEqual(await tool<Preview>("mail_attachment_preview", { mailbox: BOB, message: received.id, attachment: msg.blobId }, grace), opened);
    assert.doesNotMatch(opened.html!, /script|alert/);
    // An Outlook .msg whose only body is compressed RTF opens with the HTML encapsulated in it, over HTTP and MCP.
    const rtfOnly = Buffer.from(await writeMsg({
      subject: "RTF only", from: { address: "dan@outlook.example" }, to: [ALICE],
      rtf: compressRtf("{\\rtf1\\ansi\\ansicpg1252\\fromhtml1 {\\*\\htmltag64 <p>}From {\\*\\htmltag0 <b>}RTF{\\*\\htmltag0 </b>}{\\*\\htmltag0 <script>}alert(1){\\*\\htmltag0 </script>}{\\*\\htmltag72 </p>}}"),
    })).toString("base64");
    await ok("mail.message.send", { mailbox: ALICE, to: [BOB], subject: "RTF attached", text: "Attached.", attachments: [{ name: "Rtf.msg", type: "application/vnd.ms-outlook", content: rtfOnly }] }, ada);
    const [withRtf] = (await ok<{ messages: { id: string }[] }>("mail.message.search", { mailbox: BOB, subject: "RTF attached" }, grace)).messages;
    const rtfFile = (await ok<{ messages: { attachments?: { name: string; blobId: string }[] }[] }>("mail.thread.get", { mailbox: BOB, message: withRtf.id }, grace))
      .messages.flatMap((message) => message.attachments ?? []).find((file) => file.name === "Rtf.msg")!;
    const fromRtf = await ok<Preview>("mail.attachment.preview", { mailbox: BOB, message: withRtf.id, attachment: rtfFile.blobId }, grace);
    assert.deepEqual([fromRtf.subject, fromRtf.text], ["RTF only", "From RTF"]);
    assert.match(fromRtf.html!, /<p>From <b>RTF<\/b>/);
    assert.doesNotMatch(fromRtf.html!, /script/);
    assert.deepEqual(await tool<Preview>("mail_attachment_preview", { mailbox: BOB, message: withRtf.id, attachment: rtfFile.blobId }, grace), fromRtf);
    const figures = await tool<{ name: string; content: string }>("mail_attachment_get", { mailbox: BOB, message: received.id, attachment: msg.blobId, part: opened.attachments[0].part }, grace);
    assert.deepEqual([figures.name, Buffer.from(figures.content, "base64").toString()], ["figures.csv", "a,b\n1,2"]);
    assert.equal((await capability("mail.attachment.preview", { mailbox: BOB, message: received.id, attachment: msg.blobId }, ada)).status, 403);
    assert.deepEqual(await ok("mail.remote.get", { mailbox: BOB, message: received.id }, grace), { mailbox: BOB, images: [] });
    assert.deepEqual((await tool<{ images: unknown[] }>("mail_remote_get", { mailbox: BOB, message: received.id }, grace)).images, []);
    // The message's source holds the title and the link, and nothing else of the sheet.
    const source = Buffer.from((await ok<{ content: string }>("mail.message.original.get", { mailbox: BOB, message: received.id }, grace)).content, "base64").toString();
    const text = /Content-Type: text\/plain[^\r\n]*\r?\n(?:[^\r\n]+\r?\n)*\r?\n([A-Za-z0-9+/=\r\n]+)/.exec(source)?.[1] ?? "";
    assert.match(Buffer.from(text.replace(/\s/g, ""), "base64").toString(), new RegExp(`Budget 2027\n${link.replace(/[.?/]/g, "\\$&")}`));
    assert.doesNotMatch(source, /image\//);

    // Shared through Drive, the card opens with the sheet's name; taken back, it is restricted again.
    await ok("drive.access.grant", { id: sheet, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada);
    // OD3: she reads the sheet, and is not told of Ada's mailbox it was sent from.
    assert.deepEqual(await ok("drive.file.sent.list", { id: sheet }, grace), []);
    assert.deepEqual(await tool("drive_file_sent_list", { id: sheet }, grace), []);
    assert.deepEqual((await read(grace)).cards, [{ file: sheet, link, access: "open", name: "Budget 2027", kind: "sheet" }]);
    await ok("drive.access.revoke", { id: sheet, subject: { kind: "user", id: "grace" } }, ada);
    assert.deepEqual((await read(grace)).cards, [{ file: sheet, link, access: "restricted" }]);
    // Grace cannot follow the link either: Drive refuses her the file.
    assert.ok([403, 404].includes((await call("GET", routes.file(sheet), undefined, grace)).status));

    // Ada sees each recipient's delivery over HTTP and MCP; Grace sees none of Ada's sent mail.
    const [mine] = (await ok<{ messages: { id: string }[] }>("mail.message.search", { mailbox: ALICE, folder: "sent", subject: "budget" }, ada)).messages;
    type DeliveryRow = { recipient: string; status: string; reason?: string; tries?: number; nextAt?: number; queue?: string; host?: string };
    const delivery = await tool<{ available: boolean; recipients: DeliveryRow[] }>("mail_delivery_get", { mailbox: ALICE, message: mine.id }, ada);
    assert.equal(delivery.available, true);
    const byRecipient = Object.fromEntries(delivery.recipients.map((record) => [record.recipient, record]));
    assert.equal(byRecipient[BOB]?.status, "delivered");
    assert.equal(byRecipient["defer@openworkspace.test"]?.status, "retrying");
    assert.equal(byRecipient["expire@openworkspace.test"]?.status, "bounced");
    assert.match(byRecipient["expire@openworkspace.test"]?.reason ?? "", /^550 /);
    // While it waits in the native mail queue, the queue says how many times it tried, when next and who answered (MAIL-031).
    const deferred = byRecipient["defer@openworkspace.test"]!;
    assert.deepEqual([deferred.tries, deferred.host, typeof deferred.nextAt, typeof deferred.queue], [2, "mx.openworkspace.test", "number", "string"]);
    const overHttp = await ok<{ recipients: DeliveryRow[] }>("mail.delivery.get", { mailbox: ALICE, message: mine.id }, ada);
    assert.equal(overHttp.recipients.length, delivery.recipients.length);
    assert.deepEqual(overHttp.recipients.find((r) => r.recipient === "defer@openworkspace.test"), deferred);
    assert.equal((await capability("mail.delivery.get", { mailbox: ALICE, message: mine.id }, grace)).status, 403);

    // The administrator finds it by recipient; a member may not search; the search is audited.
    const found = await ok<{ sends: { mailbox: string; user: string; recipients: { recipient: string; status: string }[] }[] }>("mail.admin.delivery.search", { recipient: "expire" });
    assert.deepEqual(found.sends.map((entry) => `${entry.mailbox} ${entry.user}`), [`${ALICE} ada`]);
    assert.ok(found.sends[0].recipients.length >= 3);
    assert.equal((await capability("mail.admin.delivery.search", {}, ada)).status, 403);
    const audit = await ok<{ capability: string }[]>("admin.audit.list", {});
    assert.ok(audit.some((record) => record.capability === "mail.admin.delivery.search"));
  });
}
