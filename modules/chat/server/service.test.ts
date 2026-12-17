import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ChatMessage, CommonConversations, ConversationView } from "@open-workspace/chat-contracts";
import { peopleCapabilities } from "@open-workspace/core/people";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ResourceResolver, SearchTokenResolver } from "@open-workspace/server-core/authorization";
import { createBusNetwork } from "@open-workspace/server-core/bus";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import { loadDeployment } from "@open-workspace/server-core/config/loader";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { memoryBlobStores } from "@open-workspace/server-core/storage/memory";
import { builtinChatProvider } from "./providers/builtin.ts";
import { chatSettings } from "./settings.ts";
import { registerChatAccess } from "./access.ts";
import { as, chatFor, startHomeserver } from "./testing-setup.ts";
import { alertTells, raiseMentionAlert, systemContext } from "./projection.ts";

/*
 * Chat's service through its capabilities, against the Matrix stand-in (tests/support/matrix-homeserver.mjs): the
 * provider's scenarios CAT-01 to CAT-06 and the rules of the first release (docs/requirements-chat.md).
 */

let homeserver: Awaited<ReturnType<typeof startHomeserver>>;
before(async () => { homeserver = await startHomeserver(); });
after(async () => { await homeserver.stop(); });

const refusal = async (work: Promise<unknown>) => {
  try { await work; } catch (error) { if (error instanceof WorkspaceError) return error.code; throw error; }
  assert.fail("it was allowed");
};
type Page = { messages: ChatMessage[]; older: boolean; newer: boolean; root?: ChatMessage };

const personRef = (id: string, conversation: string) => ({ kind: "person" as const, id, resource: { workspace: "acme", type: "chat.conversation", id: conversation } });

async function space(setup: ReturnType<typeof chatFor>, people: string[], extra: Record<string, unknown> = {}) {
  return setup.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Budget", people, ...extra }, as("ada"));
}

test("CHAT-004, CHAT-155: a cached timeline needs the same visible page and the same membership", async () => {
  const setup = chatFor(homeserver.url);
  const { id: conversation } = await space(setup, ["grace"]);
  const input = { conversation };
  const first = await setup.call<ChatMessage>("chat.message.send", { conversation, text: "Initial draft" }, as("ada"));
  await setup.call("chat.message.send", { conversation, text: "Latest post" }, as("ada"));
  const revision = async (who = "grace") => (await setup.call<ConversationView>("chat.conversation.get",
    { ...input, checkTimeline: true }, as(who))).timelineRevision;
  const page = async (extra = {}) => (await setup.call<{ timelineRevision?: string }>("chat.message.list", { ...input, ...extra }, as("grace"))).timelineRevision;
  const original = await page();
  assert.ok(original);
  assert.equal(await revision(), original);
  assert.notEqual(await revision("ada"), original);
  assert.equal(await page({ limit: 1 }), undefined);
  assert.equal(await page({ around: first.id }), undefined);
  await setup.call("chat.message.edit", { ...input, message: first.id, text: "Edited draft" }, as("ada"));
  const edited = await revision();
  assert.ok(edited && edited !== original);
  assert.equal(await page(), edited);
  await setup.call("chat.reaction.add", { ...input, message: first.id, emoji: "👍" }, as("grace"));
  assert.equal(await revision(), undefined);
  assert.equal(await page(), undefined);
  await setup.call("chat.reaction.remove", { ...input, message: first.id, emoji: "👍" }, as("grace"));
  await setup.call("chat.message.remove", { ...input, message: first.id }, as("ada"));
  assert.notEqual(await revision(), edited);
  await setup.call("chat.conversation.clear", input, as("grace"));
  assert.equal(await revision(), undefined);
  await setup.call("chat.member.remove", { ...input, user: "grace" }, as("ada"));
  assert.ok(["not_found", "forbidden"].includes(await refusal(revision())));
});

test("CHAT-004, CHAT-122: a rolling page reads only changed events, scoped to its current reader", async t => {
  const setup = chatFor(homeserver.url, { "chat.messages.perMinute": 1000 }, {
    provider: repository => builtinChatProvider({ repository, blobs: memoryBlobStores().area("chat-voice") }),
  });
  const { call } = setup;
  const { id: conversation } = await space(setup, ["grace"]);
  const send = (text: string) => call<ChatMessage>("chat.message.send", { conversation, text }, as("ada"));
  const read = (knownVersions: string[], who = "grace") => call<Page & { versions: string[]; timelineRevision?: string }>("chat.message.list",
    { conversation, deferCards: true, knownVersions }, as(who));
  for (let i = 0; i < 50; i++) await send("Entry " + i);
  const first = await read([]);
  assert.equal(first.versions.length, 50);
  assert.ok(first.versions.every(Boolean));
  const provider = t.mock.method(setup.provider, "read");
  assert.deepEqual((await read(first.versions)).messages, []);
  assert.equal(provider.mock.callCount(), 0);
  const last = await send("Latest");
  provider.mock.resetCalls();
  const moved = await read(first.versions);
  assert.equal(moved.older, true);
  assert.deepEqual(moved.versions.slice(0, 49), first.versions.slice(1));
  assert.deepEqual(moved.messages.map(row => row.id), [last.id]);
  assert.deepEqual(provider.mock.calls.map(call => call.arguments[2].length), [1]);
  const header = await call<ConversationView>("chat.conversation.get", { conversation, checkTimeline: true, omitPreview: true }, as("grace"));
  assert.ok(header.timelineRevision);
  assert.equal(moved.timelineRevision, header.timelineRevision);
  const target = { conversation, message: first.messages[12].id };
  await call("chat.message.edit", { ...target, text: "Revised" }, as("ada"));
  const edit = await read(moved.versions);
  assert.deepEqual(edit.messages.map(row => row.text), ["Revised"]);
  assert.notEqual(edit.versions[11], moved.versions[11]);
  await call("chat.reaction.add", { ...target, emoji: "👍" }, as("grace"));
  const reacted = await read(edit.versions);
  assert.equal(reacted.timelineRevision, undefined);
  assert.equal(reacted.messages.length, 1);
  assert.equal(reacted.messages[0].reactions[0].mine, true);
  assert.deepEqual((await read(reacted.versions)).messages, []);
  assert.equal((await read(reacted.versions, "ada")).messages.length, 50);
  await call("chat.message.remove", target, as("ada"));
  const removed = await read(reacted.versions);
  assert.deepEqual(removed.messages.map(row => row.text), [""]);
  assert.ok(removed.messages[0].removed);
  await call("chat.conversation.clear", { conversation }, as("grace"));
  const cleared = await read(removed.versions);
  assert.deepEqual(cleared.messages, []);
  assert.deepEqual(cleared.versions, []);
  await call("chat.member.remove", { conversation, user: "grace" }, as("ada"));
  assert.ok(["not_found", "forbidden"].includes(await refusal(read(removed.versions))));
});

test("CHAT-122: a compact window distinguishes unrelated traffic, one overlapping row and a full rollover", async () => {
  const setup = chatFor(homeserver.url, { "chat.messages.perMinute": 1000 }, {
    provider: repository => builtinChatProvider({ repository, blobs: memoryBlobStores().area("chat-voice") }),
  });
  const { call } = setup;
  const { id: conversation } = await space(setup, ["grace"]);
  const other = await space(setup, ["grace"]);
  const send = (room: string, text: string) => call<ChatMessage>("chat.message.send", { conversation: room, text }, as("ada"));
  const read = (windowToken: string, who = "grace") => call<Page & { windowToken: string; reuse?: number[]; versions?: string[] }>(
    "chat.message.list", { conversation, windowToken, deferCards: true }, as(who));
  await send(conversation, "Original");
  const first = await read("");
  assert.equal(first.windowToken.length, 43);
  assert.equal(first.reuse, undefined);
  for (let i = 0; i < 55; i++) await send(other.id, "Other " + i);
  const last = await send(conversation, "New");
  const delta = await read(first.windowToken);
  assert.deepEqual(delta.messages.map(row => row.id), [last.id]);
  assert.equal(delta.reuse?.at(-1), -1);
  assert.equal((await read(delta.windowToken)).messages.length, 0);
  assert.equal((await read(delta.windowToken, "ada")).reuse, undefined);
  assert.equal((await read("evicted")).reuse, undefined);
  for (let i = 0; i < 49; i++) await send(conversation, "Next " + i);
  const overlap = await read(delta.windowToken);
  assert.equal(overlap.messages.length, 49);
  assert.equal(overlap.reuse?.[0], delta.reuse!.length - 1);
  await send(conversation, "Rollover");
  const full = await read(delta.windowToken);
  assert.equal(full.messages.length, 50);
  assert.equal(full.reuse, undefined);
  assert.equal(full.versions, undefined);
  assert.equal((await read(full.windowToken)).messages.length, 0);
  await call("chat.conversation.clear", { conversation }, as("grace"));
  assert.deepEqual((await read(full.windowToken)).messages, []);
});

test("CHAT-157: restoring history does not make an expiring message cacheable", async () => {
  const setup = chatFor(homeserver.url);
  const { id: conversation } = await space(setup, ["grace"], { historyEnabled: false });
  const sent = await setup.call<ChatMessage>("chat.message.send", { conversation, text: "Temporary" }, as("ada"));
  assert.ok(sent.expiresAt);
  const reply = await setup.call<ChatMessage>("chat.message.send", { conversation, thread: sent.id, text: "Temporary reply" }, as("grace"));
  const [topic] = await setup.call<ChatMessage[]>("chat.thread.list", { conversation, includeLatestReply: true }, as("ada"));
  const preview = topic.replies?.latestReply;
  assert.equal(topic.expiresAt, sent.expiresAt);
  assert.ok(reply.expiresAt && preview?.state === "available");
  assert.equal(preview.expiresAt, reply.expiresAt);
  await setup.call("chat.conversation.history.set", { conversation, historyEnabled: true }, as("ada"));
  const page = await setup.call<{ timelineRevision?: string }>("chat.message.list", { conversation }, as("grace"));
  assert.equal(page.timelineRevision, undefined);
  const view = await setup.call<ConversationView>("chat.conversation.get", { conversation, checkTimeline: true }, as("grace"));
  assert.equal(view.timelineRevision, undefined);
  const mixed = await setup.call<Page & { versions: string[] }>("chat.message.list",
    { conversation, deferCards: true, knownVersions: [] }, as("grace"));
  assert.equal(mixed.versions[mixed.messages.findIndex(row => row.id === sent.id)], "");
});

test("common conversations page only active shared groups and spaces, even at equal activity times", async () => {
  const setup = chatFor(homeserver.url, {}, {
    provider: repository => builtinChatProvider({ repository, blobs: memoryBlobStores().area("chat-voice") }),
    now: () => 1_800_000_000_000,
  });
  const list = (user: string, after?: CommonConversations["next"]) =>
    setup.call<CommonConversations>("chat.conversation.common", { user, ...(after ? { after } : {}) }, as("ada"));
  await setup.call("chat.conversation.create", { kind: "direct", people: ["grace"] }, as("ada"));
  await space(setup, ["bob"]);
  await setup.call("chat.conversation.create", { kind: "space", name: "Private", people: ["grace"] }, as("bob"));
  const removed = await space(setup, ["grace"]);
  await setup.call("chat.member.remove", { conversation: removed.id, user: "grace" }, as("ada"));
  assert.deepEqual(await list("grace"), { items: [] });
  const group = await setup.call<ConversationView>("chat.conversation.create", { kind: "group", people: ["grace", "bob"] }, as("ada"));
  const shared = (await list("grace")).items[0]!;
  assert.equal(shared.name, "Grace Hopper, Bob Kahn");
  assert.deepEqual(shared.avatarPeople?.map(person => person.id), group.avatarPeople?.map(person => person.id));
  assert.ok(shared.avatarPeople?.every(person => !("email" in person)));
  const ids = [group.id];
  for (let i = 0; i < 10; i++) ids.push((await space(setup, ["grace"], { name: "Shared " + i })).id);
  const first = await list("grace");
  assert.equal(first.items.length, 10);
  assert.ok(first.next);
  const second = await list("grace", first.next);
  assert.equal(second.next, undefined);
  assert.deepEqual([...first.items, ...second.items].map(item => item.id), ids.sort());
  assert.deepEqual(await list("ada"), { items: [] });
  assert.deepEqual(await list("unknown"), { items: [] });
});

for (const backend of ["builtin", "matrix"]) {
  test(`CHAT-114: a ${backend} echo arriving before the remove response preserves the author's recall`, async t => {
    const setup = chatFor(homeserver.url, { "chat.messageTakeBack": "recall" }, backend === "matrix" ? {} : {
      provider: repository => builtinChatProvider({ repository, blobs: memoryBlobStores().area("chat-voice") }),
    });
    const { id: conversation } = await space(setup, ["grace"]);
    const sent = await setup.call<ChatMessage>("chat.message.send", { conversation, text: "Draft" }, as("ada"));
    const ref = { conversation, message: sent.id };
    await setup.consumer.round("acme");
    const redact = setup.provider.redact.bind(setup.provider);
    t.mock.method(setup.provider, "redact", async (...args: Parameters<typeof redact>) => {
      await redact(...args);
      assert.equal(await setup.consumer.round("acme"), 1);
    });
    const result = await setup.call<{ mode: string }>("chat.message.remove", ref, as("ada"));
    assert.equal(result.mode, "recall");
    for (const who of ["ada", "grace"]) {
      const message = await setup.call<ChatMessage>("chat.message.get", ref, as(who));
      assert.equal(message.removed?.kind, "recall");
      assert.equal(message.removed?.by, "author");
      assert.equal(message.removed?.mode, "recall");
      assert.equal(message.text, "");
    }
    assert.equal(setup.of("chat.message.removed").length, 1);
  });
}

test("CHAT-015: switching API processes cannot bypass the sender's rolling limit", async () => {
  let now = 0;
  const network = createBusNetwork({ now: () => now });
  const api = () => chatFor(homeserver.url, { "chat.messages.perMinute": 1 }, { bus: network.connect() });
  const first = api();
  const second = api();
  const one = await space(first, ["grace"]);
  const two = await space(second, ["grace"]);
  await first.call("chat.message.send", { conversation: one.id, text: "One" }, as("ada"));
  const send = () => second.call("chat.message.send", { conversation: two.id, text: "Two" }, as("ada"));
  assert.equal(await refusal(send()), "rate_limited");
  assert.equal(second.of("chat.message.created").length, 0);
  now += 60_000;
  await send();
  assert.equal(second.of("chat.message.created").length, 1);
});

test("CHAT-015: a throttled post creates no event and does not consume another writer's allowance", async () => {
  const setup = chatFor(homeserver.url, { "chat.messages.perMinute": 1 });
  const one = await space(setup, ["grace"]);
  const two = await space(setup, ["grace"]);
  const send = (conversation: string, user: string) =>
    setup.call("chat.message.send", { conversation, text: "Check the sender's allowance" }, as(user));
  await send(one.id, "ada");
  const before = setup.of("chat.message.created").length;
  assert.equal(await refusal(send(two.id, "ada")), "rate_limited");
  assert.equal(setup.of("chat.message.created").length, before);
  await send(two.id, "grace");
  assert.equal(setup.of("chat.message.created").length, before + 1);
});

test("RT1: route to ordinary space members up to the bound and discard an incomplete audience", async () => {
  const setup = chatFor(homeserver.url);
  const room = await space(setup, ["grace"]);
  const initial = [...setup.of("chat.conversation.created"), ...setup.of("chat.member.added")];
  assert.equal(initial.length, 3);
  for (const event of initial) assert.deepEqual([...(setup.candidates.get(event.id) ?? [])].sort(), ["ada", "grace"]);
  const member = (await setup.repository.member("acme", room.id, "grace"))!;
  const send = async (text: string) => {
    await setup.call("chat.message.send", { conversation: room.id, text }, as("ada"));
    const event = setup.of("chat.message.created").at(-1)!;
    assert.ok(setup.candidates.has(event.id));
    return setup.candidates.get(event.id);
  };
  assert.deepEqual([...(await send("Small"))!].sort(), ["ada", "grace"]);
  await setup.repository.atomically("acme", async store => {
    for (let i = 0; i < 498; i++) await store.putMember({ ...member, user: "viewer-" + i });
  });
  assert.equal((await send("At the bound"))?.length, 500);
  await setup.repository.putMember({ ...member, user: "extra" });
  assert.equal(await send("Beyond the bound"), undefined);
});

test("CHAT-174: deployment policy applies without an override and reset cannot revive earlier receipts", async () => {
  const key = "chat.readReceipts";
  const deployment = loadDeployment(chatSettings, {}, { [key]: "off" });
  const configuration = createConfiguration({
    definitions: chatSettings.map(definition => ({ ...definition, module: "chat" })),
    deployment, repository: memoryConfig(), secrets: { write: async value => value, read: async ref => ref },
  });
  const setup = chatFor(homeserver.url, {}, { configuration });
  const { id: conversation } = await space(setup, ["grace"]);
  const { id: message } = await setup.call<ChatMessage>("chat.message.send", { conversation, text: "Policy" }, as("ada"));
  const list = () => setup.call<{ readers: unknown[]; disabled: boolean }>("chat.receipt.list", { conversation, messages: [message] }, as("ada"));
  const change = (expectedVersion: number, value?: string) =>
    configuration.change(key, "organization", { organization: "acme" }, { value, expectedVersion, actor: "ada" });
  assert.equal((await list()).disabled, true);
  await change(0, "on");
  await setup.call("chat.read.mark", { conversation, message }, as("grace"));
  assert.equal((await list()).readers.length, 1);
  const reset = await change(1);
  assert.equal((await list()).disabled, true);
  assert.equal(reset.version, 2);
  await change(reset.version, "on");
  assert.deepEqual((await list()).readers, []);
});

test("CHAT-174: group readers are visible to another member, with private opt-out and enforced policies", async () => {
  const setup = chatFor(homeserver.url);
  const { id: conversation } = await space(setup, ["grace", "bob"]);
  const send = (text: string) => setup.call<ChatMessage>("chat.message.send", { conversation, text }, as("ada"));
  const mark = (message: string) => setup.call("chat.read.mark", { conversation, message }, as("grace"));
  const list = (message: string, user = "bob") => setup.call<{ readers: { id: string }[]; disabled: boolean }>("chat.receipt.list", { conversation, messages: [message] }, as(user));
  const toggle = (readReceipts: boolean) => setup.call("chat.preference.update", { readReceipts }, as("grace"));
  const first = await send("Shared");
  await mark(first.id);
  assert.deepEqual((await list(first.id)).readers.map(reader => reader.id), ["grace"]);
  assert.ok(["not_found", "forbidden"].includes(await refusal(list(first.id, "hedy"))));
  await toggle(false);
  assert.deepEqual((await list(first.id)).readers, []);
  const second = await send("Private");
  await mark(second.id);
  assert.deepEqual((await list(second.id)).readers, []);
  setup.settingsValues["chat.readReceipts"] = "on";
  assert.equal(await refusal(toggle(false)), "forbidden");
  const third = await send("Required");
  await mark(third.id);
  assert.deepEqual((await list(third.id)).readers.map(reader => reader.id), ["grace"]);
  assert.deepEqual((await list(second.id)).readers, []);
  setup.settingsValues["chat.readReceipts"] = "off";
  assert.equal((await list(third.id)).disabled, true);
  assert.equal(await refusal(toggle(true)), "forbidden");
  setup.settingsValues["chat.readReceipts"] = "personal";
  assert.deepEqual((await list(third.id)).readers, []);
  await toggle(true);
  const fourth = await send("Shared again");
  await mark(fourth.id);
  assert.deepEqual((await list(second.id)).readers, []);
  assert.deepEqual((await list(fourth.id)).readers.map(reader => reader.id), ["grace"]);
  setup.roles.delete("grace");
  assert.deepEqual((await list(fourth.id)).readers, []);
});

test("CHAT-174: the list rechecks membership after resolving names and honors history and thread boundaries", async t => {
  const setup = chatFor(homeserver.url);
  const { id: conversation } = await space(setup, ["grace"]);
  const send = (text: string, thread?: string) => setup.call<ChatMessage>("chat.message.send", { conversation, text, thread }, as("ada"));
  const list = (message: string, user: string) => setup.call<{ readers: { id: string }[] }>("chat.receipt.list", { conversation, messages: [message] }, as(user));
  const old = await send("Before entry");
  await setup.call("chat.member.add", { conversation, people: ["bob"], history: { mode: "none" } }, as("ada"));
  const root = await send("After entry");
  const reply = await send("A reply", root.id);
  await setup.call("chat.read.mark", { conversation, message: root.id }, as("grace"));
  assert.equal(await refusal(list(old.id, "bob")), "not_found");
  assert.deepEqual((await list(reply.id, "bob")).readers, []);
  await setup.call("chat.read.mark", { conversation, message: reply.id, thread: root.id }, as("grace"));
  assert.deepEqual((await list(reply.id, "bob")).readers.map(person => person.id), ["grace"]);
  const people = setup.memberships.people.bind(setup.memberships);
  t.mock.method(setup.memberships, "people", async (workspace: string, users: string[]) => {
    const result = await people(workspace, users);
    setup.roles.delete("bob");
    return result;
  });
  assert.equal(await refusal(list(root.id, "bob")), "not_found");
});

test("CHAT-174: a 10,000-member room resolves only a page of readers and skips opt-outs", async t => {
  const setup = chatFor(homeserver.url);
  const { id: conversation } = await space(setup, ["grace"]);
  const message = await setup.call<ChatMessage>("chat.message.send", { conversation, text: "All hands" }, as("ada"));
  const member = (await setup.repository.member("acme", conversation, "grace"))!;
  const share = { policy: "personal:0", revision: 0, joined: member.addedAt, floor: member.firstPosition };
  await setup.repository.atomically("acme", async store => {
    for (let i = 0; i < 9998; i++) {
      const user = "viewer-" + String(i).padStart(4, "0");
      setup.roles.set(user, "member");
      await store.putMember({ ...member, user });
      await store.putRead({ workspace: "acme", conversation, user, thread: "", position: message.position, at: message.sentAt }, share);
    }
    await store.setReceiptPreference("acme", "viewer-0050", false);
  });
  const people = setup.memberships.people.bind(setup.memberships);
  const batches: number[] = [];
  t.mock.method(setup.memberships, "people", (workspace: string, users: string[]) => {
    batches.push(users.length);
    return people(workspace, users);
  });
  const page = (after?: string) => setup.call<{ readers: { id: string }[]; next?: string }>("chat.receipt.list",
    { conversation, messages: [message.id], after }, as("grace"));
  const first = await page();
  assert.equal(first.readers.length, 50);
  assert.equal(first.next, "viewer-0049");
  const second = await page(first.next);
  assert.equal(second.readers[0].id, "viewer-0051");
  assert.equal(second.readers.length, 50);
  const last = await page("viewer-9995");
  assert.deepEqual(last.readers.map(reader => reader.id), ["viewer-9996", "viewer-9997"]);
  assert.equal(last.next, undefined);
  const summary = await setup.call<{ readers: unknown[]; counts: { message: string; count: number }[] }>("chat.receipt.list",
    { conversation, messages: [message.id], summary: true }, as("ada"));
  assert.deepEqual(summary.counts, [{ message: message.id, count: 9997 }]);
  assert.deepEqual(summary.readers, []);
  assert.deepEqual(batches, [52, 52, 2]);
});

test("CHAT-174: a batch counts only shared outgoing messages in a single visible timeline", async () => {
  const setup = chatFor(homeserver.url);
  const { id: conversation } = await space(setup, ["grace", "bob"]);
  const send = (user: string, text: string, thread?: string) =>
    setup.call<ChatMessage>("chat.message.send", { conversation, text, thread }, as(user));
  const count = async (messages: string[], after?: string) => (await setup.call<{ counts: { message: string; count: number }[] }>(
    "chat.receipt.list", { conversation, messages, summary: true, after }, as("ada"))).counts;
  const first = await send("ada", "First");
  await setup.call("chat.read.mark", { conversation, message: first.id }, as("bob"));
  const second = await send("ada", "Second");
  await setup.call("chat.read.mark", { conversation, message: second.id }, as("grace"));
  const third = await send("ada", "Third");
  const ids = [third.id, first.id, second.id, first.id];
  assert.deepEqual(await count(ids), [{ message: first.id, count: 2 }, { message: second.id, count: 1 }, { message: third.id, count: 0 }]);
  await setup.call("chat.preference.update", { readReceipts: false }, as("grace"));
  assert.deepEqual((await count(ids)).map(row => row.count), [1, 0, 0]);
  setup.roles.delete("bob");
  assert.deepEqual((await count(ids)).map(row => row.count), [0, 0, 0]);
  const reply = await send("ada", "Reply", first.id);
  const received = await send("grace", "Incoming");
  assert.equal(await refusal(count([first.id, reply.id])), "not_found");
  assert.equal(await refusal(count([received.id])), "not_found");
  assert.equal(await refusal(count(ids, "grace")), "invalid_input");
});

test("RT1: an older device receipt cannot restore unread messages after a newer one", async () => {
  const setup = chatFor(homeserver.url);
  const room = await space(setup, ["grace"]);
  const send = (text: string) => setup.call<ChatMessage>("chat.message.send", { conversation: room.id, text }, as("ada"));
  const totals = (user: string) => setup.call<{ messages: number }>("chat.unread.get", { includeMessages: true }, as(user));
  const mark = (message: string) => setup.call<{ moved: boolean }>("chat.read.mark", { conversation: room.id, message }, as("grace"));
  const first = await send("One");
  const last = await send("Two");
  assert.equal((await totals("ada")).messages, 0);
  assert.equal((await totals("grace")).messages, 2);
  assert.equal((await mark(last.id)).moved, true);
  const receipts = setup.of("chat.read.changed").length;
  assert.equal((await mark(first.id)).moved, false);
  assert.equal((await mark(last.id)).moved, false);
  assert.equal(setup.of("chat.read.changed").length, receipts);
  assert.equal((await totals("grace")).messages, 0);
});

test("RT1: concurrent marks in one space preserve the other space's unread anchor", async () => {
  const setup = chatFor(homeserver.url);
  const one = await space(setup, ["grace"]);
  const two = await space(setup, ["grace"]);
  const send = (conversation: string, text: string) =>
    setup.call<ChatMessage>("chat.message.send", { conversation, text }, as("ada"));
  const first = await send(one.id, "Earlier");
  const unread = await send(two.id, "Still unread");
  const last = await send(one.id, "Later");
  await Promise.all([last.id, first.id].map(message =>
    setup.call("chat.read.mark", { conversation: one.id, message }, as("grace"))));
  const views = await setup.call<ConversationView[]>("chat.conversation.list", { unread: true }, as("grace"));
  assert.deepEqual(views.map(view => [view.id, view.unread, view.last?.id]), [[two.id, 1, unread.id]]);
  const totals = await setup.call("chat.unread.get", { includeMessages: true }, as("grace"));
  assert.deepEqual(totals, { conversations: 1, messages: 1, threads: 0, mentions: 0 });
});

test("RT1: an active page gets bounded visible catch-up and matching activity", async () => {
  const setup = chatFor(homeserver.url);
  const { id: conversation } = await space(setup, ["grace"]);
  const send = (text: string) => setup.call<ChatMessage>("chat.message.send", { conversation, text }, as("ada"));
  const opened = await setup.call<Page>("chat.message.list", { conversation }, as("grace"));
  const cursor = opened.messages.at(-1)?.position ?? 0;
  const first = await send("Visible");
  const page = { ...as("grace"), channel: "page" as const };
  const arrival = (id: string, after: number) => setup.chat.liveArrival(page, conversation, id, after);
  const delta = await arrival(first.id, cursor);
  assert.equal(delta?.message.text, first.text);
  const rows = await setup.call<ConversationView[]>("chat.conversation.list", { ids: [conversation], activityOnly: true }, as("grace"));
  assert.deepEqual(delta?.activity, rows[0]);
  assert.equal(await setup.chat.liveArrival(as("grace"), conversation, first.id, 0), undefined);
  assert.equal(await arrival(first.id, first.position), undefined);
  const next = await send("Later");
  assert.equal(await arrival(next.id, 0), undefined);
  assert.equal((await arrival(next.id, first.position))?.message.id, next.id);
  const third = await send("Last");
  const batch = await arrival(third.id, first.position);
  assert.equal(batch?.after, next.position);
  assert.equal(batch?.message.id, third.id);
  assert.equal(batch?.catchUp?.after, first.position);
  assert.deepEqual(batch?.catchUp?.messages.map(message => message.id), [next.id]);
  await setup.call("chat.message.edit", { conversation, message: next.id, text: "Revised" }, as("ada"));
  assert.equal(await arrival(third.id, first.position), undefined);
  await setup.call("chat.member.remove", { conversation, user: "grace" }, as("ada"));
  await assert.rejects(arrival(next.id, first.position));
});

test("RT1: removing a reader while a preview loads withholds its activity", async t => {
  const setup = chatFor(homeserver.url);
  const room = await space(setup, ["grace"]);
  await setup.call("chat.message.send", { conversation: room.id, text: "Private" }, as("ada"));
  const people = setup.memberships.people.bind(setup.memberships);
  t.mock.method(setup.memberships, "people", async (workspace: string, users: string[]) => {
    const result = await people(workspace, users);
    setup.roles.delete("grace");
    return result;
  });
  assert.deepEqual(await setup.chat.activity(as("grace"), [room.id]), []);
});

test("RT1: activity and unread counts agree with the list and stop disclosing a room after removal", async () => {
  const setup = chatFor(homeserver.url);
  const room = await space(setup, ["grace"]);
  const other = await space(setup, ["bob"]);
  const ids = [room.id, other.id];
  const list = (input: object) => setup.call<ConversationView[]>("chat.conversation.list", input, as("grace"));
  const badge = () => setup.call<{ conversations: number }>("chat.unread.get", {}, as("grace"));
  await setup.call("chat.message.send", { conversation: room.id, text: "Visible preview" }, as("ada"));
  const full = await list({});
  const index = () => setup.call<string[]>("chat.conversation.list", { idsOnly: true }, as("grace"));
  assert.deepEqual(await index(), full.map(row => row.id));
  assert.equal(await refusal(list({ idsOnly: true, ids })), "invalid_input");
  assert.deepEqual(await list({ ids }), full);
  assert.deepEqual(await list({ limit: 1 }), full.slice(0, 1));
  assert.deepEqual(await list({ ids: [] }), []);
  const update = await list({ ids, activityOnly: true });
  assert.equal(update.length, 1);
  assert.deepEqual(update[0].last, full[0].last);
  assert.equal(update[0].unread, 1);
  assert.equal("people" in update[0], false);
  assert.equal((await badge()).conversations, 1);
  await setup.call("chat.message.send", { conversation: room.id, text: "Another message" }, as("ada"));
  const totals = () => setup.call("chat.unread.get", { includeMessages: true }, as("grace"));
  assert.deepEqual(await totals(), { conversations: 1, messages: 2, threads: 0, mentions: 0 });
  await setup.call("chat.preference.update", { conversation: room.id, muted: true }, as("grace"));
  assert.equal((await badge()).conversations, 0);
  assert.deepEqual(await totals(), { conversations: 0, messages: 0, threads: 0, mentions: 0 });
  await setup.call("chat.member.remove", { conversation: room.id, user: "grace" }, as("ada"));
  assert.deepEqual(await index(), []);
  assert.deepEqual(await list({ ids, activityOnly: true }), []);
  assert.deepEqual(await list({ ids }), []);
});

test("CHAT-014: quoted replies keep their timeline and read the current source under each reader's history", async () => {
  const setup = chatFor(homeserver.url), { call } = setup;
  const room = await space(setup, ["grace"]);
  const send = (text: string, options: { quote?: string; thread?: string } = {}) =>
    call<ChatMessage>("chat.message.send", { conversation: room.id, text, ...options }, as("ada"));
  const get = (id: string, reader = "grace") => call<ChatMessage>("chat.message.get", { conversation: room.id, message: id }, as(reader));
  const original = await send("Original budget");
  await call("chat.member.add", { conversation: room.id, people: ["bob"], history: { mode: "none" } }, as("ada"));
  const reply = await send("I'll check it.", { quote: original.id });
  assert.equal(reply.thread, undefined);
  assert.deepEqual(reply.quote, { state: "available", message: original.id, sender: original.sender, text: "Original budget", kind: "text" });
  assert.equal((await get(original.id)).replies?.replies, 0);
  assert.deepEqual((await get(reply.id, "bob")).quote, { state: "unavailable" });
  assert.equal(await refusal(call("chat.message.send", { conversation: room.id, text: "No history", quote: original.id }, as("bob"))), "not_found");
  const elsewhere = await space(setup, ["grace"]);
  assert.equal(await refusal(call("chat.message.send", { conversation: elsewhere.id, text: "Wrong room", quote: original.id }, as("ada"))), "not_found");
  const first = await send("Normal thread reply", { thread: original.id });
  assert.equal(first.quote, undefined, "Matrix's thread fallback is not a quote");
  const threaded = await send("Threaded quote", { thread: original.id, quote: first.id });
  assert.equal(threaded.thread, original.id);
  assert.equal(threaded.quote?.state === "available" && threaded.quote.message, first.id);
  assert.equal((await get(original.id)).replies?.replies, 2);
  assert.equal(await refusal(send("Wrong timeline", { quote: first.id })), "not_found");
  await call("chat.message.edit", { conversation: room.id, message: original.id, text: "Revised budget" }, as("ada"));
  await call("chat.message.edit", { conversation: room.id, message: reply.id, text: "Checked." }, as("ada"));
  const revised = await get(reply.id);
  assert.equal(revised.quote?.state === "available" && revised.quote.text, "Revised budget");
  await call("chat.message.remove", { conversation: room.id, message: original.id }, as("ada"));
  assert.deepEqual((await get(reply.id)).quote, { state: "unavailable" });
  assert.equal(await refusal(send("Deleted original", { quote: original.id })), "not_found");
});

test("assistant reads respect conversation membership, visible history and encrypted content", async () => {
  const setup = chatFor(homeserver.url);
  const room = await space(setup, ["grace"]);
  const input = { conversation: room.id, forAssistant: true };
  await setup.call("chat.message.send", { conversation: room.id, text: "Private handoff" }, as("ada"));
  const visible = await setup.call<Page>("chat.message.list", input, as("grace"));
  assert.ok(visible.messages.some(message => message.text === "Private handoff"));
  assert.ok(["forbidden", "not_found"].includes(await refusal(setup.call("chat.message.list", input, as("hedy")))));
  const stored = await setup.repository.conversation("acme", room.id);
  assert.ok(stored);
  await setup.repository.putConversation({ ...stored, encrypted: true });
  assert.equal(await refusal(setup.call("chat.message.list", input, as("grace"))), "forbidden");
  assert.ok((await setup.call<Page>("chat.message.list", { conversation: room.id }, as("grace"))).messages.length);
});

test("CHAT-155: hiding restores history on contact, deleting keeps a private floor across replies", async () => {
  const { call } = chatFor(homeserver.url);
  const create = () => call<ConversationView>("chat.conversation.create", { kind: "direct", people: ["ada"] }, as("grace"));
  const { id: conversation } = await create();
  const list = async (user: string) => (await call<ConversationView[]>("chat.conversation.list", {}, as(user))).some(row => row.id === conversation);
  const send = (text: string, thread?: string) => call<ChatMessage>("chat.message.send", { conversation, text, thread }, as("ada"));
  const read = (user: string) => call<Page>("chat.message.list", { conversation }, as(user));
  const hide = () => call("chat.preference.update", { conversation, hidden: true }, as("grace"));
  const root = await send("Original");
  await hide();
  assert.equal(await list("grace"), false);
  assert.equal(await list("ada"), true);
  assert.equal((await create()).id, conversation);
  assert.equal(await list("grace"), true);
  assert.equal((await read("grace")).messages[0].text, "Original");
  await hide();
  const reply = await send("Reply", root.id);
  assert.equal(await list("grace"), true);
  const deletion = { conversation, hide: true };
  assert.equal(await refusal(call("chat.conversation.clear", deletion, as("hedy"))), "not_found");
  const cleared = await call<{ clearedBeforePosition: number }>("chat.conversation.clear", deletion, as("grace"));
  assert.equal(cleared.clearedBeforePosition, reply.position);
  assert.equal(await list("grace"), false);
  assert.equal((await read("ada")).messages[0].text, "Original");
  await send("Reply to a deleted topic", root.id);
  assert.equal(await list("grace"), false);
  await send("New");
  assert.equal(await list("grace"), true);
  assert.deepEqual((await read("grace")).messages.map(m => m.text), ["New"]);
});

test("CHAT-031: direct blocks are private, reject sends and edits both ways and collapse shared posts only for the blocker", async () => {
  const setup = chatFor(homeserver.url);
  const { call } = setup;
  const { id: conversation } = await call<ConversationView>("chat.conversation.create", { kind: "direct", people: ["ada"] }, as("grace"));
  const shared = await space(setup, ["grace", "bob"]);
  const get = (user: string, id = conversation) => call<ConversationView>("chat.conversation.get", { conversation: id }, as(user));
  const send = (user: string) => call<ChatMessage>("chat.message.send", { conversation, text: "Hello" }, as(user));
  const block = (blocked: boolean, user = "grace", id = conversation) => call("chat.preference.update", { conversation: id, blocked }, as(user));
  const before = await send("ada");
  assert.equal(await refusal(block(true, "grace", shared.id)), "invalid_input");
  assert.equal(await refusal(block(true, "hedy")), "not_found");
  await block(true);
  assert.equal((await get("grace")).blockedByMe, true);
  assert.equal((await get("ada")).blockedByMe, undefined);
  assert.equal((await get("ada")).may.post.allowed, false);
  assert.equal(await refusal(send("ada")), "forbidden");
  assert.equal(await refusal(send("grace")), "forbidden");
  assert.equal(await refusal(call("chat.message.edit", { conversation, message: before.id, text: "Changed" }, as("ada"))), "forbidden");
  await call("chat.preference.update", { conversation: shared.id, notify: "all" }, as("grace"));
  await call("chat.preference.update", { conversation: shared.id, notify: "all" }, as("bob"));
  const notices = setup.of("chat.notification.created").length;
  await call("chat.message.send", { conversation: shared.id, text: "Shared" }, as("ada"));
  assert.deepEqual(setup.of("chat.notification.created").slice(notices).map(event => event.subject), ["bob"]);
  assert.deepEqual((await get("grace", shared.id)).blockedSenders, ["ada"]);
  assert.equal((await get("grace", shared.id)).last, undefined);
  assert.equal((await get("bob", shared.id)).last?.snippet, "Shared");
  const otherSpace = await call<ConversationView>("chat.conversation.create", { kind: "space", name: "Project", people: ["ada", "grace"] }, as("bob"));
  await call("chat.message.send", { conversation: otherSpace.id, text: "Before leaving" }, as("ada"));
  await call("chat.conversation.leave", { conversation: otherSpace.id }, as("ada"));
  const afterLeave = await get("grace", otherSpace.id);
  assert.deepEqual(afterLeave.blockedSenders, ["ada"]);
  assert.equal(afterLeave.memberCount, 2);
  await block(true, "ada");
  await block(false);
  assert.equal(await refusal(send("ada")), "forbidden");
  await block(false, "ada");
  assert.equal((await send("ada")).text, "Hello");
});

test("CHAT-031: marking all read covers this conversation's threads privately and leaves later replies unread", async () => {
  const setup = chatFor(homeserver.url);
  const { id: conversation } = await space(setup, ["grace", "bob"]);
  const send = (text: string, thread?: string) => setup.call<ChatMessage>("chat.message.send", { conversation, text, thread }, as("ada"));
  const first = await send("Followed");
  const second = await send("Other");
  await setup.call("chat.thread.follow", { conversation, thread: first.id, following: true }, as("grace"));
  const reply = await send("One", first.id);
  await send("Two", second.id);
  const all = { conversation, all: true };
  const mark = () => setup.call<{ moved: boolean }>("chat.read.mark", all, as("grace"));
  const unread = (user: string) => setup.call<ChatMessage[]>("chat.thread.list", { conversation, unreadOnly: true }, as(user));
  for (const target of [{ thread: first.id }, { message: first.id }]) {
    assert.equal(await refusal(setup.call("chat.read.mark", { ...all, ...target }, as("grace"))), "invalid_input");
  }
  assert.ok(["forbidden", "not_found"].includes(await refusal(setup.call("chat.read.mark", all, as("hedy")))));
  assert.equal((await unread("grace")).length, 2);
  assert.equal((await mark()).moved, true);
  assert.equal((await mark()).moved, false);
  assert.deepEqual(await unread("grace"), []);
  assert.equal((await unread("bob")).length, 2);
  const view = await setup.call<ConversationView>("chat.conversation.get", { conversation }, as("grace"));
  assert.equal(view.unread, 0);
  assert.equal(view.threadUnread, 0);
  for (const message of [first.id, reply.id]) {
    const result = await setup.call<{ readers: unknown[] }>("chat.receipt.list", { conversation, messages: [message] }, as("ada"));
    assert.deepEqual(result.readers, []);
  }
  await send("Later", first.id);
  assert.deepEqual((await unread("grace")).map(root => root.id), [first.id]);
});

test("CHAT-031: a reply to a cleared topic cannot leave an unreachable unread dot", async () => {
  const setup = chatFor(homeserver.url);
  const { id: conversation } = await space(setup, ["grace"]);
  const topic = await setup.call<ChatMessage>("chat.message.send", { conversation, text: "Before clear" }, as("ada"));
  const input = { conversation, thread: topic.id };
  await setup.call("chat.thread.follow", { ...input, following: true }, as("grace"));
  await setup.call("chat.conversation.clear", { conversation }, as("grace"));
  await setup.call("chat.message.send", { ...input, text: "After clear" }, as("ada"));
  const threads = await setup.call<ChatMessage[]>("chat.thread.list", { conversation, followedOnly: true, unreadOnly: true }, as("grace"));
  assert.deepEqual(threads, []);
  const view = await setup.call<ConversationView>("chat.conversation.get", { conversation }, as("grace"));
  assert.equal(view.threadUnread, 0);
});

test("CHAT-031: mark all reaches unread threads beyond the first page", async () => {
  const setup = chatFor(homeserver.url, { "chat.messages.perMinute": 1000 });
  const { id: conversation } = await space(setup, ["grace"]);
  for (let i = 0; i < 101; i++) {
    const root = await setup.call<ChatMessage>("chat.message.send", { conversation, text: `Topic ${i}` }, as("ada"));
    await setup.call("chat.message.send", { conversation, thread: root.id, text: "Reply" }, as("ada"));
  }
  const unread = () => setup.call<ChatMessage[]>("chat.thread.list", { conversation, unreadOnly: true, limit: 100 }, as("grace"));
  assert.equal((await unread()).length, 100);
  await setup.call("chat.read.mark", { conversation, all: true }, as("grace"));
  assert.deepEqual(await unread(), []);
});

test("the unread Home source reads only the member's unread timeline and followed replies, without moving markers", async () => {
  const setup = chatFor(homeserver.url);
  const room = await space(setup, ["grace"]);
  const post = (text: string, thread?: string) => setup.call<ChatMessage>("chat.message.send", { conversation: room.id, text, thread }, as("ada"));
  const ignored = await post("Unfollowed topic");
  const followed = await post("Followed topic");
  await setup.call("chat.thread.follow", { conversation: room.id, thread: followed.id, following: true }, as("grace"));
  await setup.call("chat.read.mark", { conversation: room.id }, as("grace"));
  await post("Read reply", followed.id);
  await setup.call("chat.read.mark", { conversation: room.id, thread: followed.id }, as("grace"));
  const unread = await post("New timeline text");
  await post("Unfollowed reply", ignored.id);
  const reply = await post("New followed reply", followed.id);
  const removed = await post("Removed unread text");
  await setup.call("chat.message.remove", { conversation: room.id, message: removed.id }, as("ada"));
  const input = { conversation: room.id, unreadOnly: true, forAssistant: true };
  const read = () => setup.call<Page>("chat.message.list", input, as("grace"));
  const before = await setup.repository.reads("acme", "grace", room.id);
  const page = await read();
  assert.deepEqual(page.messages.map(message => message.id), [unread.id, reply.id]);
  assert.deepEqual([page.older, page.newer, page.root], [false, false, undefined]);
  assert.ok((await setup.call<Page>("chat.message.list", { ...input, limit: 1 }, as("grace"))).newer);
  assert.deepEqual(await setup.repository.reads("acme", "grace", room.id), before);
  assert.equal(await refusal(setup.call("chat.message.list", { ...input, thread: followed.id }, as("grace"))), "invalid_input");
  await setup.call("chat.member.remove", { conversation: room.id, user: "grace" }, as("ada"));
  assert.ok(["forbidden", "not_found"].includes(await refusal(read())));
});

test("the member can still owe a follow-up after reading and clears it by answering in that thread", async () => {
  const setup = chatFor(homeserver.url);
  const room = await space(setup, ["grace", "bob"]);
  const post = (text: string, who: string, thread?: string) => setup.call<ChatMessage>("chat.message.send", { conversation: room.id, text, thread }, as(who));
  const root = await post("Contract choices", "ada");
  const unrelated = await post("Another topic", "ada");
  await setup.call("chat.thread.follow", { conversation: room.id, thread: root.id, following: true }, as("grace"));
  await post("Which version?", "ada", root.id);
  await post("Please advise", "ada", unrelated.id);
  const pending = () => setup.call<ChatMessage[]>("chat.thread.list", { filter: "awaitingReply" }, as("grace"));
  await setup.call("chat.read.mark", { conversation: room.id, thread: root.id }, as("grace"));
  assert.deepEqual((await pending()).map(m => m.id), [root.id]);
  await post("I read it too", "bob", root.id);
  assert.deepEqual((await pending()).map(m => m.id), [root.id]);
  await post("Use the second version.", "grace", root.id);
  assert.deepEqual(await pending(), []);
});

test("a single local reader keeps current conversation access and private inbox boundaries", async context => {
  const setup = chatFor(homeserver.url);
  const resolvers = new Map<string, ResourceResolver>();
  registerChatAccess({ ...setup.drive.authorization, register(resolver) {
    resolvers.set(resolver.type, resolver);
  } }, setup.repository, setup.settings, (workspace, users) => setup.chat.rolesOf(workspace, users));
  const rooms = resolvers.get("chat.conversation"), inbox = resolvers.get("chat.inbox");
  assert.ok(rooms?.resolveReaders && inbox?.resolveReaders);
  const room = await space(setup, ["grace"]);
  const devices = [as("grace"), as("grace")];
  const lookup = context.mock.method(setup.repository, "conversationMembership");
  const entries = await rooms.resolveReaders("acme", room.id, devices);
  assert.equal(lookup.mock.callCount(), 1);
  for (const device of devices) assert.equal(entries.get(device)?.boundary?.role, "editor");
  const other = as("ada");
  const privateReaders = await inbox.resolveReaders("acme", "grace", [...devices, other]);
  assert.equal(privateReaders.get(other)?.boundary?.hidden, true);
  for (const device of devices) assert.deepEqual(privateReaders.get(device), (await inbox.resolve("acme", ["grace"], device)).get("grace"));
  await setup.call("chat.member.remove", { conversation: room.id, user: "grace" }, other);
  assert.equal((await rooms.resolveReaders("acme", room.id, devices)).size, 0);
});

test("live reader placements match single checks and forget a removed member on the next event", async () => {
  const setup = chatFor(homeserver.url);
  let rooms: ResourceResolver | undefined;
  let calls = 0;
  registerChatAccess({ ...setup.drive.authorization, register(resolver) {
    if (resolver.type === "chat.conversation") rooms = resolver;
  } }, setup.repository, setup.settings, async (workspace, users) => {
    calls++;
    return setup.chat.rolesOf(workspace, users);
  });
  assert.ok(rooms?.resolveReaders);
  const room = await space(setup, ["grace"]);
  const readers = ["ada", "grace", "bob", "hedy"].map(user => as(user));
  const placements = await rooms.resolveReaders("acme", room.id, readers);
  assert.equal(calls, 1);
  for (const context of readers) {
    assert.deepEqual(placements.get(context), (await rooms.resolve("acme", [room.id], context)).get(room.id));
  }
  await setup.call("chat.member.remove", { conversation: room.id, user: "grace" }, as("ada"));
  const next = await rooms.resolveReaders("acme", room.id, readers);
  assert.equal(next.get(readers[1])?.boundary?.hidden, true);
  assert.equal(next.get(readers[0])?.boundary?.role, "manager");
});

test("thread placement follows the root's conversation, membership and visible history", async () => {
  const setup = chatFor(homeserver.url);
  let threads: ResourceResolver | undefined;
  let project: SearchTokenResolver | undefined;
  registerChatAccess({ ...setup.drive.authorization, registerSearchTokens(_type, resolver) { project = resolver; }, register(resolver) {
    if (resolver.type === "chat.thread") threads = resolver;
  } }, setup.repository, setup.settings, setup.chat.rolesOf);
  assert.ok(threads && project);
  const conversation = (await space(setup, ["grace"])).id;
  const send = (text: string, thread?: string) => setup.call<ChatMessage>("chat.message.send", { conversation, text, thread }, as("ada"));
  const root = await send("Review the plan");
  const reply = await send("Ready", root.id);
  const message = { workspace: "acme", type: "chat.message", id: root.id };
  assert.deepEqual(await project(message), { allow: ["space:" + conversation], labels: [] });
  const resolve = (user: string) => threads!.resolve("acme", [root.id, reply.id], as(user));
  const placed = await resolve("grace");
  assert.deepEqual([...placed.keys()], [root.id]);
  assert.deepEqual(placed.get(root.id), { owner: "", parents: [conversation], boundary: { id: conversation, role: "commenter" } });
  assert.equal((await resolve("bob")).size, 0);
  const member = (await setup.repository.member("acme", conversation, "grace"))!;
  await setup.repository.putMember({ ...member, firstPosition: reply.position });
  assert.equal((await resolve("grace")).size, 0);
  await setup.call("chat.message.remove", { conversation, message: root.id }, as("ada"));
  assert.equal(await project(message), undefined);
  assert.equal((await resolve("ada")).size, 0);
});

for (const change of ["left the room", "left the organization", "became a guest", "encrypted", "removed", "edited"] as const) {
  test(`a Flow reading a Chat message rechecks its source after Matrix returns: ${change}`, async (t) => {
    const setup = chatFor(homeserver.url);
    const room = await space(setup, ["grace"]);
    const message = await setup.call<ChatMessage>("chat.message.send", { conversation: room.id, text: "Initial quote" }, as("ada"));
    const input = { conversation: room.id, message: message.id };
    const flow = { ...as("grace"), channel: "automation" as const };
    const read = setup.provider.read.bind(setup.provider);
    let captured!: () => void, release!: () => void;
    const atProvider = new Promise<void>(resolve => { captured = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    let gating = true;
    let reads = 0;
    t.mock.method(setup.provider, "read", async (...args: Parameters<typeof read>) => {
      const content = await read(...args);
      if (gating) {
        reads++;
        captured();
        await released;
      }
      return content;
    });
    const reading = setup.call<ChatMessage>("chat.message.get", input, flow);
    await atProvider;
    try {
      // Allow the concurrent writer's ordinary reads to complete on the same homeserver.
      gating = false;
      if (change === "left the room") await setup.call("chat.member.remove", { conversation: room.id, user: "grace" }, as("ada"));
      if (change === "left the organization") setup.roles.delete("grace");
      if (change === "became a guest") setup.roles.set("grace", "guest");
      if (change === "encrypted") {
        const current = await setup.repository.conversation("acme", room.id);
        assert.ok(current);
        await setup.repository.atomically("acme", store => store.putConversation({ ...current, encrypted: true }));
      }
      if (change === "removed") await setup.call("chat.message.remove", input, as("ada"));
      if (change === "edited") await setup.call("chat.message.edit", { ...input, text: "Updated terms" }, as("ada"));
    } finally {
      gating = true;
      release();
    }
    const code = await refusal(reading);
    if (change === "edited") assert.equal(code, "unavailable");
    else assert.ok(code === "not_found" || code === "forbidden", code);
    assert.equal(reads, 1);
    if (change === "edited") {
      assert.equal((await setup.call<ChatMessage>("chat.message.get", input, flow)).text, "Updated terms");
    }
  });
}

test("conversation previews fetch the first 50 profiles and the active last sender while checking every role", async () => {
  const setup = chatFor(homeserver.url);
  const room = await space(setup, ["grace"]);
  await setup.call("chat.message.send", { conversation: room.id, text: "last from Grace" }, as("grace"));
  const grace = await setup.repository.member("acme", room.id, "grace");
  assert.ok(grace);
  const ids = Array.from({ length: 60 }, (_, i) => `user-${String(i).padStart(2, "0")}`);
  for (const user of ids.toReversed()) {
    setup.roles.set(user, "member");
    await setup.repository.putMember({ ...grace, user, addedAt: 1 });
  }
  setup.roles.delete(ids[0]!);
  const fetched: string[][] = [];
  const profiles = setup.memberships.people.bind(setup.memberships);
  setup.memberships.people = (workspace, users) => {
    fetched.push([...users]);
    return profiles(workspace, users);
  };
  const view = await setup.call<ConversationView>("chat.conversation.get", { conversation: room.id }, as("ada"));
  assert.equal(view.memberCount, 61);
  assert.deepEqual(view.people.map(person => person.id), ["ada", ...ids.slice(1, 50)]);
  assert.equal(view.last?.sender.name, "Grace Hopper");
  assert.deepEqual(fetched, [["ada", ...ids.slice(1, 50), "grace"]]);
});

test("CHAT-005: session revocation can be retried after membership removal without repeating its event", async () => {
  const setup = chatFor(homeserver.url);
  const room = await space(setup, ["grace"]);
  const revoke = setup.provider.revoke.bind(setup.provider);
  setup.provider.revoke = async () => { throw new WorkspaceError("unavailable", "Homeserver unavailable."); };
  await assert.rejects(setup.chat.forget("acme", "grace", "membership"), /Homeserver unavailable/);
  assert.equal((await setup.repository.member("acme", room.id, "grace"))?.state, "removed");
  assert.equal(await refusal(setup.call("chat.message.send", { conversation: room.id, text: "After removal" }, as("grace"))), "not_found");
  setup.provider.revoke = revoke;
  await setup.chat.forget("acme", "grace", "membership");
  assert.equal(setup.of("chat.member.removed").length, 1);
  await chatFor("").provider.revoke("acme", "grace");
});

test("CHAT-032: guest eligibility is read only for recipients with a current guest role", async () => {
  const setup = chatFor(homeserver.url);
  let allowed = true;
  let reads = 0;
  Object.defineProperty(setup.settingsValues, "chat.guests.allowed", { get() { reads++; return allowed; } });
  Object.defineProperty(setup.settingsValues, "chat.guests.whoMayAdd", { get() { assert.fail("Invitation rules are unrelated to recipient eligibility"); } });
  const roles = (users: string[]) => setup.chat.rolesOf("acme", users);
  assert.deepEqual(await roles(["grace", "unknown"]), new Map([["grace", "member"]]));
  assert.equal(reads, 0);
  assert.deepEqual(await roles(["grace", "hedy"]), new Map([["grace", "member"], ["hedy", "guest"]]));
  allowed = false;
  assert.deepEqual(await roles(["grace", "hedy"]), new Map([["grace", "member"]]));
  assert.equal(reads, 2);
});

test("CHAT-032: one mention in a space checks only the recipient's pause", async () => {
  const setup = chatFor(homeserver.url);
  const room = await space(setup, ["grace", "bob", "mei", "lee"]);
  const lookups: string[] = [];
  const atomically = setup.repository.atomically.bind(setup.repository);
  setup.repository.atomically = (organization, change) => atomically(organization, (store) => change({
    ...store,
    async addNotifications(workspace, entries) {
      lookups.push(...entries.map(entry => entry.user));
      return store.addNotifications(workspace, entries);
    },
  }));
  const mention = { ref: personRef("grace", room.id), start: 0, length: 6 };
  const draft = { conversation: room.id, text: "@Grace hello", mentions: [mention] };
  assert.deepEqual(room.mentionableConnectors, []);
  const sent = await setup.call<ChatMessage>("chat.message.send", draft, as("ada"));
  const placed = { ref: { ...mention.ref, anchor: { kind: "message", id: sent.id } }, start: 0, length: "@Grace Hopper".length };
  assert.deepEqual(sent.mentions, [placed]);
  assert.equal(sent.text, "@Grace Hopper hello");
  assert.equal(sent.sender.kind, "person");
  const read = await setup.call<ChatMessage>("chat.message.get", { conversation: room.id, message: sent.id }, as("grace"));
  assert.deepEqual(read.mentions, [placed]);
  assert.equal(await refusal(setup.call("chat.message.send", { ...draft, mentions: [{ ...mention, ref: { ...mention.ref, kind: "connector" } }] }, as("ada"))), "invalid_input");
  assert.deepEqual(lookups, ["grace"]);
  assert.deepEqual(setup.of("chat.notification.created").map((event) => event.subject), ["grace"]);
});

test("MN1: an edit that no longer names someone publishes the mention's removal, for that person and that message alone", async () => {
  const setup = chatFor(homeserver.url);
  const room = await space(setup, ["grace", "bob"]);
  const sent = await setup.call<ChatMessage>("chat.message.send", {
    conversation: room.id, text: "@Grace @Bob hello", mentions: [{ ref: personRef("grace", room.id), start: 0, length: 6 }, { ref: personRef("bob", room.id), start: 7, length: 4 }],
  }, as("ada"));
  assert.deepEqual(setup.of("chat.mention.created").map((event) => (event.data as { mention: { id: string } }).mention.id).sort(), ["bob", "grace"]);
  assert.deepEqual(setup.of("chat.mention.removed"), []);
  // Ada takes Bob's name out; Grace's stays picked.
  await setup.call("chat.message.edit", { conversation: room.id, message: sent.id, text: "@Grace hello", mentions: [{ ref: personRef("grace", room.id), start: 0, length: 6 }] }, as("ada"));
  assert.deepEqual(setup.of("chat.mention.removed").map((event) => [event.subject, event.data]), [[room.id, {
    mention: { kind: "person", id: "bob", resource: { workspace: "acme", type: "chat.conversation", id: room.id }, anchor: { kind: "message", id: sent.id } },
  }]]);
  // An edit that changes no name publishes nothing more.
  await setup.call("chat.message.edit", { conversation: room.id, message: sent.id, text: "@Grace hello again", mentions: [{ ref: personRef("grace", room.id), start: 0, length: 6 }] }, as("ada"));
  assert.equal(setup.of("chat.mention.removed").length, 1);
});

test("MN1: a block leaves the public mention delay unchanged and suppresses only the private alert", async () => {
  const setup = chatFor(homeserver.url, {}, { mentionDelaySeconds: 5 });
  const room = await space(setup, ["grace", "bob"]);
  const direct = await setup.call<ConversationView>("chat.conversation.create", { kind: "direct", people: ["ada"] }, as("grace"));
  await setup.call("chat.preference.update", { conversation: direct.id, blocked: true }, as("grace"));
  const sent = await setup.call<ChatMessage>("chat.message.send", {
    conversation: room.id, text: "@Grace hello", mentions: [{ ref: personRef("grace", room.id), start: 0, length: 6 }],
  }, as("ada"));
  assert.deepEqual(setup.of("chat.alert.requested").map(event => (event.data as { person: string }).person), ["grace"]);
  assert.deepEqual(await setup.call("chat.mention.list", {}, as("grace")), []);
  await setup.repository.atomically("acme", store => raiseMentionAlert(store, { events: setup.events, now: Date.now }, systemContext("acme"), sent.id, "grace"));
  assert.equal(setup.of("chat.notification.created").length, 0);
});

test("MN1: where mentions are held, the message is delivered at once and only the mention's own alert waits, for a name and for everyone", async () => {
  const setup = chatFor(homeserver.url, {}, { mentionDelaySeconds: 5 });
  const room = await space(setup, ["grace", "bob"]);
  // Bob hears of every message in the space; Grace of mentions only, as a space is by default.
  await setup.call("chat.preference.update", { conversation: room.id, notify: "all" }, as("bob"));
  const unread = (who: string) => setup.call<{ conversations: number; mentions: number }>("chat.unread.get", {}, as(who));
  const mentioning = async (who: string) => (await setup.call<ChatMessage[]>("chat.mention.list", {}, as(who))).map((entry) => entry.id);
  const told = () => setup.of("chat.notification.created").map((event) => [event.subject, (event.data as { reason: string }).reason]);
  const sent = await setup.call<ChatMessage>("chat.message.send", {
    conversation: room.id, text: "@Grace @Bob hello", mentions: [{ ref: personRef("grace", room.id), start: 0, length: 6 }, { ref: personRef("bob", room.id), start: 7, length: 4 }],
  }, as("ada"));
  // At once: the message is unread for both, Bob is told of it as of any message, Grace of nothing; nobody's mention count moves.
  assert.deepEqual(told(), [["bob", "all"]]);
  assert.deepEqual(setup.of("chat.alert.requested").map((event) => [(event.data as { person: string }).person, (event.data as { message: string }).message]).sort(), [["bob", sent.id], ["grace", sent.id]]);
  assert.deepEqual([await unread("grace"), await unread("bob")].map((entry) => [entry.conversations, entry.mentions]), [[1, 0], [1, 0]]);
  assert.deepEqual([await mentioning("grace"), await mentioning("bob")], [[], []]);
  // The delay ends for Grace: the notifications module says she was told, and Chat raises what marks the mention.
  const raise = (who: string, message: string) => setup.repository.atomically("acme", (store) => raiseMentionAlert(store, { events: setup.events, now: Date.now }, systemContext("acme"), message, who));
  assert.equal(await raise("grace", sent.id), true);
  assert.deepEqual(told(), [["bob", "all"], ["grace", "mention"]]);
  assert.deepEqual([(await unread("grace")).mentions, await mentioning("grace")], [1, [sent.id]]);
  // Raised once; and for Bob, whose mention was undone, never: his row stays held, and the message stays an ordinary unread.
  assert.equal(await raise("grace", sent.id), false);
  assert.deepEqual([(await unread("bob")).mentions, await mentioning("bob")], [0, []]);

  // Everyone: each member's alert is asked for apart, and taking "everyone" out again publishes the removal for each.
  const all = await setup.call<ChatMessage>("chat.message.send", { conversation: room.id, text: "@all hello", everyone: true }, as("ada"));
  assert.deepEqual(setup.of("chat.alert.requested").filter((event) => (event.data as { message: string }).message === all.id).map((event) => (event.data as { person: string }).person).sort(), ["bob", "grace"]);
  assert.deepEqual((await unread("grace")).mentions, 1);
  await setup.call("chat.message.edit", { conversation: room.id, message: all.id, text: "hello", everyone: false }, as("ada"));
  assert.deepEqual(setup.of("chat.mention.removed").map((event) => [(event.data as { mention: { id: string; anchor: { id: string } } }).mention.id, (event.data as { mention: { anchor: { id: string } } }).mention.anchor.id]).sort(),
    [["bob", all.id], ["grace", all.id]]);
  // Told all the same, as when the edit is handled after the delay ended: the message no longer names her, nothing is raised.
  assert.equal(await raise("grace", all.id), false);
  assert.equal((await unread("grace")).mentions, 1);
});

test("MN1: following a thread because one is named, and the marks of one told of nothing, wait with the mention", async () => {
  const setup = chatFor(homeserver.url, {}, { mentionDelaySeconds: 5 });
  const room = await space(setup, ["grace", "bob", "mei", "lee"]);
  // Grace and Bob hear of mentions only; Mei muted the space; Lee paused every notification.
  await setup.call("chat.preference.update", { conversation: room.id, muted: true }, as("mei"));
  await setup.call("chat.preference.update", { pausedUntil: Date.now() + 3_600_000 }, as("lee"));
  const root = await setup.call<ChatMessage>("chat.message.send", { conversation: room.id, text: "the plan" }, as("ada"));
  // Bob replied in the thread before, so he follows it.
  await setup.call("chat.message.send", { conversation: room.id, thread: root.id, text: "noted" }, as("bob"));
  const named = ["grace", "bob", "mei", "lee"];
  const reply = await setup.call<ChatMessage>("chat.message.send", {
    conversation: room.id, thread: root.id, text: "@Grace @Bob @Mei @Lee see this",
    mentions: [[0, 6], [7, 4], [12, 4], [17, 4]].map(([start, length], index) => ({ ref: personRef(named[index], room.id), start, length })),
  }, as("ada"));
  const told = () => setup.of("chat.notification.created").filter((event) => (event.data as { message: string }).message === reply.id)
    .map((event) => [event.subject, (event.data as { reason: string }).reason]);
  const follows = async (who: string) => (await setup.repository.follows("acme", who, room.id)).filter((follow) => follow.thread === root.id && follow.following).length;
  const counts = async (who: string) => (await setup.call<{ mentions: number }>("chat.unread.get", {}, as(who))).mentions;
  const awaiting = async (who: string) => (await setup.call<ChatMessage[]>("chat.thread.list", { filter: "awaitingReply" }, as(who))).length;
  // At once: Bob, who followed the thread before, is told of the reply as a follower; Grace of nothing, and she does
  // not follow the thread yet. Nobody's mention is marked, and an alert is asked for each of the four alike: the event,
  // which every member reads, says nothing of who muted the space or paused notifications.
  assert.deepEqual(told(), [["bob", "thread"]]);
  assert.deepEqual([await follows("grace"), await follows("bob"), await follows("mei")], [0, 1, 0]);
  assert.deepEqual(await Promise.all(named.map(counts)), [0, 0, 0, 0]);
  assert.deepEqual([await awaiting("grace"), await awaiting("mei")], [0, 0]);
  assert.deepEqual(setup.of("chat.alert.requested").filter((event) => (event.data as { message: string }).message === reply.id)
    .map((event) => [(event.data as { person: string }).person, Object.keys(event.data as object).sort().join(",")]).sort(),
  named.map((person) => [person, "conversation,message,person,thread"]).sort());
  // The delay ends for Grace and Mei; Lee's mention was undone, so hers is never raised.
  const raise = (who: string) => setup.repository.atomically("acme", (store) => raiseMentionAlert(store, { events: setup.events, now: Date.now }, systemContext("acme"), reply.id, who));
  assert.deepEqual([await raise("grace"), await raise("mei")], [true, true]);
  // Grace follows the thread now and is told of the mention; Mei has the marks and, muted, no notification.
  assert.deepEqual(told(), [["bob", "thread"], ["grace", "mention"]]);
  assert.deepEqual([await follows("grace"), await follows("mei"), await follows("lee")], [1, 1, 0]);
  assert.deepEqual([await counts("grace"), await counts("mei"), await counts("lee")], [1, 1, 0]);
  assert.deepEqual([await awaiting("mei"), await awaiting("lee")], [0, 0]);
  // Whether an alert tells anything is Chat's to answer on the server when the delay ends (MENTION_ALERTS), by each
  // member's own choices as they are then: the muted and the paused are told nothing, until they change their minds.
  const place = { resource: { type: "chat.conversation", id: room.id }, anchor: { kind: "message", id: reply.id } };
  const tells = (who: string) => alertTells(setup.repository, Date.now, "acme", who, place);
  assert.deepEqual(await Promise.all(named.map(tells)), [true, true, false, false]);
  await setup.call("chat.preference.update", { conversation: room.id, muted: false }, as("mei"));
  assert.equal(await tells("mei"), true);
  // Nothing for whoever the message does not name, and nothing to hold back of a place that is not a message of Chat.
  assert.equal(await tells("ada"), false);
  assert.equal(await alertTells(setup.repository, Date.now, "acme", "mei", { resource: { type: "drive.file", id: "f1" } }), true);
});

test("MN1: without a delay a mention alerts with the message, as before", async () => {
  const setup = chatFor(homeserver.url);
  const room = await space(setup, ["grace"]);
  const sent = await setup.call<ChatMessage>("chat.message.send", { conversation: room.id, text: "@Grace hello", mentions: [{ ref: personRef("grace", room.id), start: 0, length: 6 }] }, as("ada"));
  assert.deepEqual(setup.of("chat.notification.created").map((event) => [event.subject, (event.data as { reason: string }).reason]), [["grace", "mention"]]);
  assert.deepEqual(setup.of("chat.alert.requested"), []);
  assert.equal((await setup.call<{ mentions: number }>("chat.unread.get", {}, as("grace"))).mentions, 1);
  assert.deepEqual((await setup.call<ChatMessage[]>("chat.mention.list", {}, as("grace"))).map((entry) => entry.id), [sent.id]);
});

test("PEO-004: group and agent references resolve for the reader and keep their UTF-16 ranges after a rename", async () => {
  const setup = chatFor(homeserver.url);
  const room = await space(setup, ["grace"]);
  const group = { kind: "group", id: "team", name: "Team" };
  const agent = { kind: "agent", id: "assistant", name: "Assistant" };
  setup.registry.register([{ definition: peopleCapabilities.get, async run(input) {
    const { ids } = input as { ids: string[] };
    return { people: [group, agent].filter(entry => ids.includes(entry.id)) };
  } }]);
  const resource = { workspace: "acme", type: "chat.conversation", id: room.id };
  const sent = await setup.call<ChatMessage>("chat.message.send", { conversation: room.id, text: "@A @B @C", mentions: [
    { ref: { kind: "group", id: group.id, resource }, start: 0, length: 2 },
    { ref: { kind: "agent", id: agent.id, resource }, start: 3, length: 2 },
    { ref: { kind: "group", id: group.id, resource }, start: 6, length: 2 },
  ] }, as("ada"));
  assert.equal(sent.text, "@Team @Assistant @Team");
  group.name = "New \u{1F4CA} team";
  const read = await setup.call<ChatMessage>("chat.message.get", { conversation: room.id, message: sent.id }, as("grace"));
  assert.equal(read.text, "@New \u{1F4CA} team @Assistant @New \u{1F4CA} team");
  assert.deepEqual(read.mentions.map(({ start, length }) => read.text.slice(start, start + length)), ["@New \u{1F4CA} team", "@Assistant", "@New \u{1F4CA} team"]);
  assert.equal(setup.of("chat.mention.created").length, 2);
});

test("CHAT-032: a space checks only candidate roles and retries once when someone opts into All mid-send", async () => {
  const setup = chatFor(homeserver.url);
  const room = await space(setup, ["grace", "bob", "mei"]);
  const repo = setup.repository;
  const snapshot = repo.activeMemberIds.bind(repo);
  let fullSnapshots = 0;
  repo.activeMemberIds = (...args) => { fullSnapshots++; return snapshot(...args); };
  const send = (text: string) => setup.call("chat.message.send", {
    conversation: room.id, text: "@Grace " + text, mentions: [{ ref: personRef("grace", room.id), start: 0, length: 6 }],
  }, as("ada"));
  await send("one");
  assert.equal(fullSnapshots, 0);
  const inspect = repo.projectionMembers.bind(repo);
  repo.projectionMembers = async (...args) => {
    const candidates = await inspect(...args);
    repo.projectionMembers = inspect;
    const bob = await repo.member("acme", room.id, "bob");
    assert.ok(bob);
    await repo.putMember({ ...bob, notify: "all" });
    return candidates;
  };
  await send("two");
  assert.equal(fullSnapshots, 1);
  assert.equal(setup.of("chat.message.created").length, 2);
  assert.deepEqual(setup.of("chat.notification.created").map(entry => entry.subject).sort(), ["bob", "grace", "grace"]);
});

test("CAT-01: two members exchange messages in a thread, and each reads the other's in order", async () => {
  const setup = chatFor(homeserver.url);
  const { call } = setup;
  const room = await space(setup, ["grace"]);
  const root = await call<ChatMessage>("chat.message.send", { conversation: room.id, text: "Q3 numbers?" }, as("ada"));
  for (let index = 0; index < 6; index++) {
    await call("chat.message.send", { conversation: room.id, thread: root.id, text: `reply ${index}` }, as(index % 2 ? "ada" : "grace"));
  }
  for (const reader of ["ada", "grace"]) {
    const thread = await call<Page>("chat.message.list", { conversation: room.id, thread: root.id }, as(reader));
    assert.deepEqual(thread.messages.map((message) => message.text), ["reply 0", "reply 1", "reply 2", "reply 3", "reply 4", "reply 5"]);
    assert.equal(thread.root?.id, root.id);
  }
  const timeline = await call<Page>("chat.message.list", { conversation: room.id }, as("grace"));
  const shown = timeline.messages.find((message) => message.id === root.id)!;
  assert.deepEqual([shown.replies?.replies, shown.replies?.repliers.map((person) => person.id)], [6, ["ada", "grace"]]);
  // Each reply was told as it was written, to the conversation's readers (K2).
  assert.equal(setup.of("chat.message.created").length, 7);
});

test("CAT-02, CAT-13 and CAT-14: the main timeline and each thread are read apart, on every device", async () => {
  const setup = chatFor(homeserver.url);
  const { call } = setup;
  const room = await space(setup, ["grace"]);
  const first = await call<ChatMessage>("chat.message.send", { conversation: room.id, text: "first topic" }, as("ada"));
  const second = await call<ChatMessage>("chat.message.send", { conversation: room.id, text: "second topic" }, as("ada"));
  // Grace follows both threads by replying, then Ada answers in each.
  await call("chat.message.send", { conversation: room.id, thread: first.id, text: "me too" }, as("grace"));
  await call("chat.message.send", { conversation: room.id, thread: second.id, text: "me too" }, as("grace"));
  await call("chat.message.send", { conversation: room.id, thread: first.id, text: "answer one" }, as("ada"));
  await call("chat.message.send", { conversation: room.id, thread: second.id, text: "answer two" }, as("ada"));
  await call("chat.message.send", { conversation: room.id, text: "plain news" }, as("ada"));
  const view = async () => (await call<ConversationView[]>("chat.conversation.list", {}, as("grace"))).find((entry) => entry.id === room.id)!;
  // Grace replied in the threads, which leaves the main timeline unread for her: three topics.
  assert.deepEqual([(await view()).unread, (await view()).threadUnread], [3, 2]);
  // Reading the main timeline on a phone leaves both threads unread on the laptop too (CAT-02, CAT-14).
  await call("chat.read.mark", { conversation: room.id }, { ...as("grace"), requestId: "phone" });
  assert.deepEqual([(await view()).unread, (await view()).threadUnread], [0, 2]);
  assert.deepEqual(await call("chat.unread.get", {}, as("grace")), { conversations: 1, mentions: 0, threads: 2 });
  // Opening one thread leaves the other unread, and the thread badge stays (CAT-13).
  await call("chat.read.mark", { conversation: room.id, thread: first.id }, as("grace"));
  assert.equal((await view()).threadUnread, 1);
  const page = await call<Page>("chat.message.list", { conversation: room.id }, as("grace"));
  assert.deepEqual(page.messages.filter((message) => message.replies?.replies).map((message) => [message.text, message.replies!.unread]), [["first topic", 0], ["second topic", 1]]);
  assert.equal(setup.of("chat.read.changed").length, 2);
});

test("CAT-03: a member removed from a room reads nothing more and is told nothing more", async () => {
  const setup = chatFor(homeserver.url);
  const { call } = setup;
  const room = await space(setup, ["grace", "bob"]);
  await call("chat.message.send", { conversation: room.id, text: "before" }, as("ada"));
  const started = Date.now();
  await call("chat.member.remove", { conversation: room.id, user: "bob" }, as("ada"));
  await call("chat.message.send", { conversation: room.id, text: "after <@bob>" }, as("ada"));
  assert.ok(Date.now() - started < 5000);
  assert.equal(await refusal(call("chat.message.list", { conversation: room.id }, as("bob"))), "not_found");
  assert.ok(!(await call<ConversationView[]>("chat.conversation.list", {}, as("bob"))).some((entry) => entry.id === room.id));
  assert.equal(setup.of("chat.notification.created").filter((event) => event.subject === "bob").length, 0);
  assert.deepEqual(setup.of("chat.membership.changed").filter((event) => event.subject === "bob").map((event) => (event.data as { member: boolean }).member), [true, false]);
  // A non-member mention is text and no reference (CHAT-011).
  const sent = await call<ChatMessage>("chat.message.send", { conversation: room.id, text: "@Bob Kahn hi", mentions: [{ ref: personRef("bob", room.id), start: 0, length: 9 }] }, as("ada"));
  assert.deepEqual(sent.mentions, []);
});

test("CAT-04: a message sent twice with the same id, as after going offline, arrives once", async () => {
  const setup = chatFor(homeserver.url);
  const room = await setup.call<ConversationView>("chat.conversation.create", { kind: "direct", people: ["grace"] }, as("ada"));
  const id = "offline-0001-ada";
  const queued = { conversation: room.id, text: "sent while offline", id, expectedUser: "ada", expectedWorkspace: "acme" };
  assert.equal(await refusal(setup.call("chat.message.send", queued, as("grace"))), "precondition_failed");
  assert.equal(await refusal(setup.call("chat.message.send", queued, as("ada", "other"))), "precondition_failed");
  const first = await setup.call<ChatMessage>("chat.message.send", queued, as("ada"));
  const second = await setup.call<ChatMessage>("chat.message.send", { conversation: room.id, text: "sent while offline", id }, as("ada"));
  assert.equal(first.id, second.id);
  const page = await setup.call<Page>("chat.message.list", { conversation: room.id }, as("grace"));
  assert.deepEqual(page.messages.map((message) => message.text), ["sent while offline"]);
  // The same direct message is found again rather than made twice.
  assert.equal((await setup.call<ConversationView>("chat.conversation.create", { kind: "direct", people: ["ada"] }, as("grace"))).id, room.id);
});

test("CAT-05: a stale consumer cannot overwrite another node's newer stream token", async t => {
  const setup = chatFor(homeserver.url);
  await setup.repository.putStream("acme", "starting", 1);
  t.mock.method(setup.provider, "sync", async () => {
    await setup.repository.putStream("acme", "newer", 2);
    return { events: [], next: "stale" };
  });
  assert.equal(await setup.consumer.round("acme"), 0);
  assert.equal(await setup.repository.stream("acme"), "newer");
});

test("CAT-05: what the provider tells is handled once, across a restart of the reading", async () => {
  const setup = chatFor(homeserver.url);
  const room = await space(setup, ["grace"]);
  await setup.consumer.round("acme");
  // A message reaches the homeserver without the service recording it, as when the process stops in between.
  const stored = await setup.repository.conversation("acme", room.id);
  await setup.provider.send("acme", stored!.room!, "ada", { id: "from-elsewhere-1", text: "@Grace Hopper see this", mentions: [{ ref: personRef("grace", room.id), start: 0, length: 13 }], everyone: false, files: [] }, "elsewhere-1");
  const before = setup.of("chat.notification.created").length;
  assert.equal(await setup.consumer.round("acme"), 1);
  // A second reader started anew, from the same kept place, finds nothing more to do: one record, one notification.
  const { startConsumer } = await import("./consumer.ts");
  const again = startConsumer({ repository: setup.repository, provider: setup.provider, roles: setup.chat.rolesOf, run: false, log: () => {} });
  assert.equal(await again.round("acme"), 0);
  assert.equal(setup.of("chat.notification.created").length, before + 1);
  assert.equal((await setup.repository.message("acme", "from-elsewhere-1"))?.mentions[0], "grace");
});

test("CAT-06: people added with no history, the last 20 messages and all of it read exactly that", async () => {
  const setup = chatFor(homeserver.url);
  const { call } = setup;
  const room = await space(setup, ["grace"]);
  for (let index = 0; index < 25; index++) await call("chat.message.send", { conversation: room.id, text: `history ${index}` }, as("ada"));
  await call("chat.member.add", { conversation: room.id, people: ["bob"], history: { mode: "none" } }, as("ada"));
  await call("chat.member.add", { conversation: room.id, people: ["mei"], history: { mode: "last", count: 20 } }, as("ada"));
  await call("chat.member.add", { conversation: room.id, people: ["lee"], history: { mode: "all" } }, as("ada"));
  await call("chat.message.send", { conversation: room.id, text: "after joins" }, as("ada"));
  const read = async (who: string) => (await call<Page>("chat.message.list", { conversation: room.id, limit: 200 }, as(who))).messages.filter((message) => !message.notice).map((message) => message.text);
  assert.deepEqual(await read("bob"), ["after joins"]);
  assert.equal((await read("mei")).length, 21);
  assert.equal((await read("mei"))[0], "history 5");
  assert.equal((await read("lee")).length, 26);
  // Asking for an earlier message by id gives nothing either.
  const earliest = (await call<Page>("chat.message.list", { conversation: room.id, limit: 200 }, as("lee"))).messages.find((message) => message.text === "history 0")!;
  assert.equal(await refusal(call("chat.message.get", { conversation: room.id, message: earliest.id }, as("mei"))), "not_found");
  // The conversation shows what each was given.
  const notices = (await call<Page>("chat.message.list", { conversation: room.id, limit: 200 }, as("ada"))).messages.flatMap((message) => message.notice?.kind === "added" ? [message.notice] : []);
  assert.deepEqual(notices.map((notice) => notice.kind === "added" && [notice.people, notice.history]), [[["bob"], { mode: "none" }], [["mei"], { mode: "last", count: 20 }], [["lee"], { mode: "all" }]]);
});

test("CHAT-032: Do not disturb applies to all chats until expiry and leaves muted conversations quiet", async () => {
  let now = Date.now();
  const setup = chatFor(homeserver.url, {}, { now: () => now });
  const grace = as("grace");
  const status = await setup.call<{ notificationPauseMinutes: number[] }>("chat.status.get", {}, grace);
  assert.deepEqual(status.notificationPauseMinutes, [30, 60, 120, 240, 480, 1440]);
  const room = await space(setup, ["grace"]);
  const dm = await setup.call<ConversationView>("chat.conversation.create", { kind: "direct", people: ["grace"] }, as("ada"));
  const preferences = (input: object) => setup.call<{ pausedUntil: number | null }>("chat.preference.update", input, grace);
  const alerts = () => setup.of("chat.notification.created").filter(event => event.subject === "grace")
    .map(event => (event.data as { conversation: string }).conversation);
  const send = (conversation: string) => setup.call("chat.message.send", { conversation, text: "hello" }, as("ada"));
  await preferences({ conversation: room.id, notify: "all" });
  const until = now + 60_000;
  assert.equal((await preferences({ pausedUntil: until })).pausedUntil, until);
  await send(dm.id);
  await send(room.id);
  assert.deepEqual(alerts(), []);
  await preferences({ conversation: room.id, muted: true });
  now = until;
  assert.equal((await preferences({})).pausedUntil, null);
  await send(dm.id);
  await send(room.id);
  assert.deepEqual(alerts(), [dm.id]);
  await preferences({ conversation: room.id, muted: false });
  await send(room.id);
  assert.deepEqual(alerts(), [dm.id, room.id]);
});

test("a conversation pause suppresses only its alerts until the deadline and preserves the notification level", async () => {
  let now = Date.now();
  const setup = chatFor(homeserver.url, { "chat.notificationPauseMinutes": ["15", "90", "15", "invalid"] }, { now: () => now });
  const { call } = setup;
  const status = await call<{ notificationPauseMinutes: number[] }>("chat.status.get", {}, as("grace"));
  assert.deepEqual(status.notificationPauseMinutes, [15, 90]);
  const room = await space(setup, ["grace", "bob"]);
  const dm = await call<ConversationView>("chat.conversation.create", { kind: "direct", people: ["grace"] }, as("ada"));
  const grace = as("grace");
  const view = () => call<ConversationView>("chat.conversation.get", { conversation: room.id }, grace);
  const send = (conversation: string) => call("chat.message.send", { conversation, text: "hello" }, as("ada"));
  const alerts = () => setup.of("chat.notification.created").filter(event => event.subject === "grace").map(event => (event.data as { conversation: string }).conversation);
  const until = now + 60_000;
  await call("chat.preference.update", { conversation: room.id, notify: "all", conversationPausedUntil: until }, grace);
  assert.equal((await view()).conversationPausedUntil, until);
  await send(room.id);
  await send(dm.id);
  now = until - 1;
  await send(room.id);
  assert.deepEqual(alerts(), [dm.id]);
  now = until;
  assert.equal((await view()).conversationPausedUntil, undefined);
  assert.equal((await view()).notify, "all");
  await send(room.id);
  assert.deepEqual(alerts(), [dm.id, room.id]);
  await call("chat.preference.update", { conversation: room.id, conversationPausedUntil: now + 60_000 }, grace);
  await call("chat.preference.update", { conversation: room.id, conversationPausedUntil: null }, grace);
  await send(room.id);
  assert.deepEqual(alerts(), [dm.id, room.id, room.id]);
});

test("CAT-22 and CAT-24: direct messages, mentions and followed replies notify by the person's settings; plain space messages only mark unread", async () => {
  const setup = chatFor(homeserver.url);
  const { call } = setup;
  const direct = await call<ConversationView>("chat.conversation.create", { kind: "direct", people: ["grace"] }, as("ada"));
  const room = await space(setup, ["grace", "bob"]);
  const told = () => setup.of("chat.notification.created").filter((event) => event.subject === "grace").map((event) => (event.data as { reason: string }).reason);
  await call("chat.message.send", { conversation: direct.id, text: "hi" }, as("ada"));
  await call("chat.message.send", { conversation: room.id, text: "@Grace Hopper look", mentions: [{ ref: personRef("grace", room.id), start: 0, length: 13 }] }, as("ada"));
  const root = await call<ChatMessage>("chat.message.send", { conversation: room.id, text: "topic" }, as("grace"));
  await call("chat.message.send", { conversation: room.id, thread: root.id, text: "reply" }, as("bob"));
  await call("chat.message.send", { conversation: room.id, text: "plain" }, as("bob"));
  assert.deepEqual(told(), ["direct", "mention", "thread"]);
  // None: nothing notifies, and a mention is still marked (CAT-24).
  await call("chat.preference.update", { conversation: room.id, notify: "none" }, as("grace"));
  await call("chat.message.send", { conversation: room.id, text: "@Grace Hopper again", mentions: [{ ref: personRef("grace", room.id), start: 0, length: 13 }] }, as("ada"));
  assert.equal(told().length, 3);
  assert.ok((await call<ConversationView>("chat.conversation.get", { conversation: room.id }, as("grace"))).mentions >= 1);
  // A pause holds everything back until it ends.
  await call("chat.preference.update", { conversation: room.id, notify: "all" }, as("grace"));
  await call("chat.preference.update", { pausedUntil: Date.now() + 60_000 }, as("grace"));
  await call("chat.message.send", { conversation: direct.id, text: "while paused" }, as("ada"));
  assert.equal(told().length, 3);
  await call("chat.preference.update", { pausedUntil: null }, as("grace"));
  await call("chat.message.send", { conversation: room.id, text: "with All" }, as("bob"));
  assert.deepEqual(told().slice(3), ["all"]);
  const listed = await call<{ id: string; reason: string }[]>("chat.notification.list", {}, as("grace"));
  assert.equal(listed.length, 4);
  // CAT-23: one that can no longer be opened says so, and nothing more.
  await call("chat.member.remove", { conversation: room.id, user: "grace" }, as("ada"));
  assert.equal(await refusal(call("chat.notification.get", { notification: listed[0].id }, as("grace"))), "not_found");
});

test("CAT-25: an edited and a removed message, a thread under a removed root, and paging back", async () => {
  const setup = chatFor(homeserver.url, { "chat.messages.perMinute": 1000 });
  const { call } = setup;
  const room = await space(setup, ["grace"]);
  const root = await call<ChatMessage>("chat.message.send", { conversation: room.id, text: "draft" }, as("ada"));
  await call("chat.message.send", { conversation: room.id, thread: root.id, text: "under it" }, as("grace"));
  const edited = await call<ChatMessage>("chat.message.edit", { conversation: room.id, message: root.id, text: "*final*" }, as("ada"));
  assert.deepEqual([edited.text, Boolean(edited.edited)], ["*final*", true]);
  assert.equal(await refusal(call("chat.message.edit", { conversation: room.id, message: root.id, text: "mine" }, as("grace"))), "forbidden");
  await call("chat.message.remove", { conversation: room.id, message: root.id }, as("ada"));
  const page = await call<Page>("chat.message.list", { conversation: room.id }, as("grace"));
  const shown = page.messages.find((message) => message.id === root.id)!;
  assert.deepEqual([shown.removed?.by, shown.text, shown.replies?.replies], ["author", "", 1]);
  assert.deepEqual(await call("chat.message.locate", { conversation: room.id, thread: root.id }, as("grace")), {
    conversation: "ok", thread: "ok", message: "none",
  });
  assert.deepEqual((await call<Page>("chat.message.list", { conversation: room.id, thread: root.id }, as("grace"))).messages.map((message) => message.text), ["under it"]);
  for (let index = 0; index < 120; index++) await call("chat.message.send", { conversation: room.id, text: `m${index}` }, as(index % 2 ? "ada" : "grace"));
  const pages: ChatMessage[][] = [];
  let before: number | undefined;
  for (;;) {
    const found = await call<Page>("chat.message.list", { conversation: room.id, limit: 50, ...(before ? { before } : {}) }, as("grace"));
    pages.push(found.messages);
    if (!found.older) break;
    before = found.messages[0].position;
  }
  assert.equal(pages.flat().filter((message) => /^m\d+$/.test(message.text)).length, 120);
  assert.equal(new Set(pages.flat().map((message) => message.id)).size, pages.flat().length);
  // Reactions: one per person and emoji.
  const last = (await call<Page>("chat.message.list", { conversation: room.id, limit: 1 }, as("grace"))).messages[0];
  await call("chat.reaction.add", { conversation: room.id, message: last.id, emoji: "\u{1F44D}" }, as("grace"));
  const reacted = await call<ChatMessage>("chat.reaction.add", { conversation: room.id, message: last.id, emoji: "\u{1F44D}" }, as("grace"));
  assert.deepEqual(reacted.reactions, [{ emoji: "\u{1F44D}", count: 1, mine: true, people: ["grace"] }]);
  assert.deepEqual((await call<ChatMessage>("chat.reaction.remove", { conversation: room.id, message: last.id, emoji: "\u{1F44D}" }, as("grace"))).reactions, []);
});

test("CAT-26: the organization's largest history and a locked default for guests bound what is offered", async () => {
  const setup = chatFor(homeserver.url, { "chat.history.maxCount": 50, "chat.history.guestMode": "none", "chat.history.guestLocked": true });
  const { call } = setup;
  const room = await space(setup, ["grace"], { allowsGuests: true });
  await call("chat.message.send", { conversation: room.id, text: "earlier" }, as("ada"));
  const view = await call<ConversationView>("chat.conversation.get", { conversation: room.id }, as("ada"));
  assert.deepEqual([view.history.member.maxCount, view.history.guest.offers], [50, ["none"]]);
  assert.equal(await refusal(call("chat.member.add", { conversation: room.id, people: ["bob"], history: { mode: "last", count: 51 } }, as("ada"))), "forbidden");
  await call("chat.member.add", { conversation: room.id, people: ["bob"], history: { mode: "last", count: 50 } }, as("ada"));
  assert.equal(await refusal(call("chat.member.add", { conversation: room.id, people: ["hedy"], history: { mode: "all" } }, as("ada"))), "forbidden");
  await call("chat.member.add", { conversation: room.id, people: ["hedy"] }, as("ada"));
  assert.deepEqual((await call<Page>("chat.message.list", { conversation: room.id }, as("hedy"))).messages.filter((message) => !message.notice), []);
});

test("CAT-30, CAT-31 and CAT-33: a guest in a space that allows guests, what they may not do, and guests turned off", async () => {
  const setup = chatFor(homeserver.url);
  const { call } = setup;
  assert.equal(await refusal(call("chat.conversation.create", { kind: "group", people: ["grace", "hedy"] }, as("ada"))), "forbidden");
  const closed = await space(setup, ["grace"]);
  assert.equal(await refusal(call("chat.member.add", { conversation: closed.id, people: ["hedy"] }, as("ada"))), "forbidden");
  const room = await space(setup, ["grace", "hedy"], { allowsGuests: true });
  // The guest sees the space marked External, posts and replies (CAT-30).
  const seen = await call<ConversationView>("chat.conversation.get", { conversation: room.id }, as("hedy"));
  assert.deepEqual([seen.external, seen.people.find((person) => person.id === "hedy")?.external], [true, true]);
  const posted = await call<ChatMessage>("chat.message.send", { conversation: room.id, text: "hello from outside" }, as("hedy"));
  await call("chat.message.send", { conversation: room.id, thread: posted.id, text: "a reply" }, as("hedy"));
  // Each refusal says why (CAT-31).
  assert.equal(await refusal(call("chat.member.add", { conversation: room.id, people: ["bob"] }, as("hedy"))), "forbidden");
  assert.equal(await refusal(call("chat.conversation.update", { conversation: room.id, name: "Mine" }, as("hedy"))), "forbidden");
  assert.equal(await refusal(call("chat.message.send", { conversation: room.id, text: "@all hi", everyone: true }, as("hedy"))), "forbidden");
  assert.equal(await refusal(call("chat.conversation.browse", {}, as("hedy"))), "forbidden");
  assert.deepEqual([seen.may.enableApps.allowed, !seen.may.enableApps.allowed && seen.may.enableApps.why], [false, "guest"]);
  assert.deepEqual([seen.may.startTask.allowed, !seen.may.startTask.allowed && seen.may.startTask.why], [false, "guest"]);
  // Guests cannot be turned on later, nor off while one remains.
  assert.equal(await refusal(call("chat.conversation.update", { conversation: room.id, allowsGuests: false }, as("ada"))), "conflict");
  // Turned off for the organization, the guest loses Chat at once; the members keep the conversation (CAT-33).
  setup.settingsValues["chat.guests.allowed"] = false;
  assert.equal(await refusal(call("chat.message.list", { conversation: room.id }, as("hedy"))), "forbidden");
  assert.equal(await refusal(call("chat.message.send", { conversation: room.id, text: "After guests were turned off" }, as("hedy"))), "forbidden");
  const kept = await call<ConversationView>("chat.conversation.get", { conversation: room.id }, as("grace"));
  assert.deepEqual([kept.external, kept.people.some((person) => person.id === "hedy")], [false, false]);
  assert.equal((await call<Page>("chat.message.list", { conversation: room.id }, as("grace"))).messages.some((message) => message.text === "hello from outside"), true);
});

test("CHAT-040, CHAT-155: deferred cards follow the current reader, room, timeline and history floor", async () => {
  const setup = chatFor(homeserver.url);
  const { call, drive } = setup;
  const room = await space(setup, ["grace", "bob"]);
  const other = await space(setup, ["grace"]);
  drive.add("book", "ada", "Budget.xlsx");
  const input = { conversation: room.id };
  const sent = await call<ChatMessage>("chat.message.send", { ...input, text: "Read first", files: ["book"] }, as("ada"));
  assert.equal((await call<ConversationView>("chat.conversation.get", input, as("grace"))).last?.id, sent.id);
  assert.equal((await call<ConversationView>("chat.conversation.get", { ...input, omitPreview: true }, as("grace"))).last, undefined);
  const reply = await call<ChatMessage>("chat.message.send", { ...input, thread: sent.id, files: ["book"] }, as("ada"));
  const foreign = await call<ChatMessage>("chat.message.send", { conversation: other.id, files: ["book"] }, as("ada"));
  const page = await call<Page>("chat.message.list", { ...input, deferCards: true }, as("grace"));
  const row = page.messages.find(message => message.id === sent.id)!;
  assert.equal(row.text, sent.text);
  assert.deepEqual(row.pendingCards, { files: 1, links: 0 });
  assert.deepEqual(row.files, []);
  const batch = (user: string) => call<Pick<ChatMessage, "id" | "files">[]>("chat.message.cards",
    { ...input, messages: [sent.id, reply.id, foreign.id, sent.id] }, as(user));
  assert.deepEqual(await batch("grace"), [{ id: sent.id, files: [{ id: "book", state: "restricted" }] }]);
  await call("chat.file.grant", { ...input, files: ["book"], to: "conversation", role: "viewer" }, as("ada"));
  assert.equal((await batch("grace"))[0].files[0].name, "Budget.xlsx");
  await call("chat.member.remove", { ...input, user: "bob" }, as("ada"));
  assert.equal(await refusal(batch("bob")), "not_found");
  await call("chat.conversation.clear", input, as("grace"));
  assert.deepEqual(await batch("grace"), []);
  await call("chat.message.remove", { ...input, message: sent.id }, as("ada"));
  assert.deepEqual(await batch("ada"), []);
});

test("CAT-15, CAT-16, CAT-17 and CAT-32: files are cards resolved for each reader, granted to the conversation, uploaded into the sender's Drive", async () => {
  const setup = chatFor(homeserver.url);
  const { call, drive } = setup;
  const room = await space(setup, ["grace", "bob", "hedy"], { allowsGuests: true });
  drive.add("book", "ada", "Budget.xlsx");
  // A file the sender cannot open is not sent.
  drive.add("private", "mei", "Secret");
  assert.equal(await refusal(call("chat.message.send", { conversation: room.id, files: ["private"] }, as("ada"))), "forbidden");
  const check = await call<{ external: boolean; files: { cannotOpen: { id: string }[]; canShare: boolean }[] }>("chat.file.check", { conversation: room.id, files: ["book"] }, as("ada"));
  assert.deepEqual([check.external, check.files[0].cannotOpen.map((person) => person.id), check.files[0].canShare], [true, ["bob", "grace", "hedy"], true]);
  const sent = await call<ChatMessage>("chat.message.send", { conversation: room.id, text: "the workbook", files: ["book"] }, as("ada"));
  assert.deepEqual(sent.files, [{ id: "book", state: "ok", name: "Budget.xlsx", kind: "sheet", canShare: true }]);
  // Where the file was sent is recorded on it, in Drive (OD3).
  assert.deepEqual(drive.sent, [{ file: "book", app: "chat", place: room.id, resource: "chat.conversation", name: room.name, by: "ada" }]);
  // A reader without access sees a restricted card, and nothing of its name (CAT-15).
  const theirs = (await call<Page>("chat.message.list", { conversation: room.id }, as("grace"))).messages.find((message) => message.id === sent.id)!;
  assert.deepEqual(theirs.files, [{ id: "book", state: "restricted" }]);
  // Granted to the conversation: its members open it; whoever leaves no longer does (CAT-16).
  await call("chat.file.grant", { conversation: room.id, files: ["book"], to: "conversation", role: "viewer" }, as("ada"));
  assert.equal((await call<ChatMessage>("chat.message.get", { conversation: room.id, message: sent.id }, as("grace"))).files[0].state, "ok");
  await call("chat.member.remove", { conversation: room.id, user: "bob" }, as("ada"));
  assert.equal(await drive.documents.allowed({ workspace: "acme", user: "bob" }, "book", "read"), false);
  // Uploads go to a folder for Chat in the sender's Drive, one per conversation (CAT-17).
  const prepare = () => call<{ folder: string }>("chat.upload.prepare", { conversation: room.id }, as("grace"));
  const [folder, ...others] = await Promise.all(Array.from({ length: 8 }, prepare));
  assert.ok(others.every((result) => result.folder === folder.folder));
  assert.deepEqual([...drive.files.values()].filter((file) => file.kind === "folder" && file.owner === "grace").map((file) => file.name).sort(), ["Budget", "Chat"]);
  const made = drive.files.get(folder.folder)!;
  assert.deepEqual([made.name, made.owner, drive.files.get(made.parentId!)?.name], ["Budget", "grace", "Chat"]);
  made.trashed = true;
  const replacements = await Promise.all(Array.from({ length: 8 }, prepare));
  assert.ok(replacements.every((result) => result.folder === replacements[0].folder && result.folder !== made.id));
  assert.equal(drive.files.get(replacements[0].folder)?.parentId, made.parentId);
  assert.equal([...drive.files.values()].filter((file) => file.kind === "folder" && file.owner === "grace" && !file.trashed).length, 2);
  // The conversation's files, each linked to its message (CHAT-045).
  assert.deepEqual((await call<{ message: string }[]>("chat.file.list", { conversation: room.id }, as("grace"))).map((entry) => entry.message), [sent.id]);
});

test("CHAT-044: where a link leads once its message or thread is gone, or access is", async () => {
  const setup = chatFor(homeserver.url);
  const { call } = setup;
  const room = await space(setup, ["grace"]);
  const root = await call<ChatMessage>("chat.message.send", { conversation: room.id, text: "root" }, as("ada"));
  const reply = await call<ChatMessage>("chat.message.send", { conversation: room.id, thread: root.id, text: "card here" }, as("ada"));
  const where = () => call<{ conversation: string; thread: string; message: string }>("chat.message.locate", { conversation: room.id, thread: root.id, message: reply.id }, as("grace"));
  assert.deepEqual(await where(), { conversation: "ok", thread: "ok", message: "ok" });
  await call("chat.message.remove", { conversation: room.id, message: reply.id }, as("ada"));
  assert.deepEqual([(await where()).thread, (await where()).message], ["ok", "removed"]);
  await call("chat.message.remove", { conversation: room.id, message: root.id }, as("ada"));
  assert.equal((await where()).thread, "removed");
  await call("chat.member.remove", { conversation: room.id, user: "grace" }, as("ada"));
  assert.equal((await where()).conversation, "unavailable");
});

test("CAT-40: search finds only what the reader may read, opens in its thread, and reads on with a cursor bound to them", async () => {
  const setup = chatFor(homeserver.url);
  const { call } = setup;
  const room = await space(setup, ["grace"]);
  for (let index = 0; index < 5; index++) await call("chat.message.send", { conversation: room.id, text: `quarterly figure ${index}` }, as("ada"));
  await call("chat.member.add", { conversation: room.id, people: ["bob"], history: { mode: "last", count: 2 } }, as("ada"));
  const root = await call<ChatMessage>("chat.message.send", { conversation: room.id, text: "quarterly plan" }, as("grace"));
  await call("chat.message.send", { conversation: room.id, thread: root.id, text: "quarterly reply" }, as("ada"));
  const other = await space(setup, ["mei"]);
  await call("chat.message.send", { conversation: other.id, text: "quarterly secret" }, as("ada"));
  const found = await call<{ results: ChatMessage[]; cursor?: string }>("chat.message.search", { query: "quarterly" }, as("bob"));
  assert.deepEqual(found.results.map((message) => message.text).sort(), ["quarterly figure 3", "quarterly figure 4", "quarterly plan", "quarterly reply"]);
  assert.equal(found.results.find((message) => message.text === "quarterly reply")?.thread, root.id);
  const first = await call<{ results: ChatMessage[]; cursor?: string }>("chat.message.search", { query: "quarterly", limit: 2 }, as("bob"));
  assert.ok(first.cursor);
  assert.equal(await refusal(call("chat.message.search", { query: "quarterly", limit: 2, cursor: first.cursor }, as("grace"))), "invalid_input");
  const rest = await call<{ results: ChatMessage[]; cursor?: string }>("chat.message.search", { query: "quarterly", limit: 2, cursor: first.cursor }, as("bob"));
  assert.equal(rest.results.length, 2);
  assert.equal(rest.cursor, undefined);
  assert.deepEqual((await call<{ results: ChatMessage[] }>("chat.message.search", { query: "quarterly", sender: "grace" }, as("bob"))).results.map((message) => message.text), ["quarterly plan"]);
});

test("CA11: grouped search can resume beyond a busy thread and keeps removed roots redacted", async t => {
  const setup = chatFor(homeserver.url);
  const { id: conversation } = await space(setup, ["grace"]);
  const send = (text: string, thread?: string) => setup.call<ChatMessage>("chat.message.send", { conversation, text, thread }, as("ada"));
  const older = await send("Earlier topic");
  await send("Cobalt", older.id);
  const newer = await send("Private draft");
  for (let index = 0; index < 10; index++) await send("Cobalt", newer.id);
  await setup.call("chat.message.remove", { conversation, message: newer.id }, as("ada"));
  const list = await setup.call<ChatMessage[]>("chat.thread.list", { conversation }, as("grace"));
  assert.deepEqual(list.map(row => row.text), ["", "Earlier topic"]);
  assert.equal(list[0].replies?.latestReply, undefined);
  const home = await setup.call<ChatMessage[]>("chat.thread.list", { conversation, includeLatestReply: true }, as("grace"));
  assert.deepEqual(home.map(root => root.text), ["", "Earlier topic"]);
  for (const root of home) {
    const reply = root.replies?.latestReply;
    assert.ok(reply?.state === "available");
    assert.equal(reply.thread, root.id);
    assert.equal(reply.text, "Cobalt");
    assert.equal(reply.sender.id, "ada");
  }
  const query = { conversation, query: "Cobalt", groupBy: "thread", limit: 1 };
  // One hit per provider page takes the duplicate replies beyond the bounded lookahead.
  const search = setup.provider.search.bind(setup.provider);
  t.mock.method(setup.provider, "search", async (workspace: string, rooms: string[], term: string, next?: string) => {
    const { hits } = await search(workspace, rooms, term);
    const index = Number(next ?? 0);
    return { hits: hits.slice(index, index + 1), next: index + 1 < hits.length ? String(index + 1) : undefined };
  });
  const find = (cursor?: string) => setup.call<{ results: ChatMessage[]; cursor?: string }>("chat.message.search", { ...query, cursor }, as("grace"));
  const first = await find();
  assert.equal(first.results[0].id, newer.id);
  assert.equal(first.results[0].text, "");
  assert.ok(first.results[0].threadMatch);
  assert.ok(first.cursor);
  assert.equal(await refusal(setup.call("chat.message.search", { ...query, cursor: first.cursor, resolution: "open" }, as("grace"))), "invalid_input");
  const second = await find(first.cursor);
  assert.ok(second.cursor);
  const last = await find(second.cursor);
  assert.equal(last.results[0].id, older.id);
  assert.equal(last.cursor, undefined);
});

test("CAT-41: messages older than the organization keeps are gone for everyone", async () => {
  const setup = chatFor(homeserver.url, { "chat.retention.spaceDays": 30 });
  const { call } = setup;
  const room = await space(setup, ["grace"]);
  const old = await call<ChatMessage>("chat.message.send", { conversation: room.id, text: "old news" }, as("ada"));
  await call<ChatMessage>("chat.message.send", { conversation: room.id, text: "fresh" }, as("ada"));
  // The homeserver stamps its own time: the old message's age is set in the index, as if written 31 days ago.
  const stored = (await setup.repository.message("acme", old.id))!;
  await setup.repository.atomically("default", (store) => store.putMessage({ ...stored, sentAt: Date.now() - 31 * 24 * 60 * 60 * 1000 }));
  assert.equal((await setup.chat.retain("acme")).removed, 1);
  assert.deepEqual((await call<Page>("chat.message.list", { conversation: room.id }, as("grace"))).messages.filter((message) => !message.notice).map((message) => message.text), ["fresh"]);
  assert.deepEqual(setup.of("chat.message.removed").map((event) => (event.data as { by: string }).by), ["retention"]);
});

test("CAT-41: interrupted retention keeps its index and an overlapping retry reports completion once", async (context) => {
  const setup = chatFor(homeserver.url, { "chat.retention.spaceDays": 30 });
  const spaceView = await space(setup, ["grace"]);
  const { room } = (await setup.repository.conversation("acme", spaceView.id))!;
  const input = { conversation: spaceView.id };
  const old = await setup.call<ChatMessage>("chat.message.send", { ...input, text: "original" }, as("ada"));
  const eventIds: string[] = [];
  for (const text of ["first edit", "second edit"]) {
    await setup.call("chat.message.edit", { ...input, message: old.id, text }, as("ada"));
    eventIds.push((await setup.repository.message("acme", old.id))!.editEvent!);
  }
  const stored = (await setup.repository.message("acme", old.id))!;
  await setup.repository.atomically("default", (store) => store.putMessage({ ...stored, sentAt: 1 }));
  const redact = setup.provider.redact.bind(setup.provider);
  const failure = context.mock.method(setup.provider, "redact", async (...args: Parameters<typeof redact>) => {
    if (args[2] === stored.eventId) throw new Error("message server offline");
    return redact(...args);
  });
  await assert.rejects(setup.chat.retain("acme"), /offline/);
  assert.ok(await setup.repository.message("acme", old.id));
  assert.equal(setup.of("chat.message.removed").length, 0);
  assert.equal((await setup.provider.read("acme", room!, eventIds)).size, 0);
  failure.mock.restore();
  setup.settingsValues["chat.retention.spaceDays"] = 0; // The interrupted sweep still has to finish.
  const results = await Promise.all([setup.chat.retain("acme"), setup.chat.retain("acme")]);
  assert.equal(results[0].removed + results[1].removed, 1);
  assert.equal(await setup.repository.message("acme", old.id), undefined);
  assert.equal((await setup.provider.read("acme", room!, [stored.eventId, ...eventIds])).size, 0);
  assert.equal(setup.of("chat.message.removed").length, 1);
});

for (const order of ["edit reached Matrix", "edit delayed before Matrix"] as const) {
  test(`CAT-41: retention settles an in-flight edit, ${order}`, async (context) => {
    const setup = chatFor(homeserver.url, { "chat.retention.spaceDays": 30 });
    const view = await space(setup, ["grace"]);
    const conversation = (await setup.repository.conversation("acme", view.id))!;
    const sent = await setup.call<ChatMessage>("chat.message.send", { conversation: view.id, text: "original" }, as("ada"));
    const stored = (await setup.repository.message("acme", sent.id))!;
    await setup.repository.atomically("default", (store) => store.putMessage({ ...stored, sentAt: 1 }));
    let started!: () => void;
    const atBarrier = new Promise<void>((resolve) => { started = resolve; });
    let resume!: () => void;
    const released = new Promise<void>((resolve) => { resume = resolve; });
    const edit = setup.provider.edit.bind(setup.provider);
    let eventId: string | undefined;
    context.mock.method(setup.provider, "edit", async (...args: Parameters<typeof edit>) => {
      const wait = async () => { started(); await released; };
      if (order === "edit delayed before Matrix") await wait();
      const result = await edit(...args);
      eventId = result.eventId;
      if (order === "edit reached Matrix") await wait();
      return result;
    });
    const writing = refusal(setup.call("chat.message.edit", { conversation: view.id, message: sent.id, text: "late edit" }, as("ada")));
    await atBarrier;
    try {
      assert.equal((await setup.chat.retain("acme")).removed, 1);
      assert.equal(setup.of("chat.message.removed").length, 1);
    } finally { resume(); }
    assert.equal(await writing, "not_found");
    assert.ok(eventId);
    assert.equal((await setup.provider.read("acme", conversation.room!, [stored.eventId, eventId])).size, 0);
  });
}

test("CAT-41: retention removes edits left behind when the author removed the original", async () => {
  const setup = chatFor(homeserver.url, { "chat.retention.spaceDays": 30 });
  const view = await space(setup, ["grace"]);
  const { room } = (await setup.repository.conversation("acme", view.id))!;
  const input = { conversation: view.id };
  const message = await setup.call<ChatMessage>("chat.message.send", { ...input, text: "original" }, as("ada"));
  await setup.call("chat.message.edit", { ...input, message: message.id, text: "updated" }, as("ada"));
  await setup.call("chat.message.remove", { ...input, message: message.id }, as("ada"));
  const stored = (await setup.repository.message("acme", message.id))!;
  await setup.repository.atomically("default", (store) => store.putMessage({ ...stored, sentAt: 1 }));
  assert.equal((await setup.chat.retain("acme")).removed, 1);
  assert.equal((await setup.provider.read("acme", room!, [stored.eventId, stored.editEvent!])).size, 0);
  assert.deepEqual(setup.of("chat.message.removed").map((event) => (event.data as { by: string }).by), ["author"]);
});

test("CAT-42: Admin sees conversations and their members, never their text, and the provider's state", async () => {
  const setup = chatFor(homeserver.url);
  const { call } = setup;
  const room = await space(setup, ["grace", "hedy"], { allowsGuests: true });
  await call("chat.message.send", { conversation: room.id, text: "confidential words" }, as("ada"));
  const owner = { ...as("ada"), scopes: ["read", "write", "admin"] as never };
  const overview = await call<{ provider: { ready: boolean; server?: string }; conversations: number; messages: number }>("chat.admin.overview.get", {}, owner);
  assert.deepEqual([overview.provider.ready, overview.conversations, overview.messages], [true, 1, 1]);
  const listed = await call<{ members: { id: string; external: boolean }[] }[]>("chat.admin.conversation.list", {}, owner);
  assert.ok(!JSON.stringify(listed).includes("confidential"));
  assert.deepEqual(listed[0].members.map((member) => [member.id, member.external]), [["ada", false], ["grace", false], ["hedy", true]]);
  assert.equal(await refusal(call("chat.admin.overview.get", {}, as("grace"))), "forbidden");
  await call("chat.admin.member.remove", { conversation: room.id, user: "ada" }, owner);
  // The space got a manager: its earliest member who is not a guest (CHAT-003).
  assert.equal((await call<ConversationView>("chat.conversation.get", { conversation: room.id }, as("grace"))).role, "manager");
});

test("AT-20: without a message server Chat says so and does nothing", async () => {
  const setup = chatFor("", { "chat.provider": "none" });
  delete setup.settingsValues["chat.matrix.url"];
  assert.equal(await refusal(setup.call("chat.conversation.list", {}, as("ada"))), "not_configured");
  // The status says why, for the page.
  const status = await setup.chat.repository.workspaces();
  assert.deepEqual(status, []);
});

test("the stand-in keeps rooms across a restart, and the provider logs in again", async () => {
  const directory = mkdtempSync(join(tmpdir(), "chat-standin-"));
  try {
    const first = await startHomeserver(join(directory, "state.json"));
    const setup = chatFor(first.url);
    const room = await space(setup, ["grace"]);
    await setup.call("chat.message.send", { conversation: room.id, text: "kept" }, as("ada"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    await first.stop();
    const second = await startHomeserver(join(directory, "state.json"));
    setup.settingsValues["chat.matrix.url"] = second.url;
    await setup.provider.close();
    assert.deepEqual((await setup.call<Page>("chat.message.list", { conversation: room.id }, as("grace"))).messages.filter((message) => !message.notice).map((message) => message.text), ["kept"]);
    await second.stop();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("CHAT-152: file card preview is exposed only to authorized active readers and withheld for restricted, trashed, and deleted files", async () => {
  const setup = chatFor(homeserver.url);
  const { call, drive } = setup;
  const room = await space(setup, ["grace"]);
  const thumb = "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";
  drive.add("clip", "ada", "demo-secret.mp4");
  const clip = drive.files.get("clip")!;
  clip.kind = "upload";
  clip.mediaType = "video/mp4";
  clip.size = 1024;
  clip.preview = thumb;

  const sent = await call<ChatMessage>("chat.message.send", { conversation: room.id, text: "watch this", files: ["clip"] }, as("ada"));
  assert.equal(sent.files[0].state, "ok");
  assert.equal(sent.files[0].name, "demo-secret.mp4");
  assert.equal(sent.files[0].preview, thumb);

  // Unauthorized reader sees restricted card with no preview and no filename.
  const restricted = (await call<ChatMessage>("chat.message.get", { conversation: room.id, message: sent.id }, as("grace"))).files[0];
  assert.deepEqual(restricted, { id: "clip", state: "restricted" });

  // Granted to the conversation: Grace sees ok card with preview.
  await call("chat.file.grant", { conversation: room.id, files: ["clip"], to: "conversation", role: "viewer" }, as("ada"));
  const granted = (await call<ChatMessage>("chat.message.get", { conversation: room.id, message: sent.id }, as("grace"))).files[0];
  assert.equal(granted.state, "ok");
  assert.equal(granted.preview, thumb);

  // Trashed file reveals no preview and no filename.
  clip.trashed = true;
  const trashed = (await call<ChatMessage>("chat.message.get", { conversation: room.id, message: sent.id }, as("grace"))).files[0];
  assert.deepEqual(trashed, { id: "clip", state: "trashed" });

  // Deleted file reveals no preview and no filename.
  drive.files.delete("clip");
  const deleted = (await call<ChatMessage>("chat.message.get", { conversation: room.id, message: sent.id }, as("grace"))).files[0];
  assert.deepEqual(deleted, { id: "clip", state: "deleted" });
});
