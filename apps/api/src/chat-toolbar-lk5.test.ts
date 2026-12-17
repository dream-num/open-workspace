import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { routes } from "@open-workspace/core/api";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

interface ChatMessage {
  id: string;
  conversation: string;
  position: number;
  text: string;
  starred?: boolean;
  replies?: { replies: number; unread: number };
}
interface ConversationView {
  id: string;
  name: string;
  unread: number;
  readPosition: number;
}
interface StarredMessageView {
  conversation: string;
  conversationName: string;
  message: ChatMessage;
  starredAt: number;
}
const DEFAULT_QUICK_REACTIONS = ["👍", "😂", "❤️"] as const;

/*
 * LK5: Chat message toolbar & More menu server contracts (CHAT-139 to CHAT-145; acceptance scenarios 14–23).
 * Verified on BOTH SQLite and PostgreSQL, over BOTH HTTP and MCP:
 *   - Personal recent quick reactions synced via user-scoped `chat.quickReactions` (CHAT-139)
 *   - `chat.unread.mark` moves caller's read position just before a message on main timeline & threads (CHAT-141)
 *   - `chat.message.star`, `chat.message.unstar`, `chat.starred.list`: private per person, newest first, paginated,
 *     and automatically filtered out when access is lost (CHAT-142)
 *   - `chat.message.to.inbox`: delivers strictly to caller's own workspace mailbox via INBOX_FORWARD with file cards
 *     as links and link back; refuses without Mail/mailbox and never accepts another recipient (CHAT-144)
 *   - `chat.message.to.task`: creates an open task in caller's default personal Tasks list via SPACE_TODOS.createFromSource
 *     with <=120-char title, full text + link back in notes, and access-checked source ref (CHAT-145)
 */

const MAIL_SECRET = "lk5-chat-toolbar-mail-secret";
const mailStandIn = fileURLToPath(new URL("../../../tests/support/native-mail-server.mjs", import.meta.url));

async function launchMail(t: TestContext): Promise<string> {
  const child = spawn(process.execPath, [mailStandIn], {
    env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: MAIL_SECRET },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(async () => {
    if (child.exitCode !== null) return;
    const closed = once(child, "exit");
    child.kill();
    await closed;
  });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

let pgServer: TestPostgres | undefined;
before(async () => { pgServer = await startTestPostgres(); });
after(async () => { await pgServer?.stop(); });

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: LK5 unread mark, private stars, inbox forward, add to Tasks, and personal quick reactions over HTTP and MCP`, async (t) => {
    const mailUrl = await launchMail(t);
    const server = await accountsServer(t, {
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "off",
      WORKSPACE_MODULES: "files,drive,organization,authorization,admin,mail,chat,todos,notifications",
      ...(engine === "postgres" ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pgServer!.database() } : {}),
    });

    const ada = await server.person("ada", "owner");
    const grace = await server.person("grace", "member");
    const linus = await server.person("linus", "member");

    const ok = async <T = any>(id: string, input: object = {}, as: Headers = ada): Promise<T> => {
      const res = await server.capability(id, input, as);
      assert.equal(res.status, 200, `${id}: ${JSON.stringify(res.body)}`);
      return res.body as T;
    };

    const mcpOk = async <T = any>(name: string, args: object = {}, as: Headers = ada): Promise<T> => {
      const res = await server.mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: args }, as);
      assert.equal(res.status, 200, `mcp ${name}: ${JSON.stringify(res.body)}`);
      const result = res.body.result as { isError?: boolean; content: { text: string }[] };
      assert.ok(!result.isError, `mcp ${name}: ${result.content[0]?.text}`);
      return JSON.parse(result.content[0].text) as T;
    };

    const members = await ok<{ userId: string; name: string }[]>("organization.member.list", {}, ada);
    const idOf = (needle: string) => members.find((m) => m.name.toLowerCase().includes(needle))!.userId;
    const graceId = idOf("grace");
    const linusId = idOf("linus");

    const dm = await ok<ConversationView>("chat.conversation.create", { kind: "direct", people: [graceId] });
    const direct = { conversation: dm.id };
    await ok("chat.message.send", { ...direct, text: "Private history" });
    await mcpOk("chat.preference.update", { ...direct, blocked: true }, grace);
    assert.equal((await ok<{ may: { post: { allowed: boolean } } }>("chat.conversation.get", direct)).may.post.allowed, false);
    const shared = await ok<ConversationView>("chat.conversation.create", { kind: "space", name: "Shared", people: [idOf("ada"), graceId] }, linus);
    for (const user of [grace, linus]) await ok("chat.preference.update", { conversation: shared.id, notify: "all" }, user);
    const post = await ok<{ id: string }>("chat.message.send", { conversation: shared.id, text: "Shared before leaving" }, ada);
    const alerted = async (user: Headers) => (await ok<{ message: string }[]>("chat.notification.list", {}, user)).some(row => row.message === post.id);
    assert.equal(await alerted(grace), false);
    assert.equal(await alerted(linus), true);
    await ok("chat.conversation.leave", { conversation: shared.id }, ada);
    const afterLeave = await ok("chat.conversation.get", { conversation: shared.id }, grace);
    assert.deepEqual(afterLeave.blockedSenders, [idOf("ada")]);
    assert.equal(afterLeave.memberCount, 2);
    await ok("chat.preference.update", { ...direct, blocked: false, hidden: true }, grace);
    const visible = async () => (await mcpOk<ConversationView[]>("chat.conversation.list", {}, grace)).some(row => row.id === dm.id);
    assert.equal(await visible(), false);
    await ok("chat.message.send", { ...direct, text: "Visible again" });
    assert.equal(await visible(), true);
    await mcpOk("chat.conversation.clear", { ...direct, hide: true }, grace);
    assert.equal(await visible(), false);
    assert.equal((await ok("chat.message.list", direct, grace)).messages.length, 0);
    assert.equal((await ok("chat.message.list", direct)).messages.length, 2);

    // Create a space with Ada (manager), Grace, and Linus.
    const space = await ok<ConversationView>("chat.conversation.create", {
      kind: "space",
      name: "LK5 Toolbar Space",
      people: [graceId, linusId],
    }, ada);

    // Create a Drive file and share with the space so we test file-card links in Forward to inbox.
    const fileRes = await server.call("POST", routes.files, {
      name: "Q4 Launch Plan",
      kind: "doc",
      parentId: null,
    }, ada);
    assert.equal(fileRes.status, 201, JSON.stringify(fileRes.body));
    const file = fileRes.body as { id: string; name: string };
    await ok("drive.access.grant", { id: file.id, subject: { kind: "chat.conversation", id: space.id }, role: "viewer" }, ada);

    const m1 = await ok<ChatMessage>("chat.message.send", {
      conversation: space.id,
      text: "First milestone: review the launch plan before Friday.",
      files: [file.id],
    }, ada);
    const longText = "Second milestone: " + "verify every checklist item across engineering, legal, and operations ".repeat(3) + "end-marker.";
    const m2 = await ok<ChatMessage>("chat.message.send", {
      conversation: space.id,
      text: longText,
    }, ada);

    // -------------------------------------------------------------------------
    // 1. Personal recent quick reactions (CHAT-139)
    // -------------------------------------------------------------------------
    const initialStatusAda = await ok<{ quickReactions: string[]; hasMailbox: boolean; hasTasks: boolean }>("chat.status.get", {}, ada);
    assert.deepEqual(initialStatusAda.quickReactions, [...DEFAULT_QUICK_REACTIONS]);
    assert.equal(initialStatusAda.hasMailbox, false);
    assert.equal(initialStatusAda.hasTasks, true);

    await ok("chat.reaction.add", { conversation: space.id, message: m1.id, emoji: "🎉" }, ada);
    const afterOneAda = await ok<{ quickReactions: string[] }>("chat.status.get", {}, ada);
    assert.deepEqual(afterOneAda.quickReactions, ["🎉", "👍", "😂"]);

    await mcpOk("chat.reaction.add", { conversation: space.id, message: m2.id, emoji: "🔥" }, ada);
    const afterTwoAda = await ok<{ quickReactions: string[] }>("chat.status.get", {}, ada);
    assert.deepEqual(afterTwoAda.quickReactions, ["🔥", "🎉", "👍"]);

    // Grace's quick reactions remain independent defaults.
    const statusGrace = await ok<{ quickReactions: string[] }>("chat.status.get", {}, grace);
    assert.deepEqual(statusGrace.quickReactions, [...DEFAULT_QUICK_REACTIONS]);

    // -------------------------------------------------------------------------
    // 2. Mark as unread from message (CHAT-141) — HTTP & MCP, main & thread
    // -------------------------------------------------------------------------
    await ok("chat.read.mark", { conversation: space.id }, grace);
    const readConv = await ok<ConversationView>("chat.conversation.get", { conversation: space.id }, grace);
    assert.equal(readConv.unread, 0);

    const markedMain = await ok<{ conversation: string; thread: string | null; position: number; moved: boolean }>(
      "chat.unread.mark",
      { conversation: space.id, message: m1.id },
      grace,
    );
    assert.equal(markedMain.thread, null);
    assert.equal(markedMain.position, Math.max(0, m1.position - 1));
    assert.equal(markedMain.moved, true);

    const unreadAfterM1 = await ok<ConversationView>("chat.conversation.get", { conversation: space.id }, grace);
    assert.equal(unreadAfterM1.unread, 2);
    assert.equal(unreadAfterM1.readPosition, markedMain.position);

    // Read again, then mark M2 unread over MCP.
    await ok("chat.read.mark", { conversation: space.id }, grace);
    assert.equal((await ok<ConversationView>("chat.conversation.get", { conversation: space.id }, grace)).unread, 0);

    const markedMcp = await mcpOk<{ position: number; moved: boolean }>(
      "chat.unread.mark",
      { conversation: space.id, message: m2.id },
      grace,
    );
    assert.equal(markedMcp.moved, true);
    assert.equal((await ok<ConversationView>("chat.conversation.get", { conversation: space.id }, grace)).unread, 1);

    // Thread reply unread mark: Ada replies in thread under m1; Grace follows & reads, then marks reply unread.
    const reply = await ok<ChatMessage>("chat.message.send", { conversation: space.id, thread: m1.id, text: "Thread follow-up" }, ada);
    await ok("chat.thread.follow", { conversation: space.id, thread: m1.id, following: true }, grace);
    await ok("chat.read.mark", { conversation: space.id, thread: m1.id }, grace);
    assert.equal((await ok<ChatMessage>("chat.message.get", { conversation: space.id, message: m1.id }, grace)).replies?.unread, 0);

    await ok("chat.unread.mark", { conversation: space.id, thread: m1.id, message: reply.id }, grace);
    assert.equal((await ok<ChatMessage>("chat.message.get", { conversation: space.id, message: m1.id }, grace)).replies?.unread, 1);

    // A single conversation-wide read clears both manually marked timelines.
    const all = { conversation: space.id, all: true };
    assert.equal((await mcpOk<{ moved: boolean }>("chat.read.mark", all, grace)).moved, true);
    assert.equal((await ok<ConversationView>("chat.conversation.get", { conversation: space.id }, grace)).unread, 0);
    assert.equal((await ok<ChatMessage>("chat.message.get", { conversation: space.id, message: m1.id }, grace)).replies?.unread, 0);
    assert.equal((await ok<{ moved: boolean }>("chat.read.mark", all, grace)).moved, false);

    // -------------------------------------------------------------------------
    // 3. Private starred messages (CHAT-142) — HTTP & MCP, privacy, pagination, access loss
    // -------------------------------------------------------------------------
    const star1 = await ok<{ starred: boolean }>("chat.message.star", { conversation: space.id, message: m1.id }, grace);
    assert.equal(star1.starred, true);
    // Slight tick so m2 has a strictly newer starredAt if wall clock is fast.
    await new Promise((r) => setTimeout(r, 5));
    const star2 = await mcpOk<{ starred: boolean }>("chat.message.star", { conversation: space.id, message: m2.id }, grace);
    assert.equal(star2.starred, true);

    // Privacy: Grace sees starred=true; Ada does NOT.
    assert.equal((await ok<ChatMessage>("chat.message.get", { conversation: space.id, message: m1.id }, grace)).starred, true);
    assert.equal((await ok<ChatMessage>("chat.message.get", { conversation: space.id, message: m1.id }, ada)).starred, undefined);

    const graceStarred = await ok<{ messages: StarredMessageView[]; cursor?: string }>("chat.starred.list", {}, grace);
    assert.deepEqual(graceStarred.messages.map((entry) => entry.message.id), [m2.id, m1.id]);
    assert.equal(graceStarred.messages[0].conversationName, "LK5 Toolbar Space");

    // Pagination over MCP.
    const page1 = await mcpOk<{ messages: StarredMessageView[]; cursor?: string }>("chat.starred.list", { limit: 1 }, grace);
    assert.equal(page1.messages.length, 1);
    assert.equal(page1.messages[0].message.id, m2.id);
    assert.ok(page1.cursor, "expected cursor for second page");
    const page2 = await mcpOk<{ messages: StarredMessageView[]; cursor?: string }>("chat.starred.list", { limit: 1, cursor: page1.cursor }, grace);
    assert.equal(page2.messages.length, 1);
    assert.equal(page2.messages[0].message.id, m1.id);

    // Ada sees zero starred messages.
    const adaStarred = await ok<{ messages: StarredMessageView[] }>("chat.starred.list", {}, ada);
    assert.equal(adaStarred.messages.length, 0);

    // Unstar m1 over MCP.
    const unstarred = await mcpOk<{ starred: boolean }>("chat.message.unstar", { conversation: space.id, message: m1.id }, grace);
    assert.equal(unstarred.starred, false);
    assert.deepEqual((await ok<{ messages: StarredMessageView[] }>("chat.starred.list", {}, grace)).messages.map((e) => e.message.id), [m2.id]);

    // -------------------------------------------------------------------------
    // 4. Forward to inbox (CHAT-144) — Mail unavailable -> error, Mail available -> caller's own mailbox only
    // -------------------------------------------------------------------------
    const beforeMail = await server.capability("chat.message.to.inbox", { conversation: space.id, message: m1.id }, grace);
    assert.equal(beforeMail.status, 503);
    assert.equal((beforeMail.body as { code?: string }).code, "not_configured");

    // Configure native mail stand-in and provision Grace's workspace mailbox (not Linus's).
    const orgSettings = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, ada);
    const ver = (key: string) => orgSettings.find((s) => s.key === key)?.own?.version ?? 0;
    await ok("admin.setting.change", { key: "mail.native.mode", value: "test", expectedVersion: ver("mail.native.mode") }, ada);
    await ok("admin.setting.change", { key: "mail.native.url", value: mailUrl, expectedVersion: ver("mail.native.url") }, ada);
    await ok("admin.setting.change", { key: "mail.native.secret", value: MAIL_SECRET, expectedVersion: ver("mail.native.secret") }, ada);
    await ok("mail.admin.mailbox.create", { user: graceId, address: "grace@openworkspace.test", name: "Grace Hopper" }, ada);

    assert.equal((await ok<{ hasMailbox: boolean }>("chat.status.get", {}, grace)).hasMailbox, true);
    assert.equal((await ok<{ hasMailbox: boolean }>("chat.status.get", {}, linus)).hasMailbox, false);

    // Never accepts another recipient field.
    const forgedRecipient = await server.capability("chat.message.to.inbox", {
      conversation: space.id, message: m1.id, to: "someone-else@outside.example",
    }, grace);
    assert.equal(forgedRecipient.status, 400);

    // Forward m1 (with file card) via HTTP and m2 via MCP into Grace's own inbox.
    const fwd1 = await ok<{ delivered: boolean; mailId?: string }>("chat.message.to.inbox", { conversation: space.id, message: m1.id }, grace);
    assert.equal(fwd1.delivered, true);
    assert.ok(fwd1.mailId);

    const fwd2 = await mcpOk<{ delivered: boolean; mailId?: string }>("chat.message.to.inbox", { conversation: space.id, message: m2.id }, grace);
    assert.equal(fwd2.delivered, true);

    const inboxPage = await ok<{ messages: { id: string; subject: string; preview?: string }[] }>("mail.message.search", {
      mailbox: "grace@openworkspace.test",
      folder: "inbox",
      limit: 20,
    }, grace);
    const deliveredMail = inboxPage.messages.find((entry) => entry.id === fwd1.mailId);
    assert.ok(deliveredMail, "forwarded message must appear in caller's own inbox");
    assert.match(deliveredMail.subject, /LK5 Toolbar Space/);

    const fullMail = await ok<{ messages: { id: string; text: string }[] }>("mail.thread.get", {
      mailbox: "grace@openworkspace.test",
      message: fwd1.mailId!,
    }, grace);
    const body = fullMail.messages[0]?.text ?? "";
    assert.match(body, /First milestone: review the launch plan/);
    assert.match(body, /Q4 Launch Plan/);
    assert.match(body, new RegExp(`#/file/${file.id}`));
    assert.match(body, new RegExp(`#/chat/c/${space.id}/m/${m1.id}`));

    // Linus (no mailbox) is refused.
    const linusInboxFail = await server.capability("chat.message.to.inbox", { conversation: space.id, message: m1.id }, linus);
    assert.equal(linusInboxFail.status, 503);
    assert.equal((linusInboxFail.body as { code?: string }).code, "not_configured");

    // -------------------------------------------------------------------------
    // 5. Add to Tasks (CHAT-145) — HTTP & MCP, <=120-char title, full notes + link, source ref
    // -------------------------------------------------------------------------
    const toTask1 = await ok<{ task: { id: string; list: string; title: string } }>(
      "chat.message.to.task",
      { conversation: space.id, message: m2.id },
      grace,
    );
    assert.ok(toTask1.task.title.length <= 120, `title must be <=120 chars, got ${toTask1.task.title.length}`);
    assert.ok(toTask1.task.title.startsWith("Second milestone:"));

    const toTask2 = await mcpOk<{ task: { id: string; list: string; title: string } }>(
      "chat.message.to.task",
      { conversation: space.id, message: m1.id },
      grace,
    );
    assert.equal(toTask2.task.title, "First milestone: review the launch plan before Friday.");

    const graceTasks = await ok<{ items: { id: string; title: string; notes?: string; state: string; source?: { type: string; id?: string; anchor?: { kind: string; id: string }; available: boolean } }[] }>(
      "todos.item.list",
      {},
      grace,
    );
    const savedLong = graceTasks.items.find((item) => item.id === toTask1.task.id);
    assert.ok(savedLong, "created task must be in caller's default Tasks list");
    assert.equal(savedLong.state, "open");
    assert.ok(savedLong.notes?.includes("end-marker."), "notes must contain the full message text");
    assert.ok(savedLong.notes?.includes(`#/chat/c/${space.id}/m/${m2.id}`), "notes must contain link back to message");
    assert.equal(savedLong.source?.type, "chat.conversation");
    assert.equal(savedLong.source?.id, space.id);
    assert.equal(savedLong.source?.anchor?.id, m2.id);
    assert.equal(savedLong.source?.available, true);

    // -------------------------------------------------------------------------
    // 6. Access revocation: removing Grace from space hides her starred messages & flips task source unavailable
    // -------------------------------------------------------------------------
    await ok("chat.member.remove", { conversation: space.id, user: graceId }, ada);

    const starredAfterRemoval = await ok<{ messages: StarredMessageView[] }>("chat.starred.list", {}, grace);
    assert.equal(starredAfterRemoval.messages.length, 0, "starred messages must disappear when caller loses access");

    const tasksAfterRemoval = await ok<{ items: { id: string; source?: { available: boolean } }[] }>("todos.item.list", {}, grace);
    const savedAfterRemoval = tasksAfterRemoval.items.find((item) => item.id === toTask1.task.id);
    assert.equal(savedAfterRemoval?.source?.available, false, "task source must report unavailable after losing access");
  });
}
