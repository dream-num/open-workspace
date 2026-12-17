import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { after, before, test } from "node:test";
import { flowMessages } from "./flow-messages.ts";
import { forwardRuleDeliveries } from "./forward-rule-deliveries.ts";
import { chatForwarding } from "./forward.ts";
import { forwardDestinationKey, forwardPolicySettings, type ForwardRuleView, type ChatMessage, type ConversationView, type ForwardPreview } from "@open-workspace/chat-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { peopleCapabilities, type PeopleSearchInput } from "@open-workspace/core/people";
import { webhookAbilities, type ChatTarget, type RecipientSearchResult } from "@open-workspace/core/recipient";
import type { ChatTargets, ChatTargetUse } from "@open-workspace/server-core/chat-targets";
import { matchesName } from "./recipients.ts";
import { selfKey } from "./rules.ts";
import { as, chatFor, KEY, people, startHomeserver } from "./testing-setup.ts";

/*
 * The conversation with oneself (BRG-012) and the recipient search the shared picker asks (BRG-011), through Chat's
 * capabilities against the Matrix stand-in. The same cases over HTTP and MCP on both databases are in
 * apps/api/src/chat-recipients.test.ts.
 */

let homeserver: Awaited<ReturnType<typeof startHomeserver>>;
before(async () => { homeserver = await startHomeserver(); });
after(async () => { await homeserver.stop(); });

const refusal = async (work: Promise<unknown>) => {
  try { await work; } catch (error) { if (error instanceof WorkspaceError) return error.code; throw error; }
  assert.fail("it was allowed");
};

/** Chat with a directory beside it: a member finds everyone, a guest only those they share a conversation with (PEO-001). */
function withDirectory(values: Record<string, unknown> = {}, targets?: ChatTargets) {
  const setup = chatFor(homeserver.url, values, targets ? { targets } : {});
  setup.registry.register([{
    definition: peopleCapabilities.search,
    async run(input: unknown, context: ExecutionContext) {
      const { query = "" } = input as PeopleSearchInput;
      let shared: Set<string> | undefined;
      if (context.role === "guest") {
        shared = new Set();
        for (const member of await setup.repository.memberships("acme", context.actor.id)) {
          for (const user of await setup.repository.activeMemberIds("acme", member.conversation)) shared.add(user);
        }
      }
      const results = people.filter((person) => (!shared || shared.has(person.id)) && matchesName(query, person.name, person.email))
        .map((person) => ({ kind: "person" as const, id: person.id, name: person.name, email: person.email, ...(person.role === "guest" ? { guest: true as const } : {}) }));
      return { results, more: false };
    },
  }]);
  return setup;
}

test("everyone has a conversation with themselves, made on first use, listed first once it holds anything, read by nobody else (BRG-012)", async () => {
  const setup = withDirectory();
  const space = await setup.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Launch", people: ["grace"] }, as("ada"));
  const list = () => setup.call<ConversationView[]>("chat.conversation.list", {}, as("ada"));

  const own = await setup.call<ConversationView>("chat.conversation.self", {}, as("ada"));
  assert.equal(own.kind, "self");
  assert.deepEqual(own.people.map((person) => person.id), ["ada"]);
  assert.equal((await setup.call<ConversationView>("chat.conversation.self", {}, as("ada"))).id, own.id, "one per person");
  assert.notEqual((await setup.call<ConversationView>("chat.conversation.self", {}, as("grace"))).id, own.id);
  assert.deepEqual(setup.of("chat.conversation.created").filter((event) => (event.data as { kind: string }).kind === "self").length, 2);
  assert.equal((await list()).some((view) => view.kind === "self"), false, "an empty one is not listed");
  for (const name of ["addMembers", "removeMembers", "leave", "mentionEveryone"] as const) assert.equal(own.may[name].allowed, false, name);
  assert.equal(await refusal(setup.call("chat.conversation.create", { kind: "self", people: [] }, as("ada"))), "invalid_input");

  const note = await setup.call<ChatMessage>("chat.message.send", { conversation: own.id, text: "Remember the quarterly numbers" }, as("ada"));
  await setup.call("chat.message.send", { conversation: space.id, text: "Later activity elsewhere" }, as("grace"));
  assert.deepEqual((await list()).map((view) => view.id), [own.id, space.id], "listed first once it holds anything");
  const reply = await setup.call<ChatMessage>("chat.message.send", { conversation: own.id, text: "and the forecast", thread: note.id }, as("ada"));
  assert.equal(reply.thread, note.id);
  const found = await setup.call<{ results: ChatMessage[] }>("chat.message.search", { query: "quarterly" }, as("ada"));
  assert.deepEqual(found.results.map((message) => message.id), [note.id]);

  // Nobody else reads it, joins it, is added to it or finds its messages.
  assert.equal(await refusal(setup.call("chat.conversation.get", { conversation: own.id }, as("grace"))), "not_found");
  assert.equal(await refusal(setup.call("chat.message.list", { conversation: own.id }, as("grace"))), "not_found");
  assert.equal(await refusal(setup.call("chat.message.get", { conversation: own.id, message: note.id }, as("grace"))), "not_found");
  assert.equal(await refusal(setup.call("chat.conversation.join", { conversation: own.id }, as("grace"))), "not_found");
  assert.equal(await refusal(setup.call("chat.message.send", { conversation: own.id, text: "hi" }, as("grace"))), "not_found");
  assert.deepEqual((await setup.call<{ results: ChatMessage[] }>("chat.message.search", { query: "quarterly" }, as("grace"))).results, []);
  assert.equal(await refusal(setup.call("chat.member.add", { conversation: own.id, people: ["grace"] }, as("ada"))), "forbidden");
  assert.equal(await refusal(setup.call("chat.conversation.leave", { conversation: own.id }, as("ada"))), "forbidden");
  assert.equal(await refusal(setup.chat.removeMember(as("ada"), { conversation: own.id, user: "ada" }, true)), "forbidden");
  assert.deepEqual(await setup.chat.audience(as("ada"), own.id), ["ada"]);
});

test("a guest has their own conversation too", async () => {
  const setup = withDirectory();
  const own = await setup.call<ConversationView>("chat.conversation.self", {}, as("hedy"));
  await setup.call("chat.message.send", { conversation: own.id, text: "Guest's note" }, as("hedy"));
  assert.deepEqual((await setup.call<ConversationView[]>("chat.conversation.list", {}, as("hedy"))).map((view) => view.id), [own.id]);
});

test("recipient search offers Me first, then the caller's people and conversations, only what they may send to (BRG-011)", async () => {
  const setup = withDirectory();
  const space = await setup.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Launch plan", people: ["grace", "bob"] }, as("ada"));
  const group = await setup.call<ConversationView>("chat.conversation.create", { kind: "group", people: ["grace", "mei"] }, as("ada"));
  await setup.call("chat.conversation.create", { kind: "direct", people: ["lee"] }, as("ada"));
  const hidden = await setup.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Launch secrets", people: ["bob"] }, as("bob"));
  const search = (input: object, who = "ada") => setup.call<RecipientSearchResult>("chat.recipient.search", input, as(who));

  const all = await search({});
  assert.deepEqual(all.results[0], { kind: "me", name: "Ada Lovelace" });
  assert.ok(all.results.some((entry) => entry.kind === "conversation" && entry.id === space.id && entry.conversationKind === "space" && entry.memberCount === 3));
  for (const room of [space, group]) {
    const tiles = all.results.find(entry => entry.id === room.id)?.avatarPeople;
    assert.deepEqual(tiles?.map(person => person.id), room.avatarPeople?.map(person => person.id));
    assert.equal(tiles?.length, 3);
    assert.ok(tiles.every(person => !("email" in person)));
  }
  assert.ok(all.results.some((entry) => entry.kind === "conversation" && entry.id === group.id && entry.name === "Grace Hopper, Mei Lin"));
  assert.ok(all.results.some((entry) => entry.kind === "member" && entry.id === "lee"), "a direct message is offered as its person");
  assert.equal(all.results.filter((entry) => entry.kind === "member" && entry.id === "lee").length, 1, "once");
  assert.ok(!all.results.some((entry) => entry.id === hidden.id), "a conversation the caller is not in is not offered");
  assert.ok(!all.results.some((entry) => entry.kind === "member" && entry.id === "ada"), "the caller is Me, not a member");
  assert.ok(!all.results.some((entry) => entry.kind === "target" || entry.kind === "outsidePerson"), "nothing outside before connections have targets");

  const launch = await search({ query: "lau" });
  assert.deepEqual(launch.results.map((entry) => [entry.kind, entry.id ?? null]), [["conversation", space.id]]);
  // A group conversation is found by its people, a space by its name; then the directory's people.
  assert.deepEqual((await search({ query: "grace" })).results.map((entry) => [entry.kind, entry.id]),
    [["conversation", group.id], ["member", "grace"]]);
  assert.deepEqual((await search({ query: "hed" })).results.map((entry) => [entry.kind, entry.id, entry.external]), [["member", "hedy", true]]);
  setup.settingsValues["chat.guests.allowed"] = false;
  assert.deepEqual((await search({ query: "hed" })).results, [], "a guest is not offered where Chat admits no guests");
  setup.settingsValues["chat.guests.allowed"] = true;
  assert.deepEqual((await search({ kinds: ["member"], query: "m" })).results.map((entry) => entry.id), ["mei"]);
  assert.deepEqual((await search({ limit: 2 })).more, true);
});

test("a guest is offered only what a guest may reach", async () => {
  const setup = withDirectory();
  const open = await setup.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Partners", people: ["hedy", "grace"], allowsGuests: true }, as("ada"));
  await setup.call("chat.conversation.create", { kind: "space", name: "Internal", people: ["grace"] }, as("ada"));
  const search = () => setup.call<RecipientSearchResult>("chat.recipient.search", {}, as("hedy")).then((answer) => answer.results.map((entry) => [entry.kind, entry.id ?? null]));
  assert.deepEqual(await search(), [["me", null], ["conversation", open.id], ["member", "ada"], ["member", "grace"]]);
  setup.settingsValues["chat.guests.directMessages"] = false;
  assert.deepEqual(await search(), [["me", null], ["conversation", open.id]]);
});

test("outside targets and people come through the port, never to a guest, and are disabled for an encrypted conversation (BRG-006, BRG-014)", async () => {
  const slack: ChatTarget = { id: "t-sales", platform: "slack", connection: "app", kind: "conversation", display: { platform: "Slack", workspace: "Univer", conversation: "#sales" },
    can: { post: true, threadReply: true, edit: true, mentions: true, ordinaryMessages: false, directMessages: true, files: true } };
  const mine: ChatTarget = { id: "t-me", platform: "feishu", connection: "app", kind: "person", display: { platform: "Feishu", conversation: "Ada" }, can: { ...webhookAbilities, directMessages: true } };
  const asked: string[] = [];
  const targets: ChatTargets = {
    async mine(context, use) { asked.push(`mine:${context.actor.id}:${use.purpose}`); return [mine]; },
    async conversations(context, query) { asked.push(`conversations:${context.actor.id}:${query.text}:${query.purpose}:${query.from ?? ""}:${query.message ?? ""}`); return [slack]; },
    async people() { return [{ id: "p-lin", name: "Lin", account: "lin@partner.example", target: slack }]; },
    async get() { return []; },
    async send() { return []; },
  };
  const setup = withDirectory({}, targets);
  const answer = await setup.call<RecipientSearchResult>("chat.recipient.search", { kinds: ["me", "target", "outsidePerson"] }, as("ada"));
  assert.deepEqual(answer.results.map((entry) => [entry.kind, entry.id ?? null, entry.name]),
    [["me", null, "Ada Lovelace"], ["me", "t-me", "Ada Lovelace"], ["target", "t-sales", "Univer Slack · #sales"], ["outsidePerson", "p-lin", "Lin"]]);
  assert.equal(answer.results[3].account, "lin@partner.example");

  assert.deepEqual((await setup.call<RecipientSearchResult>("chat.recipient.search", {}, as("hedy"))).results.map((entry) => entry.kind), ["me"]);
  assert.ok(!asked.some((entry) => entry.includes(":hedy")), "a guest's search never asks for outside targets");

  const own = await setup.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Board", people: ["grace"] }, as("ada"));
  const note = await setup.call<ChatMessage>("chat.message.send", { conversation: own.id, text: "Review the agenda" }, as("ada"));
  const stored = (await setup.repository.conversation("acme", own.id))!;
  await setup.repository.putConversation({ ...stored, encrypted: true });
  const locked = await setup.call<RecipientSearchResult>("chat.recipient.search", { from: own.id }, as("ada"));
  for (const entry of locked.results) {
    const outside = entry.kind === "target" || entry.kind === "outsidePerson" || (entry.kind === "me" && entry.id);
    assert.equal(entry.unavailable?.why, outside ? "encrypted" : undefined, JSON.stringify(entry));
  }
  assert.equal(await refusal(setup.call("chat.recipient.search", { from: own.id }, as("bob"))), "not_found", "the source is one the caller reads");
  // The port is told what for, from where and which message, so that it applies BRG-006, BRG-014 and BRG-034.
  await setup.call("chat.recipient.search", { kinds: ["target"], purpose: "forward", from: own.id, message: note.id, query: "s" }, as("ada"));
  assert.equal(asked.at(-1), `conversations:ada:s:forward:${own.id}:${note.id}`);
  assert.equal(await refusal(setup.call("chat.recipient.search", { from: own.id, message: "missing" }, as("ada"))), "not_found");

  // Where the organization has no message server, the outside sections still answer, and Chat's own are left out.
  const without = chatFor(homeserver.url, { "chat.provider": "none", "chat.matrix.url": "" }, { targets });
  assert.deepEqual((await without.call<RecipientSearchResult>("chat.recipient.search", {}, as("ada"))).results.map((entry) => [entry.kind, entry.id ?? null]),
    [["me", "t-me"], ["target", "t-sales"], ["outsidePerson", "p-lin"]]);
});

test("Me is a forward's and a personal flow's, never a rule's or a shared flow's, and is found by the reader's own word for it (BRG-041)", async () => {
  const setup = withDirectory();
  const kinds = async (input: object) => (await setup.call<RecipientSearchResult>("chat.recipient.search", input, as("ada"))).results.filter((entry) => entry.kind === "me").length;
  assert.equal(await kinds({}), 1);
  assert.equal(await kinds({ purpose: "flow" }), 1);
  assert.equal(await kinds({ purpose: "flow", shared: true }), 0);
  const sales = await setup.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Sales", people: ["grace"] }, as("ada"));
  assert.equal(await kinds({ purpose: "rule", from: sales.id }), 0);
  assert.equal(await kinds({ query: "\u6211" }), 0);
  assert.equal(await kinds({ query: "\u6211", meName: "\u6211" }), 1);
  assert.equal(await kinds({ query: "lov" }), 1, "by the person's own name too");
});

test("a rule's recipients are found only by a manager of the space it forwards (BRG-032, BRG-006)", async () => {
  const asked: string[] = [];
  const targets: ChatTargets = {
    async mine() { return []; },
    async conversations(context, query) { asked.push(`${context.actor.id}:${query.purpose}:${query.from ?? ""}`); return []; },
    async people() { return []; },
    async get() { return []; },
    async send() { return []; },
  };
  const setup = withDirectory({}, targets);
  const sales = await setup.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Sales", people: ["grace"] }, as("ada"));
  const group = await setup.call<ConversationView>("chat.conversation.create", { kind: "group", people: ["grace", "bob"] }, as("ada"));
  const search = (input: object, who: string) => setup.call<RecipientSearchResult>("chat.recipient.search", { kinds: ["target"], purpose: "rule", ...input }, as(who));
  assert.equal(await refusal(search({}, "ada")), "invalid_input", "a rule names its conversation");
  assert.equal(await refusal(search({ from: sales.id }, "grace")), "forbidden", "a member who does not manage the space makes no rule");
  assert.equal(await refusal(search({ from: group.id }, "ada")), "forbidden", "a group conversation has no managers, so no rules");
  await search({ from: sales.id }, "ada");
  assert.deepEqual(asked, [`ada:rule:${sales.id}`], "the port is asked only for the manager's");
});

test("nobody can claim a person's own conversation beforehand, and it is never another conversation (BRG-012)", async () => {
  const setup = withDirectory();
  // The id Ada's would be made at, as someone who knew the organization's key would work it out.
  const derived = `self:${createHmac("sha256", KEY).update("chat.self\u0000acme\u0000ada").digest("base64url").slice(0, 32)}`;
  const direct = await setup.call<ConversationView>("chat.conversation.create", { kind: "direct", people: ["ada"], id: derived }, as("grace"));
  assert.notEqual(direct.id, derived, "create takes no id of that form");
  const space = await setup.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Squat", people: [], id: derived }, as("grace"));
  assert.notEqual(space.id, derived);
  const own = await setup.call<ConversationView>("chat.conversation.self", {}, as("ada"));
  assert.equal(own.id, derived);
  assert.deepEqual([own.kind, own.people.map((person) => person.id)], ["self", ["ada"]]);
  await setup.call("chat.message.send", { conversation: own.id, text: "Ada's note" }, as("ada"));
  assert.equal(await refusal(setup.call("chat.message.list", { conversation: own.id }, as("grace"))), "not_found");

  // A row at someone's key that is not their own conversation is never handed out.
  const stored = (await setup.repository.conversation("acme", direct.id))!;
  await setup.repository.putConversation({ ...stored, directKey: selfKey("bob") });
  assert.equal(await refusal(setup.call("chat.conversation.self", {}, as("bob"))), "unavailable");

  // Two first uses at once make one, and a revived one is not announced as made again.
  const [first, second] = await Promise.all([setup.call<ConversationView>("chat.conversation.self", {}, as("mei")), setup.call<ConversationView>("chat.conversation.self", {}, as("mei"))]);
  assert.equal(first.id, second.id);
  const made = () => setup.of("chat.conversation.created").filter((event) => (event.data as { conversation: string }).conversation === first.id).length;
  assert.equal(made(), 1);
  const member = (await setup.repository.member("acme", first.id, "mei"))!;
  await setup.repository.putMember({ ...member, state: "removed" });
  assert.equal((await setup.call<ConversationView>("chat.conversation.self", {}, as("mei"))).id, first.id);
  assert.equal(made(), 1);
});

test("one's own conversation is kept when its person leaves the organization, and retention treats it as a direct message", async () => {
  const setup = withDirectory({ "chat.retention.directDays": 30 });
  const own = await setup.call<ConversationView>("chat.conversation.self", {}, as("ada"));
  const old = await setup.call<ChatMessage>("chat.message.send", { conversation: own.id, text: "old note" }, as("ada"));
  await setup.call("chat.message.send", { conversation: own.id, text: "fresh note" }, as("ada"));
  await setup.chat.forget("acme", "ada", "membership");
  assert.equal((await setup.repository.member("acme", own.id, "ada"))?.state, "active");
  const stored = (await setup.repository.message("acme", old.id))!;
  await setup.repository.atomically("acme", (store) => store.putMessage({ ...stored, sentAt: Date.now() - 31 * 24 * 60 * 60 * 1000 }));
  assert.equal((await setup.chat.retain("acme")).removed, 1);
  const left = await setup.call<{ messages: ChatMessage[] }>("chat.message.list", { conversation: own.id }, as("ada"));
  assert.deepEqual(left.messages.map((message) => message.text), ["fresh note"]);
});

test("BAT-01 to BAT-03: preview resolves aliases, shows link access and offers no outside delivery for an encrypted message", async () => {
  const target: ChatTarget = { id: "sales", platform: "slack", connection: "app", kind: "conversation",
    display: { workspace: "Univer", platform: "Slack", conversation: "#sales" }, can: { ...webhookAbilities, files: true } };
  const sent: string[] = [];
  const targets: ChatTargets = { mine: async () => [], conversations: async () => [target], people: async () => [],
    get: async (_context, ids) => ids.includes(target.id) ? [target] : [], send: async () => { sent.push("sent"); return []; } };
  const { call, repository, drive, chat, settings, registry } = withDirectory({}, targets);
  const source = await call<ConversationView>("chat.conversation.create", { kind: "space", name: "Planning", people: ["grace", "hedy"], allowsGuests: true }, as("ada"));
  const direct = await call<ConversationView>("chat.conversation.create", { kind: "direct", people: ["grace"] }, as("ada"));
  drive.add("budget", "ada", "Budget.xlsx");
  const posted = await call<ChatMessage>("chat.message.send", { conversation: source.id, text: "Can we review this?", files: ["budget"] }, as("ada"));
  const picks = { conversation: source.id, message: posted.id, note: "For Monday", recipients: [
    { recipient: { kind: "me" } }, { recipient: { kind: "member", id: "ada" } }, { recipient: { kind: "member", id: "grace" } },
    { recipient: { kind: "conversation", id: direct.id } }, { recipient: { kind: "target", id: target.id } },
  ] };
  const preview = () => call<ForwardPreview>("chat.forward.preview", picks, as("ada"));
  await call("chat.preference.update", { conversation: direct.id, blocked: true }, as("grace"));
  for (const recipient of [picks.recipients[2], picks.recipients[3]]) {
    const blocked = await call<ForwardPreview>("chat.forward.preview", { ...picks, recipients: [recipient] }, as("ada"));
    assert.equal(blocked.destinations[0].refusal, "unavailable");
  }
  await call("chat.preference.update", { conversation: direct.id, blocked: false }, as("grace"));
  const first = await preview();
  assert.equal(first.destinations.length, 3);
  assert.deepEqual(first.destinations.map(result => result.files[0].allCanOpen), [true, false, false]);
  assert.ok(first.destinations.every(result => result.files[0].url === "https://workspace.example.test/#/file/budget"));
  assert.ok(first.destinations.every(result => result.text.includes("For Monday") && result.text.includes("Can we review this?")));
  assert.equal((await preview()).preview, first.preview);
  assert.equal(await refusal(call("chat.forward.preview", { ...picks, recipients: [
    { recipient: { kind: "me" } }, { recipient: { kind: "member", id: "ada" }, copies: ["budget"] },
  ] }, as("ada"))), "invalid_input");
  const outside = await call<ForwardPreview>("chat.forward.preview",
    { ...picks, recipients: [{ recipient: { kind: "target", id: target.id }, copies: ["budget"] }] }, as("ada"));
  assert.ok(outside.destinations[0].refusal);
  let contents = Buffer.from("old");
  const permitsCopies = chatForwarding({ chat, settings, registry, targets: () => targets, copyAllowed: async () => true,
    documents: { ...drive.documents, bytes: async () => ({ key: "private-storage-key", type: "application/octet-stream", size: contents.length, sha256: createHash("sha256").update(contents).digest("hex") }) } });
  const copy = { ...picks, recipients: [{ recipient: { kind: "target" as const, id: target.id }, copies: ["budget"] }] };
  const mixed = { ...copy, recipients: [{ recipient: { kind: "me" as const } }, ...copy.recipients] };
  const mixedPreview = await permitsCopies.preview(as("ada"), mixed);
  assert.equal(await refusal(permitsCopies.send(as("ada"), { ...mixed, preview: mixedPreview.preview, operation: "mixed-forward" })), "unsupported");
  assert.deepEqual(await repository.forwardDeliveries("acme", "ada", "mixed-forward"), [], "unsupported copies fail before any recipient is sent a message");
  const shownCopy = await permitsCopies.preview(as("ada"), copy);
  assert.equal(shownCopy.destinations[0].files[0].mode, "copy");
  contents = Buffer.from("new");
  assert.notEqual((await permitsCopies.preview(as("ada"), copy)).preview, shownCopy.preview);
  assert.ok(!JSON.stringify(shownCopy).includes("private-storage-key"));
  const raw = await repository.conversation("acme", source.id);
  assert.ok(raw);
  await repository.putConversation({ ...raw, encrypted: true });
  const encrypted = await preview();
  assert.equal(encrypted.destinations[2].refusal, "encrypted");
  assert.equal(encrypted.destinations[2].text, "");
  assert.notEqual(encrypted.preview, first.preview);
  const guest = await call<ForwardPreview>("chat.forward.preview", { ...picks, recipients: [picks.recipients[4]] }, as("hedy"));
  assert.equal(guest.destinations[0].refusal, "guest");
  assert.deepEqual(sent, []);
});

test("a forwarded reply links to its thread only for readers who can still open the original", async () => {
  const { call } = withDirectory();
  const own = await call<ConversationView>("chat.conversation.self", {}, as("ada"));
  const direct = await call<ConversationView>("chat.conversation.create", { kind: "direct", people: ["grace"] }, as("ada"));
  const root = await call<ChatMessage>("chat.message.send", { conversation: own.id, text: "Notes" }, as("ada"));
  const reply = await call<ChatMessage>("chat.message.send", { conversation: own.id, thread: root.id, text: "Next steps" }, as("ada"));
  const input = { conversation: own.id, message: reply.id, recipients: [{ recipient: { kind: "conversation", id: direct.id } }] };
  const { preview } = await call<ForwardPreview>("chat.forward.preview", input, as("ada"));
  const { deliveries } = await call<{ deliveries: { message: string }[] }>("chat.message.forward", { ...input, preview, operation: "forward-reply" }, as("ada"));
  const copy = (user: string) => call<ChatMessage>("chat.message.get", { conversation: direct.id, message: deliveries[0].message }, as(user));
  assert.deepEqual((await copy("ada")).forwarded?.source, { conversation: own.id, thread: root.id, message: reply.id });
  assert.equal((await copy("grace")).forwarded?.source, undefined);
  await call("chat.message.remove", { conversation: own.id, message: reply.id }, as("ada"));
  assert.equal((await copy("ada")).forwarded?.source, undefined);
});

test("an edit during native fan-out prevents the next recipient from receiving the earlier approved text", async () => {
  const { call, chat, repository, registry, settings } = withDirectory();
  const own = await call<ConversationView>("chat.conversation.self", {}, as("ada"));
  const direct = await call<ConversationView>("chat.conversation.create", { kind: "direct", people: ["grace"] }, as("ada"));
  const source = await call<ChatMessage>("chat.message.send", { conversation: own.id, text: "Original figures" }, as("ada"));
  let sends = 0;
  const forwarding = chatForwarding({ chat: { ...chat, async send(...args) {
    const posted = await chat.send(...args);
    sends++;
    if (sends === 1) await call("chat.message.edit", { conversation: own.id, message: source.id, text: "Corrected figures" }, as("ada"));
    return posted;
  } }, settings, registry, targets: () => undefined });
  const input = { conversation: own.id, message: source.id, recipients: [{ recipient: { kind: "me" as const } }, { recipient: { kind: "conversation" as const, id: direct.id } }] };
  const { preview } = await forwarding.preview(as("ada"), input);
  assert.equal(await refusal(forwarding.send(as("ada"), { ...input, preview, operation: "hold-first-send" })), "conflict");
  assert.equal(sends, 1);
  assert.equal((await repository.forwardDeliveries("acme", "ada", "hold-first-send")).length, 1);
});

test("space rules expose only fixed destinations, fence changes and recheck source and destination policy", async () => {
  const sales: ChatTarget = { id: "sales", platform: "slack", connection: "webhook", kind: "conversation", display: { platform: "Slack", conversation: "#sales" }, can: { ...webhookAbilities } };
  const targets: ChatTargets = { mine: async () => [], conversations: async () => [sales], people: async () => [],
    get: async (_context, ids) => ids.includes(sales.id) ? [sales] : [], send: async () => assert.fail("changing a rule does not post a message") };
  const { call, settingsValues, registry } = withDirectory({}, targets);
  const room = await call<ConversationView>("chat.conversation.create", { kind: "space", name: "Sales", people: ["grace", "hedy"], allowsGuests: true }, as("ada"));
  const entry = { conversation: room.id, recipient: { kind: "target", id: sales.id }, operation: "enable-sales" };
  const create = () => call<ForwardRuleView>("chat.forwardrule.create", entry, as("ada"));
  const first = await create();
  assert.equal(first.version, 1);
  assert.deepEqual(first.destinations, [{ recipient: entry.recipient, name: "Slack · #sales" }]);
  assert.deepEqual(await create(), first);
  assert.equal(registry.definitions().find(cap => cap.id === "chat.forwardrule.create")?.openWorld, true);
  const listed = (actor: ExecutionContext) => call<{ rules: ForwardRuleView[] }>("chat.forwardrule.list", { conversation: room.id }, actor);
  assert.deepEqual((await listed(as("grace"))).rules, [first]);
  assert.equal(await refusal(listed(as("bob"))), "not_found");
  assert.equal(await refusal(call("chat.forwardrule.create", { ...entry, operation: "not-manager" }, as("grace"))), "forbidden");
  assert.equal(await refusal(call("chat.forwardrule.supervise", {}, as("grace"))), "forbidden");
  const admin = { ...as("bob"), role: "admin" as const };
  assert.deepEqual((await call<{ rules: ForwardRuleView[] }>("chat.forwardrule.supervise", {}, admin)).rules, [first]);
  const paused = await call<ForwardRuleView>("chat.forwardrule.pause", { rule: first.rule.id, expectedVersion: 1 }, admin);
  assert.equal(paused.rule.paused?.by, "bob");
  assert.equal(await refusal(call("chat.forwardrule.resume", { rule: first.rule.id, expectedVersion: 2 }, admin)), "not_found");
  assert.equal(await refusal(call("chat.forwardrule.resume", { rule: first.rule.id, expectedVersion: 1 }, as("ada"))), "conflict");
  const resume = () => call<ForwardRuleView>("chat.forwardrule.resume", { rule: first.rule.id, expectedVersion: 2 }, as("ada"));
  const offered = async () => (await call<RecipientSearchResult>("chat.recipient.search", { purpose: "rule", from: room.id, kinds: ["target"] }, as("ada"))).results.map(result => result.id);
  settingsValues[forwardPolicySettings.scope] = "groups";
  assert.deepEqual(await offered(), []);
  assert.equal(await refusal(resume()), "forbidden");
  settingsValues[forwardPolicySettings.scope] = "all";
  settingsValues[forwardPolicySettings.guests] = false;
  assert.equal(await refusal(resume()), "forbidden");
  settingsValues[forwardPolicySettings.guests] = true;
  settingsValues[forwardPolicySettings.destinations] = [forwardDestinationKey("other", sales.id)];
  assert.equal(await refusal(resume()), "forbidden");
  settingsValues[forwardPolicySettings.destinations] = [forwardDestinationKey(room.id, sales.id)];
  assert.deepEqual(await offered(), [sales.id]);
  assert.equal((await resume()).rule.state, "active");
  await call("chat.forwardrule.remove", { rule: first.rule.id, expectedVersion: 3 }, admin);
  assert.deepEqual((await listed(as("grace"))).rules, []);
  assert.equal(await refusal(create()), "conflict");
});

test("BAT-05: one outside delivery at a time, with revocation through pending dispatch and encryption", async t => {
  const target: ChatTarget = { id: "sales", platform: "slack", connection: "webhook", kind: "conversation", display: { platform: "Slack", conversation: "#sales" }, can: { ...webhookAbilities } };
  const queue = new Map<string, { actor: ExecutionContext; use: ChatTargetUse }>();
  const targets: ChatTargets = { mine: async () => [], conversations: async () => [target], people: async () => [], get: async () => [{ ...target, routingVersion: "destination-1" }],
    async send(actor, ids, _text, use) {
      assert.deepEqual(ids, ["sales"]);
      assert.equal(use.purpose, "rule");
      assert.equal(actor.actor.kind, "system");
      assert.equal(actor.actor.id, `rule:${use.rule?.id}`);
      queue.set(use.delivery!, { actor, use });
      return [{ target: "sales", task: use.delivery! }];
    } };
  const { call, deliveries, repository, ruleNotices, roles, of } = withDirectory({}, targets);
  const room = await call<ConversationView>("chat.conversation.create", { kind: "space", name: "Sales", people: ["grace", "bob"] }, as("ada"));
  await call("chat.member.update", { conversation: room.id, user: "bob", role: "manager" }, as("ada"));
  const posted = (text: string) => call<ChatMessage>("chat.message.send", { conversation: room.id, text }, as("grace"));
  await posted("Earlier private history");
  const made = await call<ForwardRuleView>("chat.forwardrule.create", { conversation: room.id, operation: "stand-up-orders", recipient: { kind: "target", id: "sales" } }, as("ada"));
  const first = await posted("First new message"), second = await posted("Second new message");
  const drain = () => deliveries.changed("acme", room.id, made.rule.id);
  await Promise.all([drain(), drain()]);
  assert.equal(queue.size, 1);
  const earliest = [...queue.values()][0];
  assert.equal(earliest.use.message, first.id);
  assert.deepEqual(await deliveries.resolve(earliest.actor, target.id, earliest.use.review!), { text: "First new message" });
  await drain();
  assert.equal(queue.size, 1);
  await Promise.all([deliveries.finished(earliest.actor, target.id, earliest.use.review!, { sent: true }), deliveries.finished(earliest.actor, target.id, earliest.use.review!, { sent: true })]);
  await drain();
  assert.equal(queue.size, 2);
  const next = [...queue.values()][1];
  assert.equal(next.use.message, second.id);
  const admin = { ...as("bob"), role: "admin" as const };
  await call("chat.forwardrule.pause", { rule: made.rule.id, expectedVersion: 1 }, admin);
  assert.equal(await deliveries.resolve(next.actor, target.id, next.use.review!), undefined);
  await deliveries.finished(next.actor, target.id, next.use.review!, { sent: false, why: "not_allowed" });
  await posted("During pause");
  await call("chat.forwardrule.resume", { rule: made.rule.id, expectedVersion: 2 }, as("ada"));
  await drain();
  assert.equal(queue.size, 2);
  await posted("After resume");
  await drain();
  const third = [...queue.values()][2];
  assert.deepEqual(await deliveries.resolve(third.actor, target.id, third.use.review!), { text: "After resume" });
  const before = await repository.conversation("acme", room.id);
  await repository.putConversation({ ...before!, encrypted: true });
  const write = repository.atomically.bind(repository);
  const waiting = t.mock.method(repository, "atomically", <T>(workspace: string, change: (store: typeof repository) => Promise<T>) => {
    roles.delete("bob"); // The member leaves while the stop is waiting to enter the write transaction.
    return write(workspace, change);
  });
  assert.equal(await deliveries.resolve(third.actor, target.id, third.use.review!), undefined);
  assert.equal((await repository.forwardingRule("acme", made.rule.id))?.rule.stopped?.why, "encrypted");
  waiting.mock.restore();
  const stopped = of("chat.forwardrule.changed").filter(row => (row.data as { state: string }).state === "stopped");
  assert.equal(stopped.length, 1);
  assert.deepEqual(ruleNotices.map(notice => [notice.recipients, notice.body?.id, notice.link]), [[["ada"], "chat.ruleStopped.encrypted", `/#/chat/c/${room.id}`]]);
});

test("BAT-05: a space paused while Matrix prepares its request receives no native copy", async () => {
  const { chat, provider, call, settings, registry } = withDirectory();
  const makeSpace = (name: string) => call<ConversationView>("chat.conversation.create", { kind: "space", name, people: ["grace"] }, as("ada"));
  const source = await makeSpace("Native source"), destination = await makeSpace("Native destination");
  const made = await call<ForwardRuleView>("chat.forwardrule.create", { conversation: source.id, operation: "held-native-rule", recipient: { kind: "conversation", id: destination.id } }, as("ada"));
  const forward = chatForwarding({ chat, settings, registry, targets: () => undefined });
  let entered!: () => void, release!: () => void;
  const preparing = new Promise<void>(resolve => { entered = resolve; });
  const paused = new Promise<void>(resolve => { release = resolve; });
  const deliveries = forwardRuleDeliveries(chat, forward, {
    ...provider,
    async send(...args) { entered(); await paused; return provider.send(...args); },
  }, () => undefined);
  await call("chat.message.send", { conversation: source.id, text: "Native proposal under a revoked rule" }, as("grace"));
  const work = deliveries.changed("acme", source.id, made.rule.id);
  try {
    await preparing;
    await call("chat.forwardrule.pause", { rule: made.rule.id, expectedVersion: 1 }, as("ada"));
  } finally { release(); await work; }
  const messages = await call<{ messages: ChatMessage[] }>("chat.message.list", { conversation: destination.id }, as("grace"));
  assert.equal(messages.messages.filter(post => post.text === "Native proposal under a revoked rule").length, 0);
});

test("an older delivery that retries after a native send leaves the next position active", async t => {
  const { chat, provider, call, settings, registry, repository } = withDirectory();
  const room = (name: string) => call<ConversationView>("chat.conversation.create", { kind: "space", name, people: ["grace"] }, as("ada"));
  const source = await room("Source"), target = await room("Destination");
  const { rule } = await call<ForwardRuleView>("chat.forwardrule.create", { conversation: source.id, operation: "replayed-position", recipient: { kind: "conversation", id: target.id } }, as("ada"));
  const forward = chatForwarding({ chat, settings, registry, targets: () => undefined });
  const deliveries = forwardRuleDeliveries(chat, forward, provider, () => undefined);
  const deliver = () => deliveries.changed("acme", source.id, rule.id);
  const post = (text: string) => call("chat.message.send", { conversation: source.id, text }, as("grace"));

  await post("First");
  const send = provider.send.bind(provider);
  // A second worker completes the same receipt before the first worker's final authorization.
  t.mock.method(provider, "send", async (...args: Parameters<typeof send>) => { await deliver(); return send(...args); }, { times: 1 });
  await deliver();
  assert.equal((await repository.forwardingRule("acme", rule.id))?.rule.state, "active");
  await post("Next");
  await deliver();
  const { messages } = await call<{ messages: ChatMessage[] }>("chat.message.list", { conversation: target.id }, as("grace"));
  assert.deepEqual(messages.filter(message => !message.notice).map(message => message.text), ["First", "Next"]);
});

test("BAT-06: after source encryption a held flow cannot deliver earlier plaintext to a native room", async t => {
  const { chat, provider, call, settings, registry, drive, repository } = withDirectory();
  const flow = flowMessages({ chat, isOn: async () => true, registry, authorization: drive.authorization,
    documents: { ...drive.documents, metadata: async (_caller, id) => ({ id, kind: "flow", name: "Quotes", mine: false, starred: false }) },
    forward: chatForwarding({ chat, settings, registry, targets: () => undefined }), targets: () => undefined });
  registry.register(flow.capabilities);
  const room = (name: string) => call<ConversationView>("chat.conversation.create", { kind: "space", name, people: ["grace"] }, as("ada"));
  const source = await room("Original plaintext"), destination = await room("Native recipient");
  const posted = await chat.send(as("ada"), { conversation: source.id, text: "An already read quote" });
  const read = await chat.message(as("ada"), { conversation: source.id, message: posted.id });
  const context: ExecutionContext = { ...as("ada"), channel: "automation", idempotencyKey: "quoted-order",
    flowStep: { file: "quote-flow", event: { type: "chat.message.created", subject: source.id } } };
  let entered!: () => void, resume!: () => void;
  const preparing = new Promise<void>(resolve => { entered = resolve; });
  const release = new Promise<void>(resolve => { resume = resolve; });
  const send = provider.send.bind(provider);
  t.mock.method(provider, "send", async (...args: Parameters<typeof send>) => { entered(); await release; return send(...args); });
  const dispatch = call("chat.flowmessage.send", { recipients: [{ kind: "conversation", id: destination.id }], text: read.text }, context);
  const stored = (await repository.conversation("acme", source.id))!;
  try { await preparing; await repository.putConversation({ ...stored, encrypted: true }); }
  finally { resume(); }
  assert.equal(await refusal(dispatch), "forbidden");
  const result = await chat.messages(as("grace"), { conversation: destination.id });
  assert.ok(!result.messages.some(message => message.text === read.text));
});
