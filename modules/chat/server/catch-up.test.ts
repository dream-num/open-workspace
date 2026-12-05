import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { CatchUp, ChatMessage, ConversationView } from "@open-workspace/chat-contracts";
import { WorkspaceError } from "@open-workspace/core/errors";
import { CATCH_UP_POINTS, pointsOf } from "./catch-up.ts";
import { standInModels } from "./space-agent.testing.ts";
import { as, chatFor, startHomeserver } from "./testing-setup.ts";

/*
 * A reader's private catch-up on their unread messages (CA5; AGH-240, AGH-306; HAT-88), through Chat's capability,
 * against the Matrix stand-in, the stand-ins of the keeper and the run, and a stand-in of the models module that quotes
 * each message it was given. The same over HTTP and MCP on both databases is apps/api/src/chat-space-summaries.test.ts.
 */

let homeserver: Awaited<ReturnType<typeof startHomeserver>>;
before(async () => { homeserver = await startHomeserver(); });
after(async () => { await homeserver.stop(); });

const agents = { ada: { id: "agent-ada", name: "Mochi" } };

async function space(duties = ["answering", "summaries"]) {
  const models = standInModels();
  const world = chatFor(homeserver.url, {}, { agents, models: models.port });
  const sales = await world.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Sales", people: ["grace", "bob"] }, as("ada"));
  await world.call("chat.agent.appoint", { conversation: sales.id, duties }, as("ada"));
  const send = (text: string, who: string, thread?: string) => world.call<ChatMessage>("chat.message.send", { conversation: sales.id, text, ...(thread ? { thread } : {}) }, as(who));
  const catchUp = (who: string) => world.call<CatchUp>("chat.agent.catchup", { conversation: sales.id }, as(who));
  return { ...world, sales, models, send, catchUp };
}

test("Mei's forty unread messages are summarized for her alone, with links, from what she may read (HAT-88)", async () => {
  const world = await space();
  // Before Mei is added: what she is never given.
  for (let index = 0; index < 3; index++) await world.send(`Before Mei: the old pricing plan ${index}`, "grace");
  await world.call("chat.member.add", { conversation: world.sales.id, people: ["mei"], history: { mode: "none" } }, as("ada"));
  const sent: ChatMessage[] = [];
  for (let index = 0; index < 40; index++) sent.push(await world.send(`Update ${index + 1} on the quote`, index % 2 ? "grace" : "bob"));
  const before = (await world.call<{ messages: ChatMessage[] }>("chat.message.list", { conversation: world.sales.id }, as("bob"))).messages.length;

  const mine = await world.catchUp("mei");
  assert.equal(mine.count, 40);
  assert.equal(mine.points.length, CATCH_UP_POINTS);
  assert.deepEqual(mine.points[0], { text: "Bob Kahn: Update 1 on the quote", links: [{ message: sent[0].id }] });
  // One call, the reader's own, with nothing from before her history's start.
  assert.equal(world.models.calls.length, 1);
  const [call] = world.models.calls;
  assert.deepEqual([call.use, call.actor, call.agent], ["chat.catchUp", "mei", undefined]);
  assert.ok(!call.prompt.includes("old pricing plan"), "a message from before Mei's history reached the model");
  assert.equal((JSON.parse(call.prompt) as { messages: unknown[] }).messages.length, 40);
  // Nothing is posted: the catch-up is hers alone.
  assert.equal((await world.call<{ messages: ChatMessage[] }>("chat.message.list", { conversation: world.sales.id }, as("bob"))).messages.length, before);

  // Read, nothing is unread: no model is asked (AGH-306).
  await world.call("chat.read.mark", { conversation: world.sales.id }, as("mei"));
  assert.deepEqual(await world.catchUp("mei"), { conversation: world.sales.id, count: 0, points: [] });
  assert.equal(world.models.calls.length, 1);
});

test("a reply in a followed thread links to its thread; what the model names that it was not given is dropped", async () => {
  const world = await space();
  const root = await world.send("Who sends the quote?", "grace");
  await world.send("I will, on Friday.", "bob", root.id);
  world.models.state.answer = (_use, given) => ({ points: [
    { text: "Bob sends the quote on Friday.", messages: [(given.messages as unknown[]).length, 99] },
    { text: "Invented.", messages: [0, 99] },
    { text: " ", messages: [1] },
  ] });
  const caught = await world.catchUp("grace");
  // Grace follows the thread she started: Bob's reply is unread to her and links to its thread.
  assert.deepEqual(caught.points, [{ text: "Bob sends the quote on Friday.", links: [{ message: (await world.call<{ messages: ChatMessage[] }>("chat.message.list", { conversation: world.sales.id, thread: root.id }, as("grace"))).messages.at(-1)!.id, thread: root.id }] }]);
  assert.deepEqual(pointsOf({ points: "nonsense" }, []), []);
});

test("a catch-up is offered only in a space whose agent makes summaries, and only while its use is on (AGH-034)", async () => {
  const world = await space(["answering"]);
  await world.send("Hello", "grace");
  await assert.rejects(world.catchUp("bob"), (error: WorkspaceError) => error.code === "precondition_failed" && /summaries/.test(error.message));
  // A direct conversation has no agent.
  const direct = await world.call<ConversationView>("chat.conversation.create", { kind: "direct", people: ["bob"] }, as("grace"));
  await assert.rejects(world.call("chat.agent.catchup", { conversation: direct.id }, as("bob")), (error: WorkspaceError) => error.code === "precondition_failed");
  // Not a member: nothing of the space is told.
  await assert.rejects(world.call("chat.agent.catchup", { conversation: world.sales.id }, as("lee")), (error: WorkspaceError) => error.code === "not_found");
  // Summaries on, the feature off: refused with the reason before anything is read.
  const revision = (await world.call<{ agent: { revision: number } }>("chat.agent.get", { conversation: world.sales.id }, as("ada"))).agent.revision;
  await world.call("chat.agent.update", { conversation: world.sales.id, revision, duties: ["answering", "summaries"] }, as("ada"));
  world.models.state.available["chat.catchUp"] = { state: "not_enabled", reason: "Catch-up in Chat is turned off." };
  await assert.rejects(world.catchUp("bob"), (error: WorkspaceError) => error.code === "not_enabled" && error.message === "Catch-up in Chat is turned off.");
  assert.equal(world.models.calls.length, 0);
  // The space's view tells the page that its agent makes summaries.
  const view = await world.call<ConversationView>("chat.conversation.get", { conversation: world.sales.id }, as("bob"));
  assert.equal(view.agent?.summaries, true);
});

test("a catch-up refuses once the space agent's appointment ran out and settles its record", async () => {
  let clock = 1_000_000;
  const models = standInModels();
  const world = chatFor(homeserver.url, {}, { agents, models: models.port, now: () => clock });
  const sales = await world.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Sales", people: ["grace", "bob"] }, as("ada"));
  await world.call("chat.agent.appoint", { conversation: sales.id, duties: ["summaries"], duration: "P1D" }, as("ada"));
  await world.call("chat.message.send", { conversation: sales.id, text: "Update while appointed" }, as("grace"));
  clock += 2 * 86_400_000;
  await assert.rejects(world.call("chat.agent.catchup", { conversation: sales.id }, as("bob")), (error: WorkspaceError) => error.code === "precondition_failed");
  assert.equal(models.calls.length, 0);
  const stored = await world.repository.spaceAgent("acme", sales.id);
  assert.equal(stored?.delegation, undefined);
  assert.equal(stored?.ended?.reason, "expired");
});

test("catch-up filters protected/unreadable file names and re-checks live file access in authorize (BP33)", async () => {
  const world = await space();
  world.drive.add("f-readable", "ada", "Visible Launch Spec", ["bob"]);
  world.drive.add("f-protected", "ada", "Protected Secret Memo", ["bob"]);
  world.drive.add("f-private", "ada", "Private Executive File");

  let revokeReadable = false;
  let blockProtected = true;
  const baseAllowed = world.drive.documents.allowed;
  world.drive.documents.allowed = async (caller, id, act) => {
    if (id === "f-readable" && caller.user === "bob" && revokeReadable) return false;
    return baseAllowed(caller, id, act);
  };
  world.drive.documents.protect = async (_caller, id) => {
    if (id === "f-protected" && blockProtected) throw new WorkspaceError("forbidden", "File is protected.");
  };

  await world.call("chat.message.send", {
    conversation: world.sales.id,
    text: "Please check these three attached files.",
    files: ["f-readable", "f-protected", "f-private"],
  }, as("ada"));

  await world.catchUp("bob");
  const prompt = world.models.calls.at(-1)!.prompt;
  assert.ok(prompt.includes("Visible Launch Spec"), "readable non-protected file name included");
  assert.ok(!prompt.includes("Protected Secret Memo"), "protected file name MUST NOT leak into model input");
  assert.ok(!prompt.includes("Private Executive File"), "unreadable file name MUST NOT leak into model input");

  // Revoking access to a readable attached file mid-flight during models.generate causes authorize() to reject.
  blockProtected = false;
  world.models.state.answer = (_use, _given) => {
    revokeReadable = true;
    return { points: [{ text: "Summary", messages: [1] }] };
  };
  await assert.rejects(
    world.catchUp("bob"),
    (error: WorkspaceError) => error.code === "forbidden" && /attached file/i.test(error.message),
  );
});
