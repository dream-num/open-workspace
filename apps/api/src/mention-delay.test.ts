import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import type { AttentionItemView } from "@open-workspace/core/attention";
import { SYSTEM_ACTOR } from "@open-workspace/core/context";
import type { EventEnvelope } from "@open-workspace/core/event";
import { LIVE_PROTOCOL, LIVE_ROUTE, type LiveServerMessage } from "@open-workspace/core/live";
import type { PendingMention, PendingMentions } from "@open-workspace/core/mention";
import type { NotificationPage } from "@open-workspace/core/notification";
import type { EventPage } from "@open-workspace/core/subscription";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Mentions held before their people are told (MN1, decision 0094), through the server as it is put together, on both
 * databases, over HTTP as the page calls it and over MCP as a program does. A module publishes its mention and that
 * is all it does: here the notifications module's test fixture, for a comment of a real Drive folder, and To-dos, for a
 * related member. The package's scenarios, by name: a mention is told only after the organization's delay; one undone
 * or removed before it ends is never told; the delay is held on the server, so a program's mention is held the same
 * way; whoever lost access to the place meanwhile is told nothing; a delay of 0 tells at once.
 */

const MODULES = "files,drive,organization,authorization,admin,localization,notifications,notificationsfixture,calendar,todos,chat";
const DELAY_SECONDS = 2;

async function until<T>(what: () => T | Promise<T>, done: (value: T) => boolean, timeout = 15_000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await what();
    if (done(value)) return value;
    if (Date.now() > end) throw new Error(`Waited ${timeout} ms in vain; last: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
/** Longer than the delay and the worker's passes after it: what is not told by then is not told. */
const pastTheDelay = () => new Promise((resolve) => setTimeout(resolve, DELAY_SECONDS * 1000 + 1500));

type Pending = PendingMentions;
interface Held { type: string; subject?: string; data: Record<string, unknown> }

async function workspace(context: TestContext, database: "sqlite" | "postgres", workerInterval = "50") {
  const pg = database === "postgres" ? await startTestPostgres() : undefined;
  let server: Awaited<ReturnType<typeof accountsServer>>;
  try {
    server = await accountsServer(context, {
      WORKSPACE_MODULES: MODULES, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: workerInterval, WORKSPACE_TESTING: "1",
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
  const tool = async <T>(id: string, input: object, headers: Headers): Promise<{ isError?: boolean; value: T }> => {
    const result = (await server.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, headers)).body.result as { isError?: boolean; content: { text: string }[] };
    return { ...(result.isError ? { isError: true } : {}), value: (result.isError ? result.content[0].text : JSON.parse(result.content[0].text)) as T };
  };
  const hedy = await server.person("hedy", "owner");
  const ada = await server.person("ada", "member");
  const bob = await server.person("bob", "member");
  const pending = (who: Headers) => ok<Pending>("notifications.mention.pending", {}, who);
  const list = (who: Headers) => ok<NotificationPage>("notifications.notification.list", {}, who);
  const events = async (type: string): Promise<Held[]> => (await server.database.work.outbox.list({ workspace: "default", type, limit: 100 }))
    .map((event) => ({ type: event.type, subject: event.subject, data: event.data as Record<string, unknown> })).reverse();
  const delay = async (seconds: number, expectedVersion: number) => ok("admin.setting.change", { key: "notifications.mention.delaySeconds", value: seconds, expectedVersion }, hedy);
  /** Hands an event on to the notifications module once more, as a delivery tried again does, and waits until it was. */
  const handOnAgain = async (event: string) => {
    const id = randomUUID();
    const at = Date.now();
    await server.database.work.tasks.add({
      id, workspace: "default", kind: "workspace.event.deliver", queue: "events", priority: "interactive", state: "queued", input: { event, subscriber: "notifications.sources" },
      attempts: 0, maxAttempts: 8, runAfter: at, actor: SYSTEM_ACTOR, scopes: [], requestId: randomUUID(), correlationId: randomUUID(), cancelRequested: false, createdAt: at,
    });
    await until(() => server.database.work.tasks.get(id), (task) => task?.state === "done");
  };
  return { ...server, ok, tool, hedy, ada, bob, pending, list, events, delay, handOnAgain };
}

for (const database of ["sqlite", "postgres"] as const) {
test(database + ": app feeds share read state, filter before paging and hide a file after revocation", async context => {
  const { ok, tool, app, ada, bob, list, delay } = await workspace(context, database);
  await delay(0, 0);
  const { id } = await ok<{ id: string }>("drive.folder.create", { name: "Launch plan" }, ada);
  const subject = { kind: "user", id: "bob" };
  await ok("drive.access.grant", { id, subject, role: "viewer", notify: true }, ada);
  const first = await until(() => list(bob), page => page.notifications.some(row => row.app === "drive"));
  const shared = first.notifications.find(row => row.app === "drive")!;
  assert.equal(shared.category, "shared");
  assert.equal(shared.link, `/#/folder/${id}`);
  const event = await ok<{ id: string }>("calendar.event.create", {
    title: "Review", time: { kind: "allDay", start: "2030-12-10", end: "2030-12-11" }, attendees: ["bob"],
    descriptionLines: [{ runs: [{ text: "Ask " }, { text: "@bob", person: "bob" }, { text: " and @bob", person: "bob" }] }],
  }, ada);
  const sources = [{ app: "drive" }, { app: "calendar", category: "mention" }];
  const read = (before?: string) => ok<NotificationPage>("notifications.notification.list", { sources, before, limit: 1 }, bob);
  const page = await until(() => read(), result => Boolean(result.next));
  const [mention] = page.notifications;
  assert.deepEqual([mention.category, mention.link], ["mention", `/#/calendar?event=${event.id}&anchor=1`]);
  assert.deepEqual((await read(page.next)).notifications.map(row => row.id), [shared.id]);
  const program = await app("Bob's assistant", bob);
  const count = () => tool<{ sources: { app: string; category: string; unread: number }[] }>("notifications.notification.count", { bySource: true }, program.headers);
  assert.deepEqual((await count()).value.sources.find(row => row.category === "mention"), { app: "calendar", category: "mention", unread: 1 });
  await ok("notifications.notification.read", { ids: [mention.id] }, bob);
  assert.equal((await count()).value.sources.some(row => row.category === "mention"), false);
  assert.ok((await read()).notifications[0].readAt);
  assert.equal((await ok<NotificationPage>("notifications.notification.list", { sources, since: mention.at + 1 }, bob)).notifications.length, 0);
  await ok("drive.access.revoke", { id, subject }, ada);
  const hidden = (await read(page.next)).notifications[0];
  assert.deepEqual([hidden.link, hidden.resource, hidden.body], [undefined, undefined, undefined]);
  const bell = await ok<{ items: AttentionItemView[] }>("notifications.attention.list", { status: "all" }, bob);
  const redacted = bell.items.find(item => item.id === shared.id)!;
  assert.equal(redacted.title, hidden.title);
  assert.doesNotMatch(JSON.stringify(redacted), /Launch plan/);
  assert.deepEqual(redacted.secondLevelLinks, []);
  assert.equal((await ok<NotificationPage>("notifications.notification.list", { sources }, ada)).notifications.length, 0);
});

test(database + ": Calendar cancels removed mentions and ignores plain names and non-guests", async context => {
  const { ok, ada, bob, pending, delay } = await workspace(context, database);
  await delay(10, 0);
  const event = await ok<{ id: string }>("calendar.event.create", {
    title: "Review", time: { kind: "allDay", start: "2030-12-10", end: "2030-12-11" }, attendees: ["bob"],
    descriptionLines: [{ runs: [{ text: "@bob", person: "bob" }, { text: "@hedy", person: "hedy" }] }],
  }, ada);
  const held = await until(() => pending(ada), result => result.mentions.length > 0);
  assert.deepEqual(held.mentions.map(row => row.person.id), ["bob"]);
  await ok("calendar.event.update", { event: event.id, expectedVersion: 1, description: "Ask @bob" }, ada);
  await until(() => pending(ada), result => result.mentions.length === 0);
  assert.deepEqual((await pending(bob)).mentions, []);
});

test(database + ": a Chat read position clears only covered alerts and keeps mention history", async context => {
  const { ok, ada, bob, list, delay } = await workspace(context, database);
  await delay(0, 0);
  const { id } = await ok<{ id: string }>("chat.conversation.create", { kind: "space", name: "Plans", people: ["bob"] }, ada);
  const resource = { workspace: "default", type: "chat.conversation", id };
  const send = (text: string) => ok<{ id: string }>("chat.message.send", { conversation: id, text, mentions: [
    { ref: { kind: "person", id: "bob", resource }, start: 0, length: 4 },
  ] }, ada);
  const first = await send("@bob first");
  const second = await send("@bob second");
  await until(() => list(bob), result => result.unread === 2);
  await ok("chat.read.mark", { conversation: id, message: first.id }, bob);
  const result = await until(() => list(bob), result => result.unread === 1);
  assert.ok(result.notifications.find(row => row.link?.endsWith(first.id))?.readAt);
  const history = await ok<{ id: string; unreadMention: boolean }[]>("chat.mention.list", {}, bob);
  assert.deepEqual(history.map(row => [row.id, row.unreadMention]), [[second.id, true], [first.id, false]]);
});

test(database + ": a mention is told only after the organization's delay, and one undone, removed or no longer readable before it ends is never told, over HTTP and MCP", async (context) => {
  const { app, ok, tool, capability, hedy, ada, bob, pending, list, events, delay } = await workspace(context, database);
  // The default is Gmail's five seconds; an administrator changes it, within 0 to 30, and nobody else does.
  assert.equal((await pending(ada)).delaySeconds, 5);
  assert.equal((await capability("admin.setting.change", { key: "notifications.mention.delaySeconds", value: 31, expectedVersion: 0 }, hedy)).status, 400);
  assert.equal((await capability("admin.setting.change", { key: "notifications.mention.delaySeconds", value: 1, expectedVersion: 0 }, ada)).status, 403);
  await delay(DELAY_SECONDS, 0);
  // Where the mentions are made: a folder of Ada's that Bob may read.
  const folder = await ok<{ id: string }>("drive.folder.create", { name: "Launch plan" }, ada);
  await ok("drive.access.grant", { id: folder.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);
  // The program signed in for Ada: what she does in the page, it does over MCP.
  const program = await app("Ada's assistant", ada);
  const mentionBob = (comment: string, who: Headers = ada) => ok("notificationsfixture.mention.create", { user: "bob", file: folder.id, comment }, who);

  /* ---- Told after the delay, once. ---- */
  await mentionBob("c1");
  const { mentions: [held] } = await until(() => pending(ada), (answer) => answer.mentions.length === 1);
  assert.deepEqual({ ...held, id: "", createdAt: 0, dueAt: 0 }, { id: "", person: { id: "bob", name: "bob" }, app: "notificationsfixture", resource: { type: "drive.file", id: folder.id }, anchor: { kind: "comment", id: "c1" }, createdAt: 0, dueAt: 0 });
  assert.equal(held.dueAt - held.createdAt, DELAY_SECONDS * 1000);
  // Recorded, and nobody told: Bob's list and count are empty, and he reads nothing of what is held.
  assert.deepEqual([(await list(bob)).notifications.length, (await ok<{ unread: number }>("notifications.notification.count", {}, bob)).unread], [0, 0]);
  assert.deepEqual((await pending(bob)).mentions, []);
  // The program reads the same over MCP.
  const overMcp = await tool<Pending>("notifications.mention.pending", {}, program.headers);
  assert.deepEqual([overMcp.isError, overMcp.value.mentions, overMcp.value.delaySeconds], [undefined, [held], DELAY_SECONDS]);
  // The server's own time comes with it, so a page counts down by it whatever its clock says.
  assert.ok(overMcp.value.at >= held.createdAt && overMcp.value.at < held.dueAt);
  const told = await until(() => list(bob), (page) => page.notifications.length === 1);
  assert.deepEqual([told.unread, told.notifications[0].title, told.notifications[0].category, told.notifications[0].link], [1, "ada mentioned you in a comment", "mention", `/d/${folder.id}`]);
  assert.ok(told.notifications[0].at >= held.dueAt, "told no earlier than when the delay ended");
  await until(() => pending(ada), (answer) => answer.mentions.length === 0);
  assert.deepEqual((await events("notifications.mention.held")).map((event) => [event.subject, event.data.mention, event.data.person, event.data.dueAt]), [["ada", held.id, "bob", held.dueAt]]);
  assert.deepEqual(await until(() => events("notifications.mention.told"), (found) => found.length === 1), [{ type: "notifications.mention.told", subject: "ada",
    data: { mention: held.id, person: "bob", app: "notificationsfixture", resource: { type: "drive.file", id: folder.id }, anchor: { kind: "comment", id: "c1" } } }]);
  // Told, it is too late to undo: over HTTP and over MCP alike.
  assert.equal((await capability("notifications.mention.undo", { mention: held.id }, ada)).status, 404);
  assert.equal((await tool("notifications.mention.undo", { mention: held.id }, program.headers)).isError, true);

  /* ---- Undone before the delay ends: by the page over HTTP, by a program over MCP, and by nobody else. ---- */
  await mentionBob("c2");
  const [second] = (await until(() => pending(ada), (answer) => answer.mentions.length === 1)).mentions;
  assert.equal((await capability("notifications.mention.undo", { mention: second.id }, bob)).status, 404);
  assert.equal((await capability("notifications.mention.undo", { mention: second.id }, hedy)).status, 404);
  assert.deepEqual(await ok("notifications.mention.undo", { mention: second.id }, ada), { mention: second });
  // A program's own mention is held the same way, and it takes it back itself.
  const made = await tool<{ event: string }>("notificationsfixture.mention.create", { user: "bob", file: folder.id, comment: "c3" }, program.headers);
  assert.equal(made.isError, undefined, JSON.stringify(made.value));
  const [third] = (await until(() => tool<Pending>("notifications.mention.pending", {}, program.headers), (answer) => answer.value.mentions.length === 1)).value.mentions;
  assert.equal(third.anchor?.id, "c3");
  const undone = await tool<{ mention: PendingMention }>("notifications.mention.undo", { mention: third.id }, program.headers);
  assert.deepEqual([undone.isError, undone.value.mention.id], [undefined, third.id]);
  assert.deepEqual((await pending(ada)).mentions, []);

  /* ---- Removed from its text before the delay ends. ---- */
  await mentionBob("c4");
  const [fourth] = (await until(() => pending(ada), (answer) => answer.mentions.length === 1)).mentions;
  await ok("notificationsfixture.mention.remove", { user: "bob", file: folder.id, comment: "c4" }, ada);
  await until(() => pending(ada), (answer) => answer.mentions.length === 0);

  /* ---- Bob loses access to the place before the delay ends. ---- */
  await mentionBob("c5");
  const [fifth] = (await until(() => pending(ada), (answer) => answer.mentions.length === 1)).mentions;
  await ok("drive.access.revoke", { id: folder.id, subject: { kind: "user", id: "bob" } }, ada);
  await until(() => events("notifications.mention.dropped"), (found) => found.length === 4);
  await pastTheDelay();
  // None of the four reached Bob: his list still holds the first mention and nothing else.
  assert.deepEqual((await list(bob)).notifications.map((entry) => entry.id), [told.notifications[0].id]);
  assert.deepEqual((await events("notifications.mention.dropped")).map((event) => [event.subject, event.data.mention, event.data.reason]),
    [["ada", second.id, "undone"], ["ada", third.id, "undone"], ["ada", fourth.id, "removed"], ["ada", fifth.id, "access"]]);
  assert.equal((await events("notifications.mention.told")).length, 1);

  /* ---- A delay of 0 tells at once and holds nothing. ---- */
  await delay(0, 1);
  await ok("drive.access.grant", { id: folder.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);
  await mentionBob("c6");
  await until(() => list(bob), (page) => page.notifications.length === 2, 3_000);
  assert.deepEqual([(await pending(ada)).mentions, (await pending(ada)).delaySeconds], [[], 0]);
  assert.equal((await events("notifications.mention.held")).length, 5);
});

test(database + ": a mention made and taken out again at once is never told, in whatever order the worker hands the two events on", async (context) => {
  // The worker's own pace, a second: a mention and its removal are handed on in one round, at once and in no order.
  const { ok, ada, bob, pending, list, events, delay } = await workspace(context, database, "1000");
  await delay(DELAY_SECONDS, 0);
  const folder = await ok<{ id: string }>("drive.folder.create", { name: "Typing" }, ada);
  await ok("drive.access.grant", { id: folder.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);
  const comments = Array.from({ length: 10 }, (_, index) => `typed-${index}`);
  for (const comment of comments) {
    await ok("notificationsfixture.mention.create", { user: "bob", file: folder.id, comment }, ada);
    await ok("notificationsfixture.mention.remove", { user: "bob", file: folder.id, comment }, ada);
  }
  // One left in place among them is told, so the wait below is long enough for the others to have been.
  await ok("notificationsfixture.mention.create", { user: "bob", file: folder.id, comment: "kept" }, ada);
  const told = await until(() => list(bob), (page) => page.notifications.length >= 1, 20_000);
  await pastTheDelay();
  assert.deepEqual((await list(bob)).notifications.map((entry) => entry.id), [told.notifications[0].id]);
  assert.deepEqual((await events("notifications.mention.told")).map((event) => (event.data.anchor as { id: string }).id), ["kept"]);
  assert.deepEqual((await pending(ada)).mentions, []);
  // Put in again after that, the name is a newer mention and is told.
  await ok("notificationsfixture.mention.create", { user: "bob", file: folder.id, comment: "typed-0" }, ada);
  await until(() => list(bob), (page) => page.notifications.length === 2, 20_000);
});

test(database + ": To-dos gets the delay, the undo and the cancellation from its mention events alone", async (context) => {
  const { ok, ada, bob, pending, list, events, delay } = await workspace(context, database);
  await delay(DELAY_SECONDS, 0);
  const todo = await ok<{ id: string }>("todos.item.create", { title: "Draft the press release" }, ada);
  // Ada adds Bob with @ and takes him out again before the delay ends: he is told nothing.
  await ok("todos.item.update", { item: todo.id, related: ["bob"] }, ada);
  const [first] = (await until(() => pending(ada), (answer) => answer.mentions.length === 1)).mentions;
  assert.deepEqual([first.app, first.person.id, first.resource, first.anchor], ["todos", "bob", { type: "todos.item", id: todo.id }, undefined]);
  await ok("todos.item.update", { item: todo.id, related: [] }, ada);
  await until(() => pending(ada), (answer) => answer.mentions.length === 0);
  assert.deepEqual((await events("todos.mention.removed")).map((event) => event.data), [{ mention: { kind: "person", id: "bob", resource: { workspace: "default", type: "todos.item", id: todo.id } } }]);
  // Added again and undone from the notice: still nothing.
  await ok("todos.item.update", { item: todo.id, related: ["bob"] }, ada);
  const [again] = (await until(() => pending(ada), (answer) => answer.mentions.length === 1)).mentions;
  await ok("notifications.mention.undo", { mention: again.id }, ada);
  // A to-do deleted with someone still held for it: dropped with it.
  const other = await ok<{ id: string }>("todos.item.create", { title: "Book the room", related: ["bob"] }, ada);
  await until(() => pending(ada), (answer) => answer.mentions.length === 1);
  await ok("todos.item.delete", { item: other.id }, ada);
  await until(() => pending(ada), (answer) => answer.mentions.length === 0);
  await pastTheDelay();
  assert.deepEqual((await list(bob)).notifications.filter((entry) => entry.category === "mention"), []);
  assert.deepEqual((await events("notifications.mention.dropped")).map((event) => event.data.reason), ["removed", "undone", "removed"]);
  // Left in place, the mention is told when the delay ends, with the to-do as where it leads.
  const kept = await ok<{ id: string }>("todos.item.create", { title: "Send the invitations", related: ["bob"] }, ada);
  const told = await until(() => list(bob), (page) => page.notifications.some((entry) => entry.category === "mention"));
  assert.deepEqual(told.notifications.filter((entry) => entry.category === "mention").map((entry) => [entry.app, entry.title, entry.resource]), [["todos", "ada mentioned you", { type: "todos.item", id: kept.id }]]);
});

test(database + ": in To-dos a person added again once the earlier mention ended is a new mention: the same notice and a new telling, whatever they did with the earlier notification", async (context) => {
  const { ok, ada, bob, pending, list, events, delay, database: stores, handOnAgain } = await workspace(context, database);
  await delay(DELAY_SECONDS, 0);
  // Two to-dos Ada relates Bob to. He keeps what he is told of the first, read, and removes what he is told of the
  // second from his list; Ada can see nothing of that.
  const kept = await ok<{ id: string }>("todos.item.create", { title: "Draft the press release", related: ["bob"] }, ada);
  const removed = await ok<{ id: string }>("todos.item.create", { title: "Book the room", related: ["bob"] }, ada);
  const names = new Map([[kept.id, "kept"], [removed.id, "removed"]]);
  const told = async () => (await list(bob)).notifications.filter((entry) => entry.category === "mention")
    .map((entry) => ({ id: entry.id, todo: names.get(entry.resource!.id)!, unread: entry.readAt === undefined })).sort((left, right) => left.todo.localeCompare(right.todo));
  const per = async (type: string) => (await events(type)).map((event) => names.get((event.data.resource as { id: string }).id)).sort();
  const handled = async () => {
    const entries = await told();
    await ok("notifications.notification.read", { ids: [entries.find((entry) => entry.todo === "kept")!.id] }, bob);
    await ok("notifications.notification.remove", { ids: [entries.find((entry) => entry.todo === "removed")!.id] }, bob);
    assert.deepEqual((await told()).map((entry) => [entry.todo, entry.unread]), [["kept", false]]);
  };
  /** Ada takes Bob out of both to-dos and adds him again: what she sees, and what Bob is told when the delay ends. */
  const again = async (heldBefore: number) => {
    const before = await told();
    for (const todo of [kept, removed]) {
      await ok("todos.item.update", { item: todo.id, related: [] }, ada);
      await ok("todos.item.update", { item: todo.id, related: ["bob"] }, ada);
    }
    const notice = (await until(() => pending(ada), (answer) => answer.mentions.length === 2)).mentions;
    assert.deepEqual(notice.map((entry) => [names.get(entry.resource!.id), entry.person.id]).sort(), [["kept", "bob"], ["removed", "bob"]]);
    assert.equal((await events("notifications.mention.held")).length, heldBefore + 2);
    const after = await until(told, (entries) => entries.length === 2 && entries.every((entry) => entry.unread && !before.some((earlier) => earlier.id === entry.id)));
    assert.deepEqual(after.map((entry) => entry.todo), ["kept", "removed"]);
    await until(() => pending(ada), (answer) => answer.mentions.length === 0);
  };

  await until(told, (entries) => entries.length === 2);
  await handled();
  // The same day, while what became of the first mentions is still kept.
  await again(2);
  await handled();
  // A day later, when that is forgotten: the rows of ended mentions are swept, as they are after a day.
  await stores.notifications.sweepMentions(Date.now() + 1, 0);
  await again(4);
  assert.deepEqual(await per("notifications.mention.held"), ["kept", "kept", "kept", "removed", "removed", "removed"]);
  assert.deepEqual(await until(() => per("notifications.mention.told"), (found) => found.length === 6), ["kept", "kept", "kept", "removed", "removed", "removed"]);
  assert.deepEqual(await per("notifications.mention.dropped"), []);

  // The last mention's event handed on again holds nothing and tells nobody twice.
  const last = (await stores.work.outbox.list({ workspace: "default", type: "todos.mention.created", limit: 100 }))
    .find((event) => (event.data as { mention: { resource: { id: string } } }).mention.resource.id === kept.id)!;
  const entries = await told();
  await handOnAgain(last.id);
  assert.deepEqual((await pending(ada)).mentions, []);
  await pastTheDelay();
  assert.deepEqual([await told(), (await events("notifications.mention.held")).length], [entries, 6]);
});

test(database + ": Chat delivers the message at once and holds only the mention's own alert, which Undo or an edit takes back, for a name and for everyone", async (context) => {
  const { person, ok, ada, bob, pending, list, delay, database: stores, handOnAgain } = await workspace(context, database);
  const grace = await person("grace", "member");
  await delay(DELAY_SECONDS, 0);
  const room = await ok<{ id: string }>("chat.conversation.create", { kind: "space", name: "Launch", people: ["bob", "grace"] }, ada);
  const resource = { workspace: "default", type: "chat.conversation", id: room.id };
  // Grace hears of every message in the space; Bob of mentions only, as a space is by default.
  await ok("chat.preference.update", { conversation: room.id, notify: "all" }, grace);
  interface ChatNotice { message: string; reason: string }
  const chatTold = async (who: Headers, message: string) => (await ok<ChatNotice[]>("chat.notification.list", {}, who)).filter((entry) => entry.message === message).map((entry) => entry.reason);
  const unread = (who: Headers) => ok<{ conversations: number; mentions: number }>("chat.unread.get", {}, who);
  const mentioning = async (who: Headers) => (await ok<{ id: string }[]>("chat.mention.list", {}, who)).map((entry) => entry.id);
  const bell = async (who: Headers) => (await list(who)).notifications.filter((entry) => entry.app === "chat").map((entry) => entry.category);

  const sent = await ok<{ id: string }>("chat.message.send", { conversation: room.id, text: "@bob @grace look at the plan", mentions: [
    { ref: { kind: "person", id: "bob", resource }, start: 0, length: 4 }, { ref: { kind: "person", id: "grace", resource }, start: 5, length: 6 },
  ] }, ada);
  const held = (await until(() => pending(ada), (answer) => answer.mentions.length === 2)).mentions;
  assert.deepEqual(held.map((entry) => [entry.person.id, entry.app, entry.anchor]).sort(), [["bob", "chat", { kind: "message", id: sent.id }], ["grace", "chat", { kind: "message", id: sent.id }]]);
  // At once: the message is an ordinary unread for both; Grace is told of it as of any message, Bob of nothing; no mention mark anywhere.
  await until(() => bell(grace), (entries) => entries.length === 1);
  assert.deepEqual([await chatTold(grace, sent.id), await chatTold(bob, sent.id)], [["all"], []]);
  assert.deepEqual([await unread(bob), await unread(grace)].map((entry) => [entry.conversations, entry.mentions]), [[1, 0], [1, 0]]);
  assert.deepEqual([await mentioning(bob), await mentioning(grace), await bell(grace), await bell(bob)], [[], [], ["message"], []]);
  // Ada undoes Bob's. When the delay ends Grace's mention is raised everywhere, and Bob's nowhere.
  await ok("notifications.mention.undo", { mention: held.find((entry) => entry.person.id === "bob")!.id }, ada);
  // Chat said Bob's mention in two events, the alert and the mention; either handed on again after the Undo reopens
  // nothing (the second review's B1).
  const said = [
    ...(await stores.work.outbox.list({ workspace: "default", type: "chat.alert.requested", limit: 100 })).filter((event) => (event.data as { person: string }).person === "bob"),
    ...(await stores.work.outbox.list({ workspace: "default", type: "chat.mention.created", limit: 100 })).filter((event) => (event.data as { mention: { id: string } }).mention.id === "bob"),
  ];
  assert.equal(said.length, 2);
  for (const event of said) await handOnAgain(event.id);
  assert.deepEqual((await pending(ada)).mentions.filter((entry) => entry.person.id === "bob"), []);
  await until(() => chatTold(grace, sent.id), (reasons) => reasons.includes("mention"));
  await pastTheDelay();
  assert.deepEqual([(await unread(grace)).mentions, await mentioning(grace), await bell(grace)], [1, [sent.id], ["mention"]]);
  assert.deepEqual([await unread(bob), await mentioning(bob), await chatTold(bob, sent.id), await bell(bob)], [{ ...(await unread(bob)), conversations: 1, mentions: 0 }, [], [], []]);

  // Everyone, taken out again by an edit before the delay ends: every held alert is dropped and nobody's mark is raised.
  const everyone = await ok<{ id: string }>("chat.message.send", { conversation: room.id, text: "@all hello", everyone: true }, ada);
  await until(() => pending(ada), (answer) => answer.mentions.length === 2);
  await ok("chat.message.edit", { conversation: room.id, message: everyone.id, text: "hello", everyone: false }, ada);
  await until(() => pending(ada), (answer) => answer.mentions.length === 0);
  await pastTheDelay();
  assert.deepEqual([(await unread(grace)).mentions, (await unread(bob)).mentions, await chatTold(bob, everyone.id)], [1, 0, []]);
  // Everyone, left in place: each member's mention is raised when the delay ends.
  const kept = await ok<{ id: string }>("chat.message.send", { conversation: room.id, text: "@all the plan is final", everyone: true }, ada);
  await until(() => chatTold(bob, kept.id), (reasons) => reasons.includes("mention"));
  assert.deepEqual([(await unread(bob)).mentions, await bell(bob)], [1, ["mention"]]);
});

test(database + ": in Chat the follow a mention makes in a thread, and the marks of a member told of nothing, wait with the mention, and Undo drops them", async (context) => {
  const { person, ok, ada, pending, list, delay } = await workspace(context, database);
  const grace = await person("grace", "member");
  const carl = await person("carl", "member");
  await delay(DELAY_SECONDS, 0);
  const room = await ok<{ id: string }>("chat.conversation.create", { kind: "space", name: "Launch", people: ["grace", "carl"] }, ada);
  const resource = { workspace: "default", type: "chat.conversation", id: room.id };
  // Grace hears of mentions only, as a space is by default; Carl muted the space.
  await ok("chat.preference.update", { conversation: room.id, muted: true }, carl);
  const root = await ok<{ id: string }>("chat.message.send", { conversation: room.id, text: "the plan" }, ada);
  interface ChatNotice { message: string; reason: string }
  const chatTold = async (who: Headers, message: string) => (await ok<ChatNotice[]>("chat.notification.list", {}, who)).filter((entry) => entry.message === message).map((entry) => entry.reason);
  const following = async (who: Headers) => (await ok<{ id: string }[]>("chat.thread.list", { conversation: room.id, filter: "following" }, who)).map((entry) => entry.id);
  const marks = async (who: Headers) => [(await ok<{ mentions: number }>("chat.unread.get", {}, who)).mentions, (await ok<{ id: string }[]>("chat.mention.list", {}, who)).map((entry) => entry.id)];
  const bell = async (who: Headers) => (await list(who)).notifications.filter((entry) => entry.app === "chat").map((entry) => entry.category);
  const reply = (text: string) => ok<{ id: string }>("chat.message.send", { conversation: room.id, thread: root.id, text, mentions: [
    { ref: { kind: "person", id: "grace", resource }, start: 0, length: 6 }, { ref: { kind: "person", id: "carl", resource }, start: 7, length: 5 },
  ] }, ada);

  // Named in a reply and undone before the delay ends: Grace was told nothing, follows nothing; Carl's marks never show.
  const undone = await reply("@grace @carl first draft");
  const held = (await until(() => pending(ada), (answer) => answer.mentions.length === 2)).mentions;
  assert.deepEqual([await chatTold(grace, undone.id), await following(grace), await marks(grace), await marks(carl)], [[], [], [0, []], [0, []]]);
  for (const entry of held) await ok("notifications.mention.undo", { mention: entry.id }, ada);
  // Left in place: when the delay ends Grace follows the thread and is told of the mention; Carl has the marks and,
  // muted, no notification of Chat's, and the bell's entry for his name as before.
  const kept = await reply("@grace @carl final draft");
  await until(() => chatTold(grace, kept.id), (reasons) => reasons.includes("mention"));
  await until(() => bell(carl), (entries) => entries.includes("mention"));
  await pastTheDelay();
  assert.deepEqual([await chatTold(grace, kept.id), await following(grace), await marks(grace), await bell(grace)], [["mention"], [root.id], [1, [kept.id]], ["mention"]]);
  assert.deepEqual([await chatTold(carl, kept.id), await marks(carl), await bell(carl)], [[], [1, [kept.id]], ["mention"]]);
  assert.deepEqual([await chatTold(grace, undone.id), await chatTold(carl, undone.id)], [[], []]);
});

test(database + ": in Chat a member's own choice of what they are told of reaches nobody else: another member's live channel and program see Carl's held alert as anyone's", async (context) => {
  const { server, person, app, ok, tool, ada, bob, pending, list, delay, events } = await workspace(context, database);
  const grace = await person("grace", "member");
  const carl = await person("carl", "member");
  await delay(DELAY_SECONDS, 0);
  const room = await ok<{ id: string }>("chat.conversation.create", { kind: "space", name: "Launch", people: ["bob", "grace", "carl"] }, ada);
  const resource = { workspace: "default", type: "chat.conversation", id: room.id };
  // Carl muted the space; Bob and Grace hear of mentions, as a space is by default.
  await ok("chat.preference.update", { conversation: room.id, muted: true }, carl);

  // Grace's page listens on the live channel as the page does; her program reads the organization's events over MCP.
  await server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = server.app.server.address() as AddressInfo;
  const socket = new WebSocket(`ws://127.0.0.1:${port}${LIVE_ROUTE}`, { protocols: [LIVE_PROTOCOL], headers: grace } as unknown as string[]);
  const received: EventEnvelope[] = [];
  socket.onmessage = (message) => { const parsed = JSON.parse(String(message.data)) as LiveServerMessage; if (parsed.type === "event") received.push(parsed.event); };
  await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("The live channel did not open.")); });
  context.after(() => socket.close());
  socket.send(JSON.stringify({ type: "subscribe", types: ["chat.*", "notifications.*"] }));
  await new Promise((resolve) => setTimeout(resolve, 150));
  const program = await app("Grace's assistant", grace);
  const read = async () => (await tool<EventPage>("workspace.event.list", { types: ["chat.alert.requested"], limit: 100 }, program.headers)).value.events;

  // Ada names Carl and Bob by picking them, then everyone. Each named member's alert is held, Carl's as anyone's.
  const named = await ok<{ id: string }>("chat.message.send", { conversation: room.id, text: "@carl @bob look", mentions: [
    { ref: { kind: "person", id: "carl", resource }, start: 0, length: 5 }, { ref: { kind: "person", id: "bob", resource }, start: 6, length: 4 },
  ] }, ada);
  const everyone = await ok<{ id: string }>("chat.message.send", { conversation: room.id, text: "@all hello", everyone: true }, ada);
  const held = (await until(() => pending(ada), (answer) => answer.mentions.length === 5)).mentions;
  const alerts = (found: { subject?: string; data: unknown }[]) => found.map((event) => event.data as Record<string, unknown>)
    .map((data) => [data.message === named.id ? "named" : "everyone", data.person, Object.keys(data).sort().join(",")]).sort();
  const shape = "conversation,message,person,thread";
  const expected = [["everyone", "bob", shape], ["everyone", "carl", shape], ["everyone", "grace", shape], ["named", "bob", shape], ["named", "carl", shape]];
  // What every channel carries: the outbox itself, Grace's live channel and her program. An alert names the member
  // and the message, which every member reads in the message itself, and nothing of what the member chose.
  assert.deepEqual(alerts(await events("chat.alert.requested")), expected);
  await until(() => received.filter((event) => event.type === "chat.alert.requested").length, (count) => count === 5);
  assert.deepEqual(alerts(received.filter((event) => event.type === "chat.alert.requested")), expected);
  assert.deepEqual(alerts(await read()), expected);

  // Carl's own alerts behave as before: the one for his name, undone, is never raised; the one for everyone, left in
  // place, raises his marks when the delay ends and tells him nothing, muted as he is. Bob's are told.
  await ok("notifications.mention.undo", { mention: held.find((entry) => entry.person.id === "carl" && entry.anchor?.id === named.id)!.id }, ada);
  interface ChatNotice { message: string; reason: string }
  const chatTold = async (who: Headers) => (await ok<ChatNotice[]>("chat.notification.list", {}, who)).map((entry) => [entry.message === named.id ? "named" : "everyone", entry.reason]).sort();
  const marks = async (who: Headers) => [(await ok<{ mentions: number }>("chat.unread.get", {}, who)).mentions, (await ok<{ id: string }[]>("chat.mention.list", {}, who)).map((entry) => entry.id)];
  const bell = async (who: Headers) => (await list(who)).notifications.filter((entry) => entry.app === "chat").map((entry) => entry.category);
  await until(() => chatTold(bob), (reasons) => reasons.length === 2);
  await until(() => marks(carl), ([count]) => count === 1);
  await pastTheDelay();
  assert.deepEqual([await chatTold(bob), await bell(bob)], [[["everyone", "mention"], ["named", "mention"]], ["mention", "mention"]]);
  assert.deepEqual([await chatTold(carl), await marks(carl), await bell(carl)], [[], [1, [everyone.id]], []]);
  // Nothing Grace's page or program received is about Carl's inbox, his settings or what Ada did with his mention.
  assert.deepEqual(received.filter((event) => event.subject === "carl" || event.subject === "ada" || event.type.startsWith("notifications.mention.")), []);
  assert.ok(!received.some((event) => JSON.stringify(event.data).includes("quiet") || JSON.stringify(event.data).includes("muted")));
  assert.deepEqual(alerts(await read()), expected);
});
}
