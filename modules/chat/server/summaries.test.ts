import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { ChatMessage, ConversationView, DigestView } from "@open-workspace/chat-contracts";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import { asksToConclude, conclusionText, digestText, itemsOf } from "./summaries.ts";
import { standInModels } from "./space-agent.testing.ts";
import { as, chatFor, startHomeserver } from "./testing-setup.ts";

/*
 * A space agent's digests and the conclusions of its threads (CA5; AGH-241, AGH-242, AGH-010, AGH-306; HAT-89,
 * HAT-90, HAT-07), through Chat's capabilities, against the Matrix stand-in, the stand-ins of the keeper and the run,
 * and a stand-in of the models module that quotes what it was given. The same over HTTP and MCP on both databases is
 * apps/api/src/chat-space-summaries.test.ts.
 */

let homeserver: Awaited<ReturnType<typeof startHomeserver>>;
before(async () => { homeserver = await startHomeserver(); });
after(async () => { await homeserver.stop(); });

const agents = { ada: { id: "agent-ada", name: "Mochi" } };
const DAY = 86_400_000;
type Page = { messages: ChatMessage[] };

async function space(options: { timeZone?: string } = {}) {
  const models = standInModels();
  let clock = Date.parse("2026-12-03T10:00:00Z");
  const world = chatFor(homeserver.url, {}, { agents, models: models.port, now: () => clock, localization: { uiLocale: "en-US", timeZone: options.timeZone ?? "UTC" } });
  const sales = await world.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Sales", people: ["grace", "bob"] }, as("ada"));
  await world.call("chat.agent.appoint", { conversation: sales.id, duties: ["answering", "summaries"] }, as("ada"));
  const send = (text: string, who: string, thread?: string) => world.call<ChatMessage>("chat.message.send", { conversation: sales.id, text, ...(thread ? { thread } : {}) }, as(who));
  const timeline = async (who = "bob") => (await world.call<Page>("chat.message.list", { conversation: sales.id }, as(who))).messages;
  const thread = async (root: string, who = "bob") => (await world.call<Page>("chat.message.list", { conversation: sales.id, thread: root }, as(who))).messages;
  const fromAgent = (messages: ChatMessage[]) => messages.filter((message) => message.sender.kind === "app");
  return { ...world, sales, models, send, timeline, thread, fromAgent, at: (time: string) => { clock = Date.parse(time); }, now: () => clock };
}

test("the rules and the words of summaries, without a model (AGH-306)", () => {
  for (const text of ["@Mochi can you sum this up?", "Please summarize the thread", "recap please", "总结一下", "tl;dr?"]) assert.equal(asksToConclude(text), true, text);
  for (const text of ["What is the refund window?", "I'll send the quote", "好的"]) assert.equal(asksToConclude(text), false, text);
  assert.deepEqual(itemsOf({ items: [{ kind: "decision", text: "Ship.", messages: [2] }, { kind: "rumor", text: "x", messages: [1] }, { kind: "action", text: "y", messages: [9] }] },
    [{ id: "m1" }, { id: "m2", thread: "t1" }]), [{ kind: "decision", text: "Ship.", thread: "t1" }]);
  assert.equal(digestText("c1", [{ kind: "question", text: "Who reviews?", thread: "t2" }, { kind: "decision", text: "Ship.", thread: "t1" }], false, "2026-12-04"),
    "Daily digest · 2026-12-04\n\nDecisions\n• Ship. #/chat/c/c1/t/t1\n\nOpen questions\n• Who reviews? #/chat/c/c1/t/t2");
  assert.equal(conclusionText({ outcome: "Agreed.", decision: "", actions: [{ who: "Bob", what: "send the quote" }] }, "zh-CN"), "结论\n结果：Agreed.\n分工：\n• Bob：send the quote");
});

test("a daily digest is posted at 09:00 in the organization's zone; a quiet day makes none; Bob gets his in private (HAT-89)", async () => {
  const world = await space({ timeZone: "Asia/Tokyo" });
  const { sales } = world;
  // Managers alone set it, in person; posting needs managed mode, so until then it goes in private.
  await assert.rejects(world.call("chat.digest.set", { conversation: sales.id, frequency: "daily", delivery: "posted" }, as("bob")), (error: WorkspaceError) => error.code === "forbidden");
  const set = await world.call<DigestView>("chat.digest.set", { conversation: sales.id, frequency: "daily", delivery: "posted" }, as("ada"));
  assert.deepEqual([set.frequency, set.delivery, set.at, set.timeZone, set.goes], ["daily", "posted", "09:00", "Asia/Tokyo", "private"]);
  // 09:00 in Tokyo is midnight UTC: the next is the 4th's.
  assert.equal(set.next, Date.parse("2026-12-04T00:00:00Z"));
  await world.call("chat.agent.mode.set", { conversation: sales.id, mode: "managed" }, as("ada"));
  assert.equal((await world.call<DigestView>("chat.digest.get", { conversation: sales.id }, as("grace"))).goes, "posted");

  await world.send("We decided to ship on Friday", "grace");
  await world.send("Who reviews the contract?", "bob");
  await world.call("chat.digest.subscribe", { conversation: sales.id, subscribed: true }, as("bob"));
  await world.deliver();
  assert.deepEqual(await world.summariesDue(Date.parse("2026-12-03T23:59:00Z")), [], "nothing is due before 09:00 there");
  world.at("2026-12-04T00:00:00Z");
  const [made] = await world.summariesDue(world.now()) as { made: boolean; result: { posted?: string; private: number } }[];
  assert.equal(made.made, true);
  assert.equal(made.result.private, 1);
  const [digest] = world.fromAgent(await world.timeline());
  assert.equal(digest.id, made.result.posted);
  assert.equal(digest.sender.id, "agent-ada");
  assert.match(digest.text, /^Daily digest · 2026-12-04\n\nDecisions\n• Grace Hopper: We decided to ship on Friday #\/chat\/c\/[^/]+\/t\/\S+\n\nOpen questions\n• Bob Kahn: Who reviews the contract\? #\/chat/);
  assert.deepEqual(world.of("chat.digest.posted").map((event) => (event.data as { period: string; private: number }).period), ["2026-12-04"]);
  // Bob's own, in private, and he is told; Grace sees none of it.
  const bobs = await world.call<DigestView>("chat.digest.get", { conversation: sales.id }, as("bob"));
  assert.deepEqual(bobs.mine.map((entry) => entry.items.map((item) => item.kind)), [["decision", "question"]]);
  assert.deepEqual((await world.call<DigestView>("chat.digest.get", { conversation: sales.id }, as("grace"))).mine, []);
  assert.ok(world.answerNotices.some((notice) => notice.recipients.includes("bob") && notice.title.id === "chat.digestReady.title"));
  // The next is queued for the 5th; that day nothing is written: no digest, and no model is asked (AGH-306).
  const calls = world.models.calls.length;
  world.at("2026-12-05T00:00:00Z");
  await world.summariesDue(world.now());
  assert.equal(world.fromAgent(await world.timeline()).length, 1);
  assert.equal(world.models.calls.length, calls);
  // The digest's model calls are the agent's, on its appointer's agent (AGH-031).
  assert.ok(world.models.calls.filter((call) => call.use === "chat.spaceSummaries").every((call) => call.actor === "ada" && call.agent === "agent-ada"));
});

test("outside managed mode nothing is posted: the digest goes in private to whoever asked (the owner's answer 5)", async () => {
  const world = await space();
  const { sales } = world;
  await world.call("chat.digest.set", { conversation: sales.id, frequency: "weekly", delivery: "posted" }, as("ada"));
  await world.call("chat.digest.subscribe", { conversation: sales.id, subscribed: true }, as("grace"));
  await world.send("We decided on the blue logo", "bob");
  // Weekly: on the first working day, Monday the 7th, at 09:00 UTC.
  assert.deepEqual(await world.summariesDue(Date.parse("2026-12-06T23:00:00Z")), []);
  world.at("2026-12-07T09:00:00Z");
  await world.summariesDue(world.now());
  assert.deepEqual(world.fromAgent(await world.timeline()), []);
  assert.equal((await world.call<DigestView>("chat.digest.get", { conversation: sales.id }, as("grace"))).mine.length, 1);
  // Turned off, nothing more is queued; an agent cannot set it, nor make one outside its own run.
  await world.call("chat.digest.set", { conversation: sales.id, frequency: "off" }, as("ada"));
  assert.equal((await world.call<DigestView>("chat.digest.get", { conversation: sales.id }, as("ada"))).frequency, undefined);
  assert.deepEqual((await world.summariesDue(Date.parse("2026-12-30T00:00:00Z"))).map((result) => (result as { made: boolean }).made), [false]);
  const agent = { ...as("ada"), actor: { ...as("ada").actor, agent: { id: "agent-ada", name: "Mochi" } } };
  await assert.rejects(world.call("chat.digest.set", { conversation: sales.id, frequency: "daily" }, agent), (error: WorkspaceError) => error.code === "forbidden");
  // Only the agent's own run makes a digest: a person's call is not offered, and the agent's outside its appointment is refused.
  await assert.rejects(world.call("chat.agent.digest", { conversation: sales.id, period: "x" }, as("ada")), /not offered over http/);
  await assert.rejects(world.call("chat.agent.digest", { conversation: sales.id, period: "x" }, { ...agent, channel: "automation" }), (error: WorkspaceError) => error.code === "forbidden");
});

test("a posted digest uses only what every current member may read; the managers see who cannot open a source (HAT-07)", async () => {
  const world = await space();
  const { sales } = world;
  world.drive.add("f-board", "ada", "Board minutes", ["grace", "bob"]);
  world.drive.add("f-plan", "ada", "Launch plan", ["grace", "bob", "mei"]);
  await world.call("chat.digest.set", { conversation: sales.id, frequency: "daily", delivery: "posted" }, as("ada"));
  await world.call("chat.agent.mode.set", { conversation: sales.id, mode: "managed" }, as("ada"));
  await world.send("Before Mei: we decided the secret discount", "grace");
  await world.call("chat.member.add", { conversation: sales.id, people: ["mei"], history: { mode: "none" } }, as("ada"));
  await world.call("chat.message.send", { conversation: sales.id, text: "Attached for the board", files: ["f-board"] }, as("ada"));
  await world.call("chat.message.send", { conversation: sales.id, text: "We decided the launch plan", files: ["f-plan"] }, as("ada"));
  // The board minutes are also a source the managers named; one member cannot open them, and the settings say so.
  const revision = (await world.call<{ agent: { revision: number } }>("chat.agent.get", { conversation: sales.id }, as("ada"))).agent.revision;
  await world.call("chat.agent.update", { conversation: sales.id, revision, sources: [{ type: "drive.file", id: "f-board" }] }, as("ada"));
  const sources = (await world.call<{ agent: { sources: { id: string; unreadableBy?: number }[] } }>("chat.agent.get", { conversation: sales.id }, as("ada"))).agent.sources;
  assert.deepEqual(sources.map((source) => [source.id, source.unreadableBy]), [["f-board", 1]]);
  assert.equal((await world.call<{ agent: { sources: { unreadableBy?: number }[] } }>("chat.agent.get", { conversation: sales.id }, as("grace"))).agent.sources[0].unreadableBy, undefined);

  world.at("2026-12-04T09:00:00Z");
  await world.summariesDue(world.now());
  const [digest] = world.fromAgent(await world.timeline("mei"));
  const prompt = world.models.calls.find((call) => call.use === "chat.spaceSummaries")!.prompt;
  assert.ok(!prompt.includes("secret discount"), "a message from before Mei's history reached the digest");
  // The file Mei cannot open is not named to the model, nor carried by the digest (AGH-010).
  assert.ok(!prompt.includes("Board minutes"), "the name of a file one member cannot open reached the digest");
  assert.ok(prompt.includes("Launch plan"));
  assert.ok(digest.text.includes("We decided the launch plan"));
  assert.ok(!digest.text.includes("secret discount"));
  // Only the file every member may open goes with it.
  assert.deepEqual(digest.files.map((card) => card.id), ["f-plan"]);
});

test("a long thread resolved gets the agent's conclusion as its last reply; in the mode mentioned only on request (HAT-90)", async () => {
  const world = await space();
  const { sales } = world;
  await world.call("chat.agent.mode.set", { conversation: sales.id, mode: "managed" }, as("ada"));
  const root = await world.send("How do we price the renewal?", "grace");
  for (let index = 0; index < 6; index++) await world.send(`Option ${index + 1} has its merits`, index % 2 ? "bob" : "ada", root.id);
  await world.send("We decided on a 5 percent increase", "ada", root.id);
  await world.send("I'll send the quote on Friday", "bob", root.id);
  await world.call("chat.thread.resolve", { conversation: sales.id, thread: root.id }, as("grace"));
  await world.deliver();
  const replies = await world.thread(root.id);
  const last = replies.at(-1)!;
  assert.equal(last.sender.id, "agent-ada");
  assert.equal(last.text, "Conclusion\nOutcome: Settled in 9 messages.\nDecision: We decided on a 5 percent increase\nWho does what:\n• Bob Kahn: I'll send the quote on Friday");
  // Resolved again, or its event delivered twice, the conclusion is posted once.
  await world.call("chat.thread.resolve", { conversation: sales.id, thread: root.id }, as("ada"));
  await world.deliver();
  assert.equal(world.fromAgent(await world.thread(root.id)).length, 1);

  // The mode mentioned: resolving posts nothing; a mention asking to sum up gets the conclusion.
  await world.call("chat.agent.mode.set", { conversation: sales.id, mode: "mentioned" }, as("ada"));
  const other = await world.send("Which venue for the offsite?", "bob");
  await world.send("We decided on the lake house", "grace", other.id);
  await world.call("chat.thread.resolve", { conversation: sales.id, thread: other.id }, as("bob"));
  await world.deliver();
  assert.equal(world.fromAgent(await world.thread(other.id)).length, 0);
  const resource = { workspace: "acme", type: "chat.conversation", id: sales.id };
  await world.call("chat.message.send", { conversation: sales.id, thread: other.id, text: "@Mochi sum this up please", mentions: [{ ref: { kind: "agent", id: "agent-ada", resource }, start: 0, length: 6 }] }, as("grace"));
  await world.deliver();
  const [summed] = world.fromAgent(await world.thread(other.id));
  assert.ok(summed.text.startsWith("Conclusion\nOutcome:"), summed.text);
  assert.ok(summed.text.includes("Decision: We decided on the lake house"));
});

test("a long thread that goes quiet for three days is taken as closed in managed mode (AGH-242)", async () => {
  const world = await space();
  const { sales } = world;
  await world.call("chat.agent.mode.set", { conversation: sales.id, mode: "managed" }, as("ada"));
  const root = await world.send("Plan for the trade fair?", "grace");
  for (let index = 0; index < 9; index++) await world.send(`Idea ${index + 1}`, index % 2 ? "bob" : "grace", root.id);
  await world.deliver();
  // Nine replies are too few; a tenth starts the quiet time again.
  await world.send("We decided on booth B", "ada", root.id);
  await world.deliver();
  assert.equal(world.fromAgent(await world.thread(root.id)).length, 0);
  world.at(new Date(world.now() + 3 * DAY).toISOString());
  await world.summariesDue(world.now());
  const [closed] = world.fromAgent(await world.thread(root.id));
  assert.ok(closed?.text.includes("Decision: We decided on booth B"), closed?.text);
});

test("a posted digest checks more than forty messages in chunks against the same audience, keeping the fiftieth", async () => {
  const world = await space();
  const { sales } = world;
  await world.call("chat.digest.set", { conversation: sales.id, frequency: "daily", delivery: "posted" }, as("ada"));
  await world.call("chat.agent.mode.set", { conversation: sales.id, mode: "managed" }, as("ada"));
  for (let index = 1; index <= 49; index++) await world.send(`Routine note ${index}`, index % 2 ? "grace" : "bob");
  const fiftieth = await world.send("We decided on milestone fifty", "grace");
  world.models.state.answer = (_use, given) => {
    const messages = given.messages as { number: number; text: string }[];
    const last = messages.at(-1)!;
    return { items: [{ kind: "decision", text: last.text, messages: [last.number] }] };
  };
  world.at("2026-12-04T09:00:00Z");
  await world.summariesDue(world.now());
  const prompt = world.models.calls.find((call) => call.use === "chat.spaceSummaries")!.prompt;
  assert.equal((JSON.parse(prompt) as { messages: unknown[] }).messages.length, 50);
  assert.ok(prompt.includes("milestone fifty"), "the 50th message must not be dropped by the 40-candidate audience cap");
  const [digest] = world.fromAgent(await world.timeline());
  assert.ok(digest?.text.includes("We decided on milestone fifty"), digest?.text);
  assert.ok(digest?.text.includes(fiftieth.id), digest?.text);
});

test("setting a digest is refused once the agent stops or expires, and a digest schedule survives re-appointment", async () => {
  const world = await space();
  const { sales } = world;
  await world.call("chat.digest.set", { conversation: sales.id, frequency: "daily", delivery: "posted", at: "08:30" }, as("ada"));
  // Stopping the agent keeps the schedule on the space, and refuses changes until an agent is appointed again.
  await world.call("chat.agent.stop", { conversation: sales.id }, as("ada"));
  await assert.rejects(world.call("chat.digest.set", { conversation: sales.id, frequency: "weekly" }, as("ada")), (error: WorkspaceError) => error.code === "precondition_failed");
  // Appointing again preserves the digest schedule.
  await world.call("chat.agent.appoint", { conversation: sales.id, duties: ["answering", "summaries"], duration: "P1D" }, as("ada"));
  const kept = await world.call<DigestView>("chat.digest.get", { conversation: sales.id }, as("ada"));
  assert.deepEqual([kept.frequency, kept.delivery, kept.at], ["daily", "posted", "08:30"]);
  // Once the appointment's time runs out, setting the digest settles it and refuses.
  world.at(new Date(world.now() + 2 * DAY).toISOString());
  await assert.rejects(world.call("chat.digest.set", { conversation: sales.id, frequency: "weekly" }, as("ada")), (error: WorkspaceError) => error.code === "precondition_failed");
  assert.equal((await world.repository.spaceAgent("acme", sales.id))?.ended?.reason, "expired");
});

test("an organization agent posts a digest carrying a file shared by another member with everyone in the space", async () => {
  const models = standInModels();
  let clock = Date.parse("2026-12-03T10:00:00Z");
  const serviceAccounts = {
    async of(id: string) { return id === "svc-helper" ? { id, workspace: "acme", name: "Helper", active: true } : undefined; },
    people: async () => [],
  } as ServiceAccounts;
  const world = chatFor(homeserver.url, {}, {
    agents, models: models.port, now: () => clock, localization: { uiLocale: "en-US", timeZone: "UTC" },
    serviceAccounts, given: async (_workspace, _conversation, account) => account === "svc-helper",
  });
  const sales = await world.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Sales", people: ["grace", "bob"] }, as("ada"));
  await world.call("chat.agent.appoint", { conversation: sales.id, agent: "svc-helper", duties: ["answering", "summaries"] }, as("ada"));
  await world.call("chat.digest.set", { conversation: sales.id, frequency: "daily", delivery: "posted" }, as("ada"));
  await world.call("chat.agent.mode.set", { conversation: sales.id, mode: "managed" }, as("ada"));
  // Grace owns the file and shares it with every space member, never with the service account itself.
  world.drive.add("f-shared", "grace", "Q4 Roadmap", ["ada", "bob"]);
  world.drive.add("f-private", "grace", "Confidential", ["ada"]);
  await world.call("chat.message.send", { conversation: sales.id, text: "We decided the Q4 Roadmap", files: ["f-shared", "f-private"] }, as("grace"));
  clock = Date.parse("2026-12-04T09:00:00Z");
  await world.summariesDue(clock);
  const posted = (await world.call<Page>("chat.message.list", { conversation: sales.id }, as("bob"))).messages.filter((message) => message.sender.kind === "app");
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0].files.map((card) => card.id), ["f-shared"]);
});
