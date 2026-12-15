import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { ChatMessage, ConversationView } from "@open-workspace/chat-contracts";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { standInModels } from "./space-agent.testing.ts";
import { as, chatFor, startHomeserver } from "./testing-setup.ts";

/*
 * A space's decision log (CA5; AGH-243, AGH-227; the owner's answers of 2026-12-04, items 10 and 12; HAT-91), through
 * Chat's capabilities, against the Matrix stand-in, the stand-ins of the keeper and the run, the models module's
 * stand-in and a stand-in of Office's two capabilities that the log is written with: a document is its lines, and a
 * change an agent makes to a document whose owner asked for review goes to its worktree. The same with Office itself,
 * over HTTP and MCP on both databases, is apps/api/src/chat-space-summaries.test.ts.
 */

let homeserver: Awaited<ReturnType<typeof startHomeserver>>;
before(async () => { homeserver = await startHomeserver(); });
after(async () => { await homeserver.stop(); });

type Page = { messages: ChatMessage[] };

function office() {
  const docs = new Map<string, { name: string; lines: string[]; worktree: string[] }>();
  const reviewed = new Set<string>();
  const base = { module: "office", version: 1, execution: "inline", openWorld: false, channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["write"] } } as const;
  const create: CapabilityDefinition = { ...base, id: "office.document.create", kind: "command", effect: "write", idempotent: false, description: "Makes a document.", acts: [{ act: "create", resource: "drive.file" }],
    input: { type: "object", properties: { kind: { type: "string" }, name: { type: "string" } } }, output: { type: "object", properties: { id: { type: "string" } } } };
  const write: CapabilityDefinition = { ...base, id: "office.doc.write", kind: "command", effect: "write", idempotent: false, description: "Writes text.", acts: [{ act: "edit", resource: "drive.file", target: "id" }],
    input: { type: "object", properties: { id: { type: "string" }, text: { type: "string" }, mode: { type: "string" } } }, output: { type: "string" } };
  const calls: { id: string; actor: string; agent?: string }[] = [];
  return {
    docs, reviewed, calls,
    review: { holds: async (context: ExecutionContext, file: string) => reviewed.has(file) && Boolean(context.actor.agent) },
    capabilities(world: { drive: { add(id: string, owner: string, name: string): void } }) {
      return [
        { definition: create, async run(input: Record<string, unknown>, context: ExecutionContext) {
          calls.push({ id: create.id, actor: context.actor.id, ...(context.actor.agent ? { agent: context.actor.agent.id } : {}) });
          const id = `doc-${docs.size + 1}`;
          docs.set(id, { name: String(input.name), lines: [], worktree: [] });
          world.drive.add(id, context.actor.id, String(input.name));
          return { id };
        } },
        { definition: write, async run(input: Record<string, unknown>, context: ExecutionContext) {
          calls.push({ id: write.id, actor: context.actor.id, ...(context.actor.agent ? { agent: context.actor.agent.id } : {}) });
          const doc = docs.get(String(input.id))!;
          // An agent's change to a document held for review goes to its worktree (AGP-050); appending adds at the end.
          (reviewed.has(String(input.id)) && context.actor.agent ? doc.worktree : doc.lines).push(String(input.text));
          return doc.lines.join("\n");
        } },
      ];
    },
  };
}

test("two decisions are in the log with their threads; Ada's edit is kept when the next is added; with review on the addition is in a worktree (HAT-91)", async () => {
  const models = standInModels();
  const docs = office();
  const world = chatFor(homeserver.url, {}, { agents: { ada: { id: "agent-ada", name: "Mochi" } }, models: models.port, review: docs.review });
  world.registry.register(docs.capabilities(world) as never);
  const sales = await world.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Sales", people: ["grace", "bob"] }, as("ada"));
  const { delegation } = await world.call<{ delegation: { id: string; revision: number; free: string[]; ask: string[] } }>("chat.agent.appoint", { conversation: sales.id, duties: ["summaries"] }, as("ada"));
  await world.call("chat.agent.mode.set", { conversation: sales.id, mode: "managed" }, as("ada"));
  const decide = async (question: string, decision: string, who: string) => {
    const root = await world.call<ChatMessage>("chat.message.send", { conversation: sales.id, text: question }, as("grace"));
    await world.call("chat.message.send", { conversation: sales.id, thread: root.id, text: decision }, as(who));
    await world.call("chat.thread.resolve", { conversation: sales.id, thread: root.id }, as("grace"));
    await world.deliver();
    return root;
  };

  // By default adding to the log is a proposal (AGH-227): nothing is added while the managers have not set it to be done.
  assert.ok(delegation.ask.includes("chat.agent.decision"));
  const first = await decide("Which price for renewals?", "We decided on a 5 percent increase", "ada");
  // The quiet thread's task runs too, and closes nothing: the thread was resolved.
  const refused = (await world.summariesDue(Infinity) as { added?: boolean; error?: Error }[]).find((result) => result && typeof result === "object" && "error" in result)!;
  assert.match(String(refused.error?.message), /asks a manager of the space/);
  assert.equal(docs.docs.size, 0);

  // Ada, who appointed it, sets it to be done; the task runs again and the log is made, posted as a card, and filled.
  await world.delegations.port.update(as("ada"), delegation.id, delegation.revision,
    { free: [...delegation.free, "chat.agent.decision"], ask: delegation.ask.filter((each) => each !== "chat.agent.decision") });
  // The proposal's task runs again, as the queue runs a task that waited for its decision.
  world.queued.push({ kind: "chat.agent.decision.due", task: { conversation: sales.id, thread: first.id, decision: "We decided on a 5 percent increase", by: "Ada Lovelace" }, runAfter: 0, key: "again" });
  await world.summariesDue(Infinity);
  assert.equal(docs.docs.size, 1);
  const [[file, log]] = [...docs.docs];
  assert.equal(log.name, "Decision log · Sales");
  assert.equal(log.lines.length, 1);
  assert.match(log.lines[0], new RegExp(`^\\d{4}-\\d{2}-\\d{2} · We decided on a 5 percent increase · Decided by Ada Lovelace · #/chat/c/${sales.id}/t/${first.id}$`));
  // Made and written as the agent, never as its person alone.
  assert.ok(docs.calls.every((call) => call.actor === "ada" && call.agent === "agent-ada"));
  // The card shares it with the conversation as "can edit": a member who could not open it now can, and reads the card so.
  const card = (await world.call<Page>("chat.message.list", { conversation: sales.id }, as("bob"))).messages.find((message) => message.files.some((each) => each.id === file))!;
  assert.equal(card.sender.id, "agent-ada");
  assert.deepEqual(card.files.map((each) => [each.id, each.state, each.shared]), [[file, "ok", "editor"]]);
  assert.ok(await world.drive.documents.allowed({ workspace: "acme", user: "bob" } as never, file, "read"));

  // Ada edits the first entry; the second decision is added after it, and her edit stays (RTC-047).
  log.lines[0] = log.lines[0].replace("5 percent", "5 percent, from March");
  const second = await decide("Who runs the offsite?", "We decided that Grace runs the offsite", "bob");
  await world.summariesDue(Infinity);
  assert.equal(log.lines.length, 2);
  assert.ok(log.lines[0].includes("5 percent, from March"), "a person's edit was overwritten");
  assert.ok(log.lines[1].includes("We decided that Grace runs the offsite") && log.lines[1].includes(`/t/${second.id}`));
  // One card: the log is posted once.
  assert.equal((await world.call<Page>("chat.message.list", { conversation: sales.id }, as("bob"))).messages.filter((message) => message.files.length).length, 1);

  // With review on, the agent's next addition waits in its worktree; the log itself is unchanged.
  docs.reviewed.add(file);
  await decide("Which booth?", "We decided on booth B", "grace");
  await world.summariesDue(Infinity);
  assert.equal(log.lines.length, 2);
  assert.equal(log.worktree.length, 1);
  assert.ok(log.worktree[0].includes("We decided on booth B"));
  assert.deepEqual((await world.repository.decisions("acme", sales.id)).map((entry) => [entry.thread === first.id, Boolean(entry.worktree)]), [[true, false], [false, false], [false, true]]);
  assert.deepEqual(world.of("chat.decision.logged").map((event) => (event.data as { worktree?: boolean }).worktree ?? false), [false, false, true]);
  // A thread's decision is added once, however often its task runs.
  world.queued.push({ kind: "chat.agent.decision.due", task: { conversation: sales.id, thread: second.id, decision: "Again", by: "Bob" }, runAfter: 0, key: "twice" });
  await world.summariesDue(Infinity);
  assert.equal(log.lines.length + log.worktree.length, 3);
});

test("a person shares a post's files with the conversation as they send it, only files they may share (CHAT-041)", async () => {
  const world = chatFor(homeserver.url);
  const sales = await world.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Sales", people: ["grace", "bob"] }, as("ada"));
  world.drive.add("f-plan", "grace", "Plan");
  assert.equal(await world.drive.documents.allowed({ workspace: "acme", user: "bob" } as never, "f-plan", "read"), false);
  const sent = await world.call<ChatMessage>("chat.message.send", { conversation: sales.id, text: "The plan", files: ["f-plan"], share: "viewer" }, as("grace"));
  assert.deepEqual(sent.files.map((card) => [card.state, card.shared]), [["ok", "viewer"]]);
  // Bob can open it now, through the conversation, and reads the card so.
  assert.equal(await world.drive.documents.allowed({ workspace: "acme", user: "bob" } as never, "f-plan", "read"), true);
  const [seen] = (await world.call<Page>("chat.message.list", { conversation: sales.id }, as("bob"))).messages.filter((message) => message.files.length);
  assert.deepEqual(seen.files.map((card) => card.shared), ["viewer"]);
  // Bob may open it but not share it: sending it shared is refused, and nothing is posted.
  await assert.rejects(world.call("chat.message.send", { conversation: sales.id, text: "Again", files: ["f-plan"], share: "editor" }, as("bob")), /cannot share/);
  assert.equal((await world.call<Page>("chat.message.list", { conversation: sales.id }, as("bob"))).messages.filter((message) => message.files.length).length, 1);
});

test("conversation file cards can grant comments without downgrading an editor (CHAT-041)", async () => {
  const world = chatFor(homeserver.url);
  const room = await world.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Review", people: ["bob"] }, as("ada"));
  world.drive.add("proposal", "ada", "Proposal");
  const send = (share: string) => world.call<ChatMessage>("chat.message.send", {
    conversation: room.id, text: "Review", files: ["proposal"], share,
  }, as("ada"));
  assert.equal((await send("commenter")).files[0].shared, "commenter");
  const list = await world.call<Page>("chat.message.list", { conversation: room.id }, as("bob"));
  assert.ok(list.messages.some((message) => message.files.some((card) => card.shared === "commenter")));
  await send("editor");
  await send("commenter");
  assert.equal(await world.drive.documents.allowed({ workspace: "acme", user: "bob" } as never, "proposal", "edit"), true);
  await assert.rejects(send("manager"));
});

test("the decision log pointer survives stopping and re-appointing the space agent", async () => {
  const models = standInModels();
  const docs = office();
  const world = chatFor(homeserver.url, {}, { agents: { ada: { id: "agent-ada", name: "Mochi" } }, models: models.port, review: docs.review });
  world.registry.register(docs.capabilities(world) as never);
  const sales = await world.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Sales", people: ["grace", "bob"] }, as("ada"));
  const appointAndFree = async () => {
    const { delegation } = await world.call<{ delegation: { id: string; revision: number; free: string[]; ask: string[] } }>("chat.agent.appoint", { conversation: sales.id, duties: ["summaries"] }, as("ada"));
    await world.call("chat.agent.mode.set", { conversation: sales.id, mode: "managed" }, as("ada"));
    await world.delegations.port.update(as("ada"), delegation.id, delegation.revision,
      { free: [...delegation.free, "chat.agent.decision"], ask: delegation.ask.filter((each) => each !== "chat.agent.decision") });
  };
  await appointAndFree();
  const root1 = await world.call<ChatMessage>("chat.message.send", { conversation: sales.id, text: "First question?" }, as("grace"));
  await world.call("chat.message.send", { conversation: sales.id, thread: root1.id, text: "We decided on option A" }, as("ada"));
  await world.call("chat.thread.resolve", { conversation: sales.id, thread: root1.id }, as("grace"));
  await world.deliver();
  await world.summariesDue(Infinity);
  assert.equal(docs.docs.size, 1);
  const [firstFile] = [...docs.docs.keys()];

  // Stop and re-appoint the agent: the space keeps its decision log pointer and appends to the same document.
  await world.call("chat.agent.stop", { conversation: sales.id }, as("ada"));
  await appointAndFree();
  assert.equal((await world.repository.spaceAgent("acme", sales.id))?.decisionLog?.file, firstFile);
  const root2 = await world.call<ChatMessage>("chat.message.send", { conversation: sales.id, text: "Second question?" }, as("grace"));
  await world.call("chat.message.send", { conversation: sales.id, thread: root2.id, text: "We decided on option B" }, as("bob"));
  await world.call("chat.thread.resolve", { conversation: sales.id, thread: root2.id }, as("grace"));
  await world.deliver();
  await world.summariesDue(Infinity);
  assert.equal(docs.docs.size, 1, "re-appointing the agent must not lose the decision log pointer and create a second file");
  assert.equal(docs.docs.get(firstFile)!.lines.length, 2);
});

test("a rejected authorize or failed send leaves no Drive grant, and sendAsAgent checks share as the run context", async () => {
  const world = chatFor(homeserver.url);
  const sales = await world.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Sales", people: ["grace", "bob"] }, as("ada"));
  world.drive.add("f-person", "grace", "Grace Plan");
  world.drive.add("f-agent", "ada", "Ada Log");

  // Person send whose authorize() rejects must leave no Drive grant on f-person.
  await assert.rejects(
    world.chat.send(as("grace"), { conversation: sales.id, text: "Sharing", files: ["f-person"], share: "viewer" }, undefined, async () => {
      throw new WorkspaceError("forbidden", "Refused before send.");
    }),
    (error: WorkspaceError) => error.code === "forbidden",
  );
  assert.equal(await world.drive.documents.allowed({ workspace: "acme", user: "bob" } as never, "f-person", "read"), false);

  // Agent send whose authorize() rejects (e.g. revoked appointment) must leave no Drive grant on f-agent.
  const personalRun: ExecutionContext = { ...as("ada"), actor: { ...as("ada").actor, agent: { id: "agent-ada", name: "Mochi", onItsOwn: true } }, channel: "automation" };
  await assert.rejects(
    world.chat.sendAsAgent(personalRun, { conversation: sales.id, text: "Decision log", files: ["f-agent"], share: "editor" },
      { id: "agent-ada", name: "Mochi", reader: "ada" }, async () => {
        throw new WorkspaceError("forbidden", "The agent's appointment ended.");
      }),
    (error: WorkspaceError) => error.code === "forbidden",
  );
  assert.equal(await world.drive.documents.allowed({ workspace: "acme", user: "bob" } as never, "f-agent", "read"), false);

  // Without cardsAsReader, sendAsAgent checks files and sharing as the run context (svc-helper), never as agent.reader (ada).
  const orgRun: ExecutionContext = { workspace: "acme", actor: { id: "svc-helper", name: "Helper", kind: "service" }, scopes: ["read", "write"], channel: "automation", requestId: "r-org" };
  await assert.rejects(
    world.chat.sendAsAgent(orgRun, { conversation: sales.id, text: "Ada's file", files: ["f-agent"], share: "editor" },
      { id: "svc-helper", name: "Helper", reader: "ada", organization: true }, async () => {}),
    (error: WorkspaceError) => error.code === "forbidden",
  );
  assert.equal(await world.drive.documents.allowed({ workspace: "acme", user: "bob" } as never, "f-agent", "read"), false);

  // If the provider fails after authorize() succeeded, any newly created Drive grant is rolled back.
  let sawGrantDuringSend = false;
  const realSend = world.provider.send;
  world.provider.send = async (...args) => {
    await args[5]?.();
    sawGrantDuringSend = await world.drive.documents.allowed({ workspace: "acme", user: "bob" } as never, "f-agent", "read");
    throw new WorkspaceError("unavailable", "Homeserver unreachable.");
  };
  try {
    await assert.rejects(
      world.chat.sendAsAgent(personalRun, { conversation: sales.id, text: "Decision log", files: ["f-agent"], share: "editor" },
        { id: "agent-ada", name: "Mochi", reader: "ada" }, async () => {}),
      (error: WorkspaceError) => error.code === "unavailable",
    );
  } finally {
    world.provider.send = realSend;
  }
  assert.equal(sawGrantDuringSend, true);
  assert.equal(await world.drive.documents.allowed({ workspace: "acme", user: "bob" } as never, "f-agent", "read"), false);
});

test("sendAsAgent enforces chat.fileSharing policy when posting files (BP33)", async () => {
  const world = chatFor(homeserver.url, { "chat.fileSharing": "off" });
  const sales = await world.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Sales", people: ["grace", "bob"] }, as("ada"));
  world.drive.add("f-agent-blocked", "ada", "Ada Blocked");
  const personalRun: ExecutionContext = { ...as("ada"), actor: { ...as("ada").actor, agent: { id: "agent-ada", name: "Mochi", onItsOwn: true } }, channel: "automation" };
  await assert.rejects(
    world.chat.sendAsAgent(personalRun, { conversation: sales.id, text: "Blocked file", files: ["f-agent-blocked"] },
      { id: "agent-ada", name: "Mochi", reader: "ada" }, async () => {}),
    (error: WorkspaceError) => error.code === "forbidden" && /file sharing/i.test(error.message),
  );
});
