import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventEnvelope } from "@open-workspace/core/event";
import { MENTION_DELAY_SETTING, mentionHoldEvents } from "@open-workspace/core/mention";
import { notificationEvents } from "@open-workspace/core/notification";
import type { Authorization } from "@open-workspace/server-core/authorization";
import { memoryConfiguration } from "@open-workspace/server-core/config/memory";
import { createEvents } from "@open-workspace/server-core/events";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { MentionAlerts } from "@open-workspace/server-core/notifications";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { memoryNotifications } from "./memory.ts";
import { createMentionHolds } from "./mentions.ts";
import english from "./messages.ts";
import { createRenderer, loadRenderer } from "./render.ts";
import type { NotificationsRepository } from "./repository.ts";
import { createNotifications } from "./service.ts";
import { notificationSettings } from "./settings.ts";
import { handleEvent, listenedTypes, requestOf } from "./sources.ts";

/*
 * A mention held before its person is told (MN1, decision 0094, points 2 and 3), on the stores in memory with a clock
 * the test moves. The scenarios of the package, by name: told only after the organization's delay; never told when
 * undone or removed first; held on the server, so that neither a restart nor a second delivery loses, hastens or
 * repeats it; dropped when the person can no longer read the place; one mechanism for every app's event.
 */

before(() => loadRenderer());

const as = (id: string, more: Partial<ExecutionContext> = {}): ExecutionContext =>
  ({ workspace: "default", role: "member", actor: { id, name: id[0].toUpperCase() + id.slice(1), kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: randomUUID(), ...more });

/** Each event is a millisecond after the one before, as each has its own place in the outbox. */
let tick = Date.UTC(2026, 11, 10, 9, 0, 0);
const envelope = (module: string, type: string, data: object, more: Partial<EventEnvelope> = {}): EventEnvelope => ({
  specversion: "1.0", id: randomUUID(), source: `/workspaces/default/modules/${module}`, type, subject: "f1", time: new Date(tick += 1).toISOString(), datacontenttype: "application/json",
  typeversion: 1, workspace: "default", module, actorid: "ada", actorkind: "person", requestid: "r1", correlationid: "r1", data, ...more,
});
const place = (user: string, comment: string) => ({ kind: "person", id: user, resource: { workspace: "default", type: "drive.file", id: "f1" }, anchor: { kind: "comment", id: comment } });
/** A module's mention of someone in a comment of a file, and its removal. */
const mention = (user: string, more: { module?: string; comment?: string; readable?: boolean; author?: string; request?: string } = {}) =>
  envelope(more.module ?? "exchange", `${more.module ?? "exchange"}.mention.created`,
    { mention: place(user, more.comment ?? "c1"), author: { id: more.author ?? "ada", kind: "person" }, readable: more.readable ?? true },
    { actorid: more.author ?? "ada", ...(more.request ? { requestid: more.request } : {}) });
const removal = (user: string, comment = "c1") => envelope("exchange", "exchange.mention.removed", { mention: place(user, comment) });
/** Chat asks for a mention's own alert apart from the message, which it delivered at once. */
const chatAlert = (user: string, message = "m1", more: Partial<EventEnvelope> = {}) =>
  envelope("chat", "chat.alert.requested", { conversation: "room", thread: null, message, person: user }, { subject: "room", ...more });
test("only a comment anchor in the same Office file links to its comment", () => {
  const link = (comment: string, module = "office") => requestOf(mention("bob", { module, comment }))?.link;
  assert.equal(link("f1/a%26b%2Fc"), "/#/file/f1?commentId=a%26b%2Fc");
  assert.equal(link("f2/c1"), "/d/f1");
  assert.equal(link("f1/%zz"), "/d/f1");
  assert.equal(link("f1/c1", "exchange"), "/d/f1");
});

/** Chat's mention event of the same message, which the request that sent it publishes beside the alert. */
const chatMention = (user: string, message = "m1", more: Partial<EventEnvelope> = {}) => envelope("chat", "chat.mention.created", {
  mention: { kind: "person", id: user, resource: { workspace: "default", type: "chat.conversation", id: "room" }, anchor: { kind: "message", id: message } }, author: { id: "ada", kind: "person" }, readable: true,
}, { subject: "room", ...more });
const chatNotice = (user: string, reason: string, message = "m1") =>
  envelope("chat", "chat.notification.created", { notification: randomUUID(), conversation: "room", thread: null, message, reason }, { subject: user });

interface Stores { repository: NotificationsRepository; taskStore: ReturnType<typeof memoryTasks>; outbox: ReturnType<typeof memoryOutbox>; clock: { now: number } }

async function setUp(options: { stores?: Stores; delay?: number; repository?(store: NotificationsRepository): NotificationsRepository } = {}) {
  const stores = options.stores ?? { repository: memoryNotifications(), taskStore: memoryTasks(), outbox: memoryOutbox(), clock: { now: Date.UTC(2026, 11, 10, 12, 0, 0) } };
  const { clock, outbox } = stores;
  const now = () => clock.now;
  const repository = options.repository?.(stores.repository) ?? stores.repository;
  const tasks = createTasks({ repository: stores.taskStore, now });
  const events = createEvents({ outbox, tasks, now });
  events.declare("notifications", [...notificationEvents, ...mentionHoldEvents]);
  const configuration = await memoryConfiguration(notificationSettings);
  if (options.delay !== undefined) await configuration.change(MENTION_DELAY_SETTING, "organization", { organization: "default" }, { value: options.delay, expectedVersion: 0, actor: "test" });
  const people = new Map([["ada", "Ada Lovelace"], ["bob", "Bob Kahn"], ["carol", "Carol Shaw"]]);
  const members = new Set(people.keys());
  const memberships = {
    people: async (_workspace: string, ids: string[]) => ids.filter((id) => people.has(id)).map((id) => ({ id, name: people.get(id)! })),
    roles: async (_workspace: string, ids: string[]) => new Map(ids.filter((id) => members.has(id)).map((id) => [id, "member" as const])),
  } as unknown as Memberships;
  /** Who may read the file the mentions are in; a type nothing decides about is refused as such. */
  const readers = new Set(["ada", "bob", "carol"]);
  const asked: string[] = [];
  /** A service that cannot be asked now; `chat`: the module that answers alerts is not there at all. */
  const down = { authorization: false, alerts: false, chat: false };
  /** Chat's answer when an alert is due: `<person>:<message>` of members whose own choices give no alert then. */
  const silent = new Set<string>();
  const alertsAsked: string[] = [];
  const alerts: MentionAlerts = {
    async tells(_workspace, person, where) {
      alertsAsked.push(`${person}:${where.anchor?.id}`);
      if (down.alerts) throw new Error("Chat is away.");
      return !silent.has(`${person}:${where.anchor?.id}`);
    },
  };
  const authorization = {
    async check(context: ExecutionContext, resource: { type: string; id: string }) {
      asked.push(`${context.actor.id}:${resource.type}:${resource.id}`);
      if (resource.type !== "drive.file") throw new WorkspaceError("unsupported", `Nothing here decides access to ${resource.type}.`);
      if (down.authorization) throw new Error("The authorization service is away.");
      if (!readers.has(context.actor.id)) throw new WorkspaceError("not_found", "No such file.");
      return {};
    },
  } as unknown as Authorization;
  const service = createNotifications({ repository, tasks, renderer: createRenderer(), configuration, providers: [], events, memberships, now });
  service.catalog("notifications", { "en-US": english });
  const holds = createMentionHolds({ repository, tasks, configuration, events, memberships, notify: (context, request, delivery) => service.notify(context, request, delivery), authorization: () => authorization,
    alerts: () => down.chat ? undefined : alerts, now });
  /** Runs what is due in the queues until nothing is left to start now. */
  const work = async () => { for (let pass = 0; pass < 4; pass += 1) { await tasks.tick(); await tasks.idle(); } };
  const published = async (type: string) => (await outbox.list({ workspace: "default", type, limit: 100 })).reverse();
  const titles = async (user: string) => (await service.list(as(user), {})).notifications.map((entry) => entry.title);
  const handle = (event: EventEnvelope) => handleEvent(event, service, holds);
  return { stores, service, holds, tasks, configuration, clock, work, published, titles, handle, members, readers, asked, down, silent, alertsAsked };
}

test("mention removals are listened to beside mentions, for whatever module declares them", () => {
  const declared = ["exchange.mention.created", "exchange.mention.removed", "todos.mention.removed", "notifications.mention.held", "chat.message.created"]
    .map((type) => ({ type, version: 1, description: "", data: { type: "object" as const } }));
  assert.deepEqual(listenedTypes(declared), ["exchange.mention.created", "exchange.mention.removed", "todos.mention.removed"]);
});

test("a mention is told only after the organization's delay, once, and its author is told of each step", async () => {
  const { holds, handle, clock, work, published, titles, service } = await setUp();
  const started = clock.now;
  await handle(mention("bob"));
  await work();
  // Recorded at once, with when it is due by the default of five seconds; Bob knows nothing yet.
  const { mentions: [held], delaySeconds } = await holds.pending(as("ada"));
  assert.equal(delaySeconds, 5);
  assert.deepEqual({ ...held, id: "" }, { id: "", person: { id: "bob", name: "Bob Kahn" }, app: "office", resource: { type: "drive.file", id: "f1" }, anchor: { kind: "comment", id: "c1" }, createdAt: started, dueAt: started + 5000 });
  assert.deepEqual(await titles("bob"), []);
  assert.deepEqual(await service.count(as("bob")), { unread: 0 });
  assert.deepEqual((await published("notifications.mention.held")).map((event) => [event.subject, event.data]),
    [["ada", { mention: held.id, person: "bob", app: "office", resource: { type: "drive.file", id: "f1" }, anchor: { kind: "comment", id: "c1" }, dueAt: started + 5000 }]]);
  // Nobody else reads it: neither the person named nor a bystander.
  assert.deepEqual((await holds.pending(as("bob"))).mentions, []);
  assert.deepEqual((await holds.pending(as("carol"))).mentions, []);

  // A moment before the delay ends nothing has happened, however often the worker looks.
  clock.now = started + 4999;
  await work();
  assert.deepEqual(await titles("bob"), []);
  // The event delivered a second time holds nothing more.
  await handle(mention("bob"));
  assert.equal((await holds.pending(as("ada"))).mentions.length, 1);

  clock.now = started + 5000;
  await work();
  assert.deepEqual(await titles("bob"), ["Ada Lovelace mentioned you in a comment"]);
  assert.deepEqual(await service.count(as("bob")), { unread: 1 });
  assert.deepEqual((await holds.pending(as("ada"))).mentions, []);
  assert.deepEqual((await published("notifications.mention.told")).map((event) => [event.subject, event.data]),
    [["ada", { mention: held.id, person: "bob", app: "office", resource: { type: "drive.file", id: "f1" }, anchor: { kind: "comment", id: "c1" } }]]);
  assert.deepEqual((await published("notifications.notification.created")).map((event) => event.subject), ["bob"]);
  // Told, it cannot be undone, and the same mention published again tells nobody twice and holds nothing (PEO-006).
  await assert.rejects(holds.undo(as("ada"), held.id), (error: WorkspaceError) => error.code === "not_found");
  await handle(mention("bob"));
  await work();
  clock.now += 10_000;
  await work();
  assert.equal((await titles("bob")).length, 1);
  assert.deepEqual((await holds.pending(as("ada"))).mentions, []);
});

test("a mention undone before the delay ends is never told, and only its author can undo it", async () => {
  const { holds, handle, clock, work, published, titles } = await setUp({ delay: 10 });
  await handle(mention("bob"));
  await handle(mention("carol", { comment: "c2" }));
  const { mentions } = await holds.pending(as("ada"));
  const [toBob, toCarol] = mentions.sort((left, right) => left.person.name.localeCompare(right.person.name));
  assert.deepEqual([toBob, toCarol].map((entry) => [entry.person.name, entry.dueAt - entry.createdAt]), [["Bob Kahn", 10_000], ["Carol Shaw", 10_000]]);
  // Neither the person named nor anyone else takes it back, and the workspace itself has none.
  await assert.rejects(holds.undo(as("bob"), toBob.id), (error: WorkspaceError) => error.code === "not_found");
  await assert.rejects(holds.undo(as("carol"), toBob.id), (error: WorkspaceError) => error.code === "not_found");
  await assert.rejects(holds.pending({ ...as("ada"), actor: { id: "system", name: "system", kind: "system" } }), (error: WorkspaceError) => error.code === "forbidden");
  assert.deepEqual((await holds.undo(as("ada"), toBob.id)).mention, toBob);
  await assert.rejects(holds.undo(as("ada"), toBob.id), (error: WorkspaceError) => error.code === "not_found");
  assert.deepEqual((await published("notifications.mention.dropped")).map((event) => [event.subject, event.data]),
    [["ada", { mention: toBob.id, person: "bob", reason: "undone", app: "office", resource: { type: "drive.file", id: "f1" }, anchor: { kind: "comment", id: "c1" } }]]);

  clock.now += 60_000;
  await work();
  assert.deepEqual(await titles("bob"), []);
  assert.deepEqual(await titles("carol"), ["Ada Lovelace mentioned you in a comment"]);
  assert.deepEqual((await published("notifications.mention.told")).map((event) => [(event.data as { mention: string }).mention, (event.data as { person: string }).person]), [[toCarol.id, "carol"]]);
  // A person's agent, acting for them, lists and undoes what its person made.
  await handle(mention("bob", { comment: "c3" }));
  const agent = as("ada", { actor: { id: "ada", name: "Ada", kind: "person", agent: { id: "ada-agent", name: "Mochi" } } as ExecutionContext["actor"] });
  const [again] = (await holds.pending(agent)).mentions;
  assert.equal((await holds.undo(agent, again.id)).mention.id, again.id);
});

test("a mention removed from its text, or whose message is deleted, before the delay ends tells nobody", async () => {
  const { holds, handle, clock, work, published, titles } = await setUp();
  await handle(mention("bob"));
  await handle(mention("carol"));
  await handle(chatAlert("bob"));
  await handle(chatAlert("carol"));
  assert.equal((await holds.pending(as("ada"))).mentions.length, 4);
  // Edited out for Bob alone: Carol, named at the same place, is still to be told.
  await handle(removal("bob"));
  // The chat message deleted: everyone named in it is dropped.
  await handle(envelope("chat", "chat.message.removed", { conversation: "room", message: "m1" }));
  assert.deepEqual((await published("notifications.mention.dropped")).map((event) => [(event.data as { person: string }).person, (event.data as { reason: string }).reason]).sort(),
    [["bob", "deleted"], ["bob", "removed"], ["carol", "deleted"]]);
  clock.now += 5000;
  await work();
  assert.deepEqual(await titles("bob"), []);
  assert.deepEqual(await titles("carol"), ["Ada Lovelace mentioned you in a comment"]);
  // A removal of what is not held, or was told already, changes nothing.
  await handle(removal("carol"));
  await handle(removal("bob", "nowhere"));
  assert.equal((await titles("carol")).length, 1);
});

test("a delay of 0 tells at once and holds nothing", async () => {
  const { holds, handle, work, published, titles, clock } = await setUp({ delay: 0 });
  await handle(mention("bob"));
  await work();
  assert.deepEqual(await titles("bob"), ["Ada Lovelace mentioned you in a comment"]);
  assert.deepEqual(await holds.pending(as("ada")), { mentions: [], delaySeconds: 0, at: clock.now });
  assert.deepEqual(await published("notifications.mention.held"), []);
});

test("whoever can no longer read the place, or left the organization, when the delay ends is told nothing", async () => {
  const { holds, handle, clock, work, published, titles, readers, members, asked } = await setUp();
  await handle(mention("bob"));
  // Carol could not read it when she was mentioned: she is told only that she was, as before (PEO-005).
  await handle(mention("carol", { comment: "c2", readable: false }));
  // A place of a type nothing decides about keeps nobody from being told.
  await handle(envelope("exchange", "exchange.mention.created", { mention: { kind: "person", id: "bob", resource: { workspace: "default", type: "exchange.thing", id: "x1" } }, author: { id: "ada", kind: "person" }, readable: true }));
  const pending = (await holds.pending(as("ada"))).mentions;
  readers.delete("bob");
  clock.now += 5000;
  await work();
  assert.deepEqual(await titles("bob"), ["Ada Lovelace mentioned you"]);
  assert.deepEqual((await published("notifications.mention.dropped")).map((event) => { const { mention: id, person, reason } = event.data as Record<string, string>; return { mention: id, person, reason }; }),
    [{ mention: pending.find((entry) => entry.anchor?.id === "c1")!.id, person: "bob", reason: "access" }]);
  assert.deepEqual(await titles("carol"), ["Ada Lovelace mentioned you in a comment"]);
  // Asked as the person named, and only where they could read it before.
  assert.deepEqual(asked.sort(), ["bob:drive.file:f1", "bob:exchange.thing:x1"]);
  // Carol leaves before the next one is due.
  await handle(mention("carol", { comment: "c9" }));
  members.delete("carol");
  clock.now += 5000;
  await work();
  assert.equal((await published("notifications.mention.dropped")).length, 2);
  assert.deepEqual((await holds.pending(as("ada"))).mentions, []);
});

test("Chat: the message is told of at once, the mention's alert is held under the same key and takes that telling's place", async () => {
  const { holds, handle, clock, work, titles, service } = await setUp();
  // Chat told Bob of the message as of any message, and asks for the mention's alert apart; its mention event is the same mention.
  await handle(chatNotice("bob", "all"));
  await handle(chatAlert("bob"));
  await handle(envelope("chat", "chat.mention.created", {
    mention: { kind: "person", id: "bob", resource: { workspace: "default", type: "chat.conversation", id: "room" }, anchor: { kind: "message", id: "m1" } }, author: { id: "ada", kind: "person" }, readable: true,
  }));
  await handle(chatNotice("carol", "all", "m2"));
  await work();
  const { mentions } = await holds.pending(as("ada"));
  assert.deepEqual(mentions.map((entry) => [entry.person.id, entry.app, entry.resource, entry.anchor]), [["bob", "chat", { type: "chat.conversation", id: "room" }, { kind: "message", id: "m1" }]]);
  const before = (await service.list(as("bob"), {})).notifications;
  assert.deepEqual(before.map((entry) => entry.category), ["message"]);
  assert.equal((await titles("carol")).length, 1);
  clock.now += 5000;
  await work();
  // One entry names the message, and now it is the mention.
  assert.deepEqual((await service.list(as("bob"), {})).notifications.map((entry) => entry.category), ["mention"]);
  // Chat raises its own alert then, with the reason mention: told once already, it adds nothing.
  await handle(chatNotice("bob", "mention"));
  assert.equal((await titles("bob")).length, 1);
  // Whoever mentions themselves is told nothing and holds nothing.
  await handle(mention("ada", { comment: "c7" }));
  assert.deepEqual((await holds.pending(as("ada"))).mentions, []);
});

test("a held mention survives a restart, and one whose telling was interrupted is told once and can no longer be undone", async () => {
  const first = await setUp();
  const started = first.clock.now;
  await first.handle(mention("carol", { comment: "c2" }));
  first.clock.now = started + 1000;
  await first.handle(mention("bob"));
  const [toCarol, toBob] = (await first.holds.pending(as("ada"))).mentions;
  assert.deepEqual([toCarol.person.id, toBob.person.id], ["carol", "bob"]);
  // The server stops before either is due, and another starts on the same stores.
  let fail = 1;
  const second = await setUp({
    stores: first.stores,
    // The first attempt tells Bob and then fails before it forgets the mention.
    repository: (store) => {
      const failing = (inner: NotificationsRepository): NotificationsRepository => ({
        ...inner,
        settleMention: async (workspace, id, end) => { if (id === toBob.id && fail-- > 0) throw new Error("The database went away."); return inner.settleMention(workspace, id, end); },
        atomically: (change) => inner.atomically((within) => change(failing(within))),
      });
      return failing(store);
    },
  });
  await second.work();
  assert.deepEqual([await second.titles("carol"), await second.titles("bob")], [[], []]);
  second.clock.now = started + 5500;
  await second.work();
  assert.deepEqual(await second.titles("carol"), ["Ada Lovelace mentioned you in a comment"]);
  assert.deepEqual(await second.titles("bob"), []);
  second.clock.now = started + 6000;
  await second.work();
  assert.deepEqual(await second.titles("bob"), ["Ada Lovelace mentioned you in a comment"]);
  // Being told: no longer listed, and no longer undone.
  assert.deepEqual((await second.holds.pending(as("ada"))).mentions, []);
  await assert.rejects(second.holds.undo(as("ada"), toBob.id), (error: WorkspaceError) => error.code === "conflict");
  await assert.rejects(second.holds.undo(as("ada"), toCarol.id), (error: WorkspaceError) => error.code === "not_found");
  // The attempt after the failure tells nobody a second time and finishes.
  second.clock.now += 120_000;
  await second.work();
  assert.equal((await second.titles("bob")).length, 1);
  assert.equal((await second.stores.repository.pendingMention("default", toBob.id))?.state, "told");
  assert.deepEqual((await second.published("notifications.mention.told")).map((event) => (event.data as { person: string }).person).sort(), ["bob", "carol"]);
});

test("Chat: a telling tried again after it told tells nobody twice, and leaves the mention as its person left it", async () => {
  const first = await setUp();
  // Bob was told of the message as of any message, and its mention's alert is held.
  await first.handle(chatNotice("bob", "all"));
  await first.handle(chatAlert("bob"));
  const [held] = (await first.holds.pending(as("ada"))).mentions;
  // The telling stores the mention and fails before the row is settled, as a worker stopped there would.
  let fail = 1;
  const second = await setUp({
    stores: first.stores,
    repository: (store) => {
      const failing = (inner: NotificationsRepository): NotificationsRepository => ({
        ...inner,
        settleMention: async (workspace, id, end) => { if (id === held.id && end.state === "told" && fail-- > 0) throw new Error("The worker stopped."); return inner.settleMention(workspace, id, end); },
        atomically: (change) => inner.atomically((within) => change(failing(within))),
      });
      return failing(store);
    },
  });
  second.clock.now += 5000;
  await second.work();
  const [told] = (await second.service.list(as("bob"), {})).notifications;
  assert.equal(told.category, "mention");
  // Bob reads it; then the telling is tried again.
  await second.service.read(as("bob"), { ids: [told.id] });
  second.clock.now += 120_000;
  await second.work();
  assert.equal((await second.stores.repository.pendingMention("default", held.id))?.state, "told");
  const after = (await second.service.list(as("bob"), {})).notifications;
  assert.deepEqual(after.map((entry) => [entry.id, entry.category, entry.readAt !== undefined]), [[told.id, "mention", true]]);
  // Told of the message once and of its mention once; only the message's entry was taken back.
  const created = (await second.published("notifications.notification.created")).filter((event) => event.subject === "bob");
  assert.equal(created.length, 2);
  assert.deepEqual((await second.published("notifications.notification.read")).filter((event) => event.subject === "bob" && (event.data as { state: string }).state === "removed").length, 1);
  assert.deepEqual((await second.published("notifications.mention.told")).map((event) => (event.data as { person: string }).person), ["bob"]);
  // The mention's own event of the same request, handed on now, holds nothing: it is the mention told already.
  await second.handle(chatMention("bob", "m1"));
  assert.deepEqual((await second.holds.pending(as("ada"))).mentions, []);
});

test("Chat: what a held mention tells does not depend on which of its two events is handed on first", async () => {
  const { handle, clock, work, titles, silent } = await setUp();
  // Carol muted the conversation; Bob did not. Each is picked by name in two messages, whose alert and mention event
  // are handed on in either order.
  silent.add("carol:m3");
  silent.add("carol:m4");
  await handle(chatAlert("bob", "m1", { requestid: "send-m1" }));
  await handle(chatMention("bob", "m1", { requestid: "send-m1" }));
  await handle(chatMention("bob", "m2", { requestid: "send-m2" }));
  await handle(chatAlert("bob", "m2", { requestid: "send-m2" }));
  await handle(chatAlert("carol", "m3", { requestid: "send-m3" }));
  await handle(envelope("chat", "chat.mention.created", { mention: { kind: "person", id: "carol", resource: { workspace: "default", type: "chat.conversation", id: "room" }, anchor: { kind: "message", id: "m3" } }, author: { id: "ada", kind: "person" }, readable: true }, { subject: "room", requestid: "send-m3" }));
  await handle(envelope("chat", "chat.mention.created", { mention: { kind: "person", id: "carol", resource: { workspace: "default", type: "chat.conversation", id: "room" }, anchor: { kind: "message", id: "m4" } }, author: { id: "ada", kind: "person" }, readable: true }, { subject: "room", requestid: "send-m4" }));
  await handle(chatAlert("carol", "m4", { requestid: "send-m4" }));
  clock.now += 5000;
  await work();
  assert.deepEqual(await titles("bob"), ["Ada Lovelace mentioned you in Chat", "Ada Lovelace mentioned you in Chat"]);
  assert.deepEqual(await titles("carol"), ["Ada Lovelace mentioned you in a message", "Ada Lovelace mentioned you in a message"]);
});

test("named again by a later request once the earlier mention ended, a person is a new mention, whatever they did with the earlier notification", async () => {
  const { holds, handle, clock, work, published, service } = await setUp();
  // Two places named as a whole, as a to-do's related members are: Bob keeps what he is told of the first and removes
  // what he is told of the second. Ada can see nothing of that: both are held and told alike, every time.
  const where = (file: string) => ({ kind: "person", id: "bob", resource: { workspace: "default", type: "drive.file", id: file } });
  const named = (file: string, request: string) => envelope("exchange", "exchange.mention.created", { mention: where(file), author: { id: "ada", kind: "person" }, readable: true }, { requestid: request });
  const takenOut = (file: string, request: string) => envelope("exchange", "exchange.mention.removed", { mention: where(file) }, { requestid: request });
  const files = ["kept", "removed"];
  const held = async () => (await holds.pending(as("ada"))).mentions.map((entry) => entry.resource?.id).sort();
  const heldEvents = async (file: string) => (await published("notifications.mention.held")).filter((event) => (event.data as { resource: { id: string } }).resource.id === file).length;
  const bobs = async () => (await service.list(as("bob"), {})).notifications.map((entry) => ({ id: entry.id, file: entry.link?.slice(3), unread: entry.readAt === undefined }))
    .sort((left, right) => left.file!.localeCompare(right.file!));
  const created = async () => (await published("notifications.notification.created")).filter((event) => event.subject === "bob").length;
  /** What Bob does with what he was told: keeps the first, read, and removes the second from his list. */
  const handled = async () => {
    const entries = await bobs();
    await service.read(as("bob"), { ids: [entries.find((entry) => entry.file === "kept")!.id] });
    await service.remove(as("bob"), [entries.find((entry) => entry.file === "removed")!.id]);
  };
  /** Ada takes Bob out of both places and names him again: what she sees, and what Bob is told when the delay ends. */
  const again = async (round: string) => {
    const before = await bobs();
    for (const file of files) await handle(takenOut(file, `${round}-out-${file}`));
    const made = files.map((file) => named(file, `${round}-in-${file}`));
    for (const event of made) await handle(event);
    assert.deepEqual(await held(), ["kept", "removed"]);
    assert.equal(await heldEvents("kept"), await heldEvents("removed"));
    const told = await created();
    clock.now += 5000;
    await work();
    const after = await bobs();
    assert.deepEqual(after.map(({ file, unread }) => [file, unread]), [["kept", true], ["removed", true]]);
    assert.ok(after.every((entry) => !before.some((earlier) => earlier.id === entry.id)), "each is a new notification");
    assert.equal(await created(), told + 2);
    return made;
  };

  for (const file of files) await handle(named(file, `first-${file}`));
  clock.now += 5000;
  await work();
  assert.equal((await bobs()).length, 2);
  await handled();
  // The same day, while what became of the first mention is still kept.
  await again("second");
  await handled();
  // A day later, when it is forgotten.
  clock.now += 2 * 86_400_000;
  const made = await again("third");
  assert.deepEqual([await heldEvents("kept"), await heldEvents("removed")], [3, 3]);
  // The same event handed on again, and another event of the same request, tell nobody twice and hold nothing.
  const told = await created();
  await handle(made[0]);
  await handle(named("kept", "third-in-kept"));
  clock.now += 5000;
  await work();
  assert.deepEqual([await held(), await created(), await heldEvents("kept")], [[], told, 3]);
});

test("Chat: an alert carries nothing of its person's choices; asked when due, one that tells nothing raises the marks alone, is undone like any other, and gives way to the mention's own event", async () => {
  const { holds, handle, clock, work, published, titles, silent, alertsAsked, down } = await setUp();
  const alert = (user: string, message: string) => chatAlert(user, message, { requestid: `send-${message}` });
  // Carol muted the conversation and everyone was named; Bob muted it too and was picked by name, so the mention's own
  // event of the same request tells him on the bell, as before MN1; a third is undone. Only Chat knows who muted it, and
  // says so when the delay ends: the events say nothing of it, and nobody is asked while the alerts are held.
  for (const muted of ["carol:m1", "bob:m2", "carol:m3"]) silent.add(muted);
  await handle(alert("carol", "m1"));
  await handle(alert("bob", "m2"));
  await handle(chatMention("bob", "m2", { requestid: "send-m2" }));
  await handle(alert("carol", "m3"));
  // Bob, not muted where Ada named him in m4, is told of the alert as Chat asked it, his name picked or not.
  await handle(alert("bob", "m4"));
  await handle(chatMention("bob", "m4", { requestid: "send-m4" }));
  const held = (await holds.pending(as("ada"))).mentions;
  assert.deepEqual(held.map((entry) => [entry.person.id, entry.anchor?.id]).sort(), [["bob", "m2"], ["bob", "m4"], ["carol", "m1"], ["carol", "m3"]]);
  await holds.undo(as("ada"), held.find((entry) => entry.anchor?.id === "m3")!.id);
  assert.deepEqual(alertsAsked, []);
  clock.now += 5000;
  await work();
  assert.deepEqual(alertsAsked.sort(), ["bob:m2", "bob:m4", "carol:m1"]);
  assert.deepEqual([await titles("carol"), (await titles("bob")).sort()], [[], ["Ada Lovelace mentioned you in Chat", "Ada Lovelace mentioned you in a message"]]);
  // Chat hears that the delay ended for the three left, and raises its marks for them.
  assert.deepEqual((await published("notifications.mention.told")).map((event) => [(event.data as { person: string }).person, (event.data as { anchor: { id: string } }).anchor.id]).sort(),
    [["bob", "m2"], ["bob", "m4"], ["carol", "m1"]]);
  assert.deepEqual((await published("notifications.mention.dropped")).map((event) => [(event.data as { anchor: { id: string } }).anchor.id, (event.data as { reason: string }).reason]), [["m3", "undone"]]);

  // Asked as they are when the delay ends: Carol muted the conversation when she was named and unmuted it meanwhile.
  silent.add("carol:m5");
  await handle(alert("carol", "m5"));
  silent.delete("carol:m5");
  // Chat cannot be asked when one is due: nobody is told on a guess, and it is told once Chat answers again.
  await handle(alert("carol", "m6"));
  down.alerts = true;
  clock.now += 5000;
  await work();
  assert.deepEqual(await titles("carol"), []);
  down.alerts = false;
  clock.now += 120_000;
  await work();
  assert.deepEqual(await titles("carol"), ["Ada Lovelace mentioned you in Chat", "Ada Lovelace mentioned you in Chat"]);
});

test("Chat: an alert no module answers for when it is due tells nothing, and the mention's own event of the same request still tells", async () => {
  const { handle, clock, work, titles, published, down } = await setUp();
  await handle(chatAlert("bob", "m1", { requestid: "send-m1" }));
  await handle(chatAlert("carol", "m2", { requestid: "send-m2" }));
  await handle(chatMention("carol", "m2", { requestid: "send-m2" }));
  // Chat is left out of the copy while both are held: nobody is told on a guess.
  down.chat = true;
  clock.now += 5000;
  await work();
  assert.deepEqual([await titles("bob"), await titles("carol")], [[], ["Ada Lovelace mentioned you in a message"]]);
  assert.equal((await published("notifications.mention.told")).length, 2);
});

test("a module's own order of a mention's events wins over the order they reach the outbox in (MN2)", async () => {
  const { holds, handle, clock, work, titles } = await setUp();
  // Office delivers two commits at once: the revision that took the mention out reaches the outbox first.
  const made = envelope("exchange", "exchange.mention.created", { mention: place("bob", "r1"), author: { id: "ada", kind: "person" }, readable: true, order: 7 });
  const taken = envelope("exchange", "exchange.mention.removed", { mention: place("bob", "r1"), order: 8 });
  await handle(taken);
  await handle(made);
  assert.deepEqual((await holds.pending(as("ada"))).mentions, []);
  clock.now += 60_000;
  await work();
  assert.deepEqual(await titles("bob"), []);
  // Written again in a later revision, it is a newer mention and is held.
  await handle(envelope("exchange", "exchange.mention.created", { mention: place("bob", "r1"), author: { id: "ada", kind: "person" }, readable: true, order: 9 }));
  assert.equal((await holds.pending(as("ada"))).mentions.length, 1);
});

test("a mention taken out and put back within its delay is told once, in whatever order its three events are handed on (MN2)", async () => {
  // Ada picks Bob (revision 7), Carol cuts him out (8) and pastes him back (9) two seconds after the pick.
  const events = () => ({
    made: envelope("exchange", "exchange.mention.created", { mention: place("bob", "r1"), author: { id: "ada", kind: "person" }, readable: true, order: 7 }, { requestid: "ada-session" }),
    taken: envelope("exchange", "exchange.mention.removed", { mention: place("bob", "r1"), order: 8 }, { actorid: "carol", requestid: "carol-session" }),
    back: envelope("exchange", "exchange.mention.created", { mention: place("bob", "r1"), author: { id: "ada", kind: "person" }, readable: true, order: 9, putBackAfter: 2000 },
      { actorid: "carol", requestid: "carol-session" }),
  });
  for (const order of [["made", "taken", "back"], ["made", "back", "taken"], ["taken", "made", "back"], ["taken", "back", "made"], ["back", "made", "taken"], ["back", "taken", "made"]] as const) {
    const { holds, handle, clock, work, titles } = await setUp();
    const each = events();
    for (const name of order) await handle(each[name]);
    assert.equal((await holds.pending(as("ada"))).mentions.length, 1, `${order.join(", ")}: held, and shown to Ada, who picked him`);
    assert.deepEqual((await holds.pending(as("carol"))).mentions, [], `${order.join(", ")}: not Carol's to undo`);
    clock.now += 5000;
    await work();
    assert.deepEqual(await titles("bob"), ["Ada Lovelace mentioned you in a comment"], order.join(", "));
    // Any of them handed on again says nothing new.
    for (const name of order) await handle(each[name]);
    clock.now += 60_000;
    await work();
    assert.equal((await titles("bob")).length, 1, `${order.join(", ")}: once`);
  }
});

test("a mention its author undid stays undone when its text is moved or put back, by anyone; picked anew, it is a new one (MN2)", async () => {
  const made = (order: number, more: object = {}, request = "ada-session") =>
    envelope("exchange", "exchange.mention.created", { mention: place("bob", "r1"), author: { id: "ada", kind: "person" }, readable: true, order, ...more }, { requestid: request });
  const taken = (order: number) => envelope("exchange", "exchange.mention.removed", { mention: place("bob", "r1"), order }, { requestid: "carol-session", actorid: "carol" });
  for (const order of [["taken", "back"], ["back", "taken", "again"]] as const) {
    const { holds, handle, clock, work, titles } = await setUp();
    await handle(made(1));
    const [held] = (await holds.pending(as("ada"))).mentions;
    await holds.undo(as("ada"), held.id);
    for (const [at, step] of order.entries()) await handle(step === "taken" ? taken(at + 2) : made(at + 2, { putBackAfter: 1000 * (at + 1) }, "carol-session"));
    assert.deepEqual((await holds.pending(as("ada"))).mentions, [], order.join(", "));
    clock.now += 60_000;
    await work();
    assert.deepEqual(await titles("bob"), [], order.join(", "));
    await handle(made(9, {}, "ada-later"));
    assert.equal((await holds.pending(as("ada"))).mentions.length, 1, "picked again by a later request");
  }
});

test("a mention moved to another kind of text of its document is the same mention: what takes it out there drops what is held (MN2)", async () => {
  const at = (kind: string) => ({ ...place("bob", "r1"), anchor: { kind, id: "f1/m1" } });
  const { holds, handle, clock, work, titles } = await setUp();
  await handle(envelope("exchange", "exchange.mention.created", { mention: at("text"), author: { id: "ada", kind: "person" }, readable: true, order: 1 }));
  assert.equal((await holds.pending(as("ada"))).mentions.length, 1);
  await handle(envelope("exchange", "exchange.mention.removed", { mention: at("shape"), order: 3 }));
  assert.deepEqual((await holds.pending(as("ada"))).mentions, []);
  clock.now += 60_000;
  await work();
  assert.deepEqual(await titles("bob"), []);
});

test("a mention put back once its delay would have ended tells nobody, told before or not, by any session and however long after (MN2)", async () => {
  const made = (order: number, more: object = {}, request = "ada-session") =>
    envelope("exchange", "exchange.mention.created", { mention: place("bob", "r1"), author: { id: "ada", kind: "person" }, readable: true, order, ...more }, { requestid: request });
  const taken = (order: number, request = "ada-session") => envelope("exchange", "exchange.mention.removed", { mention: place("bob", "r1"), order }, { requestid: request });
  const { holds, handle, clock, work, titles } = await setUp();
  await handle(made(1));
  clock.now += 5000;
  await work();
  assert.equal((await titles("bob")).length, 1);
  // Cut and pasted back by another session right after it was told.
  await handle(taken(2, "carol-session"));
  await handle(made(3, { putBackAfter: 6000 }, "carol-session"));
  // Days later, when the row that remembers the telling is gone, a version restore brings it back.
  clock.now += 3 * 86_400_000;
  await handle(made(4, { putBackAfter: 3 * 86_400_000 }, "carol-restore"));
  await work();
  clock.now += 60_000;
  await work();
  assert.deepEqual((await holds.pending(as("ada"))).mentions, []);
  assert.equal((await titles("bob")).length, 1, "told once");

  // Taken out within the delay and never told: put back after it, it still tells nobody.
  const late = await setUp();
  await late.handle(made(1));
  await late.handle(taken(2));
  late.clock.now += 5000;
  await late.handle(made(3, { putBackAfter: 5000 }));
  late.clock.now += 60_000;
  await late.work();
  assert.deepEqual(await late.titles("bob"), []);
  // Told by a delay that ended while it was out for a moment: its three revisions within the delay, handled after it.
  const slow = await setUp();
  await slow.handle(made(1));
  slow.clock.now += 5000;
  await slow.work();
  await slow.handle(taken(2));
  await slow.handle(made(3, { putBackAfter: 4000 }, "another-session"));
  slow.clock.now += 60_000;
  await slow.work();
  assert.equal((await slow.titles("bob")).length, 1);
});

test("a removal handled before its mention still wins, and an event handed on again reopens nothing (events come in no order, at least once)", async () => {
  const { holds, handle, clock, work, published, titles, service } = await setUp();
  // Ada names Bob and takes the name out again at once; the worker hands the removal on first.
  const made = mention("bob");
  const taken = removal("bob");
  await handle(taken);
  assert.equal(await holds.hold(as("ada"), { person: "bob", author: "ada", request: { recipients: ["bob"], app: "office", category: "mention", key: "elsewhere", actor: "ada", title: { id: "notifications.mention.title", params: { actor: { person: "ada" }, where: "other" } } }, order: 1 }), "held");
  await handle(made);
  assert.deepEqual((await holds.pending(as("ada"))).mentions.map((entry) => entry.anchor?.id), [undefined]);
  // The same for a chat message deleted before the mention in it is handled, for everyone it names.
  const said = [chatAlert("bob", "m7"), chatAlert("carol", "m7")];
  await handle(envelope("chat", "chat.message.removed", { conversation: "room", message: "m7" }));
  for (const event of said) await handle(event);
  assert.equal((await holds.pending(as("ada"))).mentions.length, 1);
  assert.deepEqual(await published("notifications.mention.dropped"), []);

  // Undone, and the mention's event is handed on a second time: it is not held again.
  const again = mention("bob", { comment: "c2" });
  await handle(again);
  const [toBob] = (await holds.pending(as("ada"))).mentions.filter((entry) => entry.anchor?.id === "c2");
  await holds.undo(as("ada"), toBob.id);
  await handle(again);
  assert.deepEqual((await holds.pending(as("ada"))).mentions.filter((entry) => entry.anchor?.id === "c2"), []);
  // Told, removed from the list by its reader, and the event handed on once more: nobody is told twice.
  const kept = mention("carol", { comment: "c3" });
  await handle(kept);
  clock.now += 5000;
  await work();
  assert.deepEqual(await titles("carol"), ["Ada Lovelace mentioned you in a comment"]);
  await service.remove(as("carol"), (await service.list(as("carol"), {})).notifications.map((entry) => entry.id));
  await handle(kept);
  clock.now += 5000;
  await work();
  assert.deepEqual(await titles("carol"), []);
  assert.deepEqual(await titles("bob"), ["Ada Lovelace mentioned you"]);
  // A name taken out and put in again later is a newer mention: held again, and told.
  await handle(removal("bob", "c2"));
  await handle(mention("bob", { comment: "c2" }));
  assert.equal((await holds.pending(as("ada"))).mentions.filter((entry) => entry.anchor?.id === "c2").length, 1);
  clock.now += 5000;
  await work();
  assert.equal((await titles("bob")).length, 2);
});

test("Chat: an Undo outlives the other event of the same mention, whichever of the two is handed on last, and a later request's mention is new", async () => {
  const { holds, handle, clock, work, published, titles, members } = await setUp();
  // The alert is handed on first, as it is published first; the mention event of the same message comes after the
  // Undo, and once more. Then the other way round.
  const orders = [[chatAlert("bob", "m1", { requestid: "send-m1" }), chatMention("bob", "m1", { requestid: "send-m1" })],
    [chatMention("bob", "m2", { requestid: "send-m2" }), chatAlert("bob", "m2", { requestid: "send-m2" })]];
  for (const [first, last] of orders) {
    await handle(first);
    const [held] = (await holds.pending(as("ada"))).mentions;
    await holds.undo(as("ada"), held.id);
    await handle(last);
    await handle(last);
    await handle(first);
    assert.deepEqual((await holds.pending(as("ada"))).mentions, []);
  }
  // Dropped when the delay ended, as Carol had left: her mention's other event reopens nothing once she is back.
  members.delete("carol");
  await handle(chatAlert("carol", "m3", { requestid: "send-m3" }));
  clock.now += 60_000;
  await work();
  members.add("carol");
  await handle(chatMention("carol", "m3", { requestid: "send-m3" }));
  assert.deepEqual((await holds.pending(as("ada"))).mentions, []);
  clock.now += 60_000;
  await work();
  assert.deepEqual([await titles("bob"), await titles("carol")], [[], []]);
  assert.deepEqual(await published("notifications.mention.told"), []);
  assert.deepEqual((await published("notifications.mention.dropped")).map((event) => (event.data as { reason: string }).reason), ["undone", "undone", "access"]);
  assert.equal((await published("notifications.mention.held")).length, 3);
  // Written again by a later request, a name undone before is a new mention: held again, and told.
  await handle(mention("bob", { comment: "c9", request: "first" }));
  await holds.undo(as("ada"), (await holds.pending(as("ada"))).mentions[0].id);
  await handle(mention("bob", { comment: "c9", request: "first" }));
  assert.deepEqual((await holds.pending(as("ada"))).mentions, []);
  await handle(mention("bob", { comment: "c9", request: "second" }));
  assert.equal((await holds.pending(as("ada"))).mentions.length, 1);
  clock.now += 60_000;
  await work();
  assert.deepEqual(await titles("bob"), ["Ada Lovelace mentioned you in a comment"]);
});

test("with no delay a removal handled first still wins, and the mention's own app hears that the person was told", async () => {
  const { handle, work, published, titles, silent } = await setUp({ delay: 0 });
  const made = mention("bob");
  await handle(removal("bob"));
  await handle(made);
  await handle(mention("carol", { comment: "c2" }));
  // Chat's alert is asked about at once: Carol muted the conversation, Bob did not.
  silent.add("carol:m1");
  await handle(chatAlert("carol", "m1"));
  await handle(chatAlert("bob", "m1"));
  await work();
  assert.deepEqual([await titles("bob"), (await titles("carol")).length], [["Ada Lovelace mentioned you in Chat"], 1]);
  assert.deepEqual((await published("notifications.mention.told")).map((event) => [(event.data as { person: string }).person, (event.data as { app: string }).app, (event.data as { anchor: object }).anchor]),
    [["carol", "office", { kind: "comment", id: "c2" }], ["carol", "chat", { kind: "message", id: "m1" }], ["bob", "chat", { kind: "message", id: "m1" }]]);
});

test("when it cannot be asked whether the person may still read the place, nobody is told on a guess: the telling is tried again", async () => {
  const { holds, handle, clock, work, titles, down } = await setUp();
  await handle(mention("bob"));
  const [held] = (await holds.pending(as("ada"))).mentions;
  down.authorization = true;
  clock.now += 5000;
  await work();
  assert.deepEqual(await titles("bob"), []);
  // An outage longer than the task's eight attempts: it waits for the service rather than failing for good.
  for (let attempt = 0; attempt < 12; attempt += 1) {
    clock.now += 6000;
    await work();
  }
  assert.deepEqual(await titles("bob"), []);
  // Being told, it is no longer undone; once the service answers again, the next attempt tells.
  await assert.rejects(holds.undo(as("ada"), held.id), (error: WorkspaceError) => error.code === "conflict");
  down.authorization = false;
  clock.now += 120_000;
  await work();
  assert.deepEqual(await titles("bob"), ["Ada Lovelace mentioned you in a comment"]);
});

test("a mention an agent wrote is its person's to list and undo, and what was never told though long due is forgotten", async () => {
  const { holds, handle, clock, stores } = await setUp();
  await handle(envelope("exchange", "exchange.mention.created", { mention: place("bob", "c1"), author: { id: "ada-agent", kind: "agent", for: "ada" }, readable: true }, { actorid: "ada-agent", actorkind: "agent" }));
  const [held] = (await holds.pending(as("ada"))).mentions;
  assert.equal(held.person.id, "bob");
  assert.equal((await holds.undo(as("ada"), held.id)).mention.id, held.id);
  // No worker ran for more than a day: the next mention sweeps what was left behind.
  await handle(mention("carol", { comment: "c2" }));
  const [stuck] = (await holds.pending(as("ada"))).mentions;
  clock.now += 2 * 86_400_000;
  await handle(mention("bob", { comment: "c3" }));
  assert.equal(await stores.repository.pendingMention("default", stuck.id), undefined);
  assert.equal(await stores.repository.pendingMention("default", held.id), undefined);
});
