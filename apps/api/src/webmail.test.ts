import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Web Mail through the server's ways in (E2; MAIL-020, MAIL-021, MAIL-022, MAIL-024, MAIL-027; MAT-02), on both
 * databases, over HTTP and MCP: an administrator gives Ada alice@ and Grace bob@, makes support@ and lets Ada read and
 * send and Grace only read. Both find it among their mailboxes; Ada replies as support@, Grace sees the reply in its
 * sent mail and the audit names Ada; Grace's send as support@ is refused; once she is taken off, support@ is gone from
 * her list and refused. A send given the same id twice goes once. The mail server is the JMAP stand-in of
 * tests/support, not Stalwart; what a person sees is in tests/mail.spec.ts.
 */

const SECRET = "webmail-api-test-secret";
const standIn = fileURLToPath(new URL("../../../tests/support/jmap-server.mjs", import.meta.url));
const ALICE = "alice@openworkspace.test", BOB = "bob@openworkspace.test", SUPPORT = "support@openworkspace.test";

async function launch(context: TestContext) {
  const child = spawn(process.execPath, [standIn], { env: { ...process.env, PORT: "0", JMAP_SEED: "1", STALWART_RECOVERY_ADMIN: `admin:${SECRET}` }, stdio: ["ignore", "pipe", "inherit"] });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

interface ToolAnswer { isError?: boolean; content: { text: string }[] }
interface Summary { id: string; from: string; subject: string; unread: boolean; hasAttachment?: boolean }

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: members open a shared mailbox, reply as it by their rights, and lose it when taken off (MAT-02)`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const url = await launch(t);
    const { capability, mcp, person } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,admin,mail",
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
    await ok("admin.setting.change", { key: "mail.stalwart.mode", value: "test", expectedVersion: 0 });
    await ok("admin.setting.change", { key: "mail.stalwart.url", value: url, expectedVersion: 0 });
    await ok("admin.setting.change", { key: "mail.stalwart.secret", value: SECRET, expectedVersion: 0 });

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
    const found = (await ok<{ messages: Summary[] }>("mail.message.search", { mailbox: SUPPORT, from: "bob", hasAttachment: true, after: Date.now() - 60_000 }, ada)).messages;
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
    const sent = await tool<{ messages: Summary[] }>("mail_message_search", { mailbox: SUPPORT, folder: "sent" }, grace);
    assert.deepEqual(sent.messages.map((message) => `${message.from} ${message.subject}`), [`${SUPPORT} Re: Help please`]);
    assert.equal((await ok<{ messages: Summary[] }>("mail.message.search", { mailbox: BOB, subject: "Re: Help" }, grace)).messages[0].from, SUPPORT);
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
    assert.equal((await ok<{ total: number }>("mail.message.search", { mailbox: ALICE, subject: "Hello once" }, ada)).total, 1);
    assert.equal((await capability("mail.message.send", { mailbox: BOB, send: "grace-hello-1", to: [ALICE], subject: "Other", text: "Hi" }, grace)).status, 409);

    // Grace is taken off: after a refresh her list has no support@, and opening it directly is refused.
    await ok("mail.shared.member.set", { mailbox: SUPPORT, user: "grace", read: false, sendAs: false, manage: false });
    assert.deepEqual((await ok<{ mailboxes: { address: string }[] }>("mail.mailbox.list", {}, grace)).mailboxes.map((mailbox) => mailbox.address), [BOB]);
    assert.equal((await capability("mail.message.search", { mailbox: SUPPORT }, grace)).status, 403);
    assert.ok(await refusedTool("mail_thread_get", { mailbox: SUPPORT, message: found[0].id }, grace));
    // Nobody reaches another's personal mailbox.
    assert.equal((await capability("mail.message.search", { mailbox: ALICE }, grace)).status, 403);

    // The administrator removes support@: Ada loses it too.
    await ok("mail.shared.remove", { mailbox: SUPPORT });
    assert.deepEqual((await ok<{ mailboxes: { address: string }[] }>("mail.mailbox.list", {}, ada)).mailboxes.map((mailbox) => mailbox.address), [ALICE]);
    assert.deepEqual((await ok<{ shared: unknown[] }>("mail.shared.list")).shared, []);
  });
}
