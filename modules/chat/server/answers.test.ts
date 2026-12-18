import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { ChatMessage, ConversationView, FaqEntry } from "@open-workspace/chat-contracts";
import type { AgentDelegation } from "@open-workspace/core/agent-delegation";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { KnowledgeAnswer, KnowledgePassage } from "@open-workspace/core/knowledge";
import { withAppointment } from "@open-workspace/server-core/agent-delegations";
import type { SharedFileAccess, SharedFileAnswers } from "@open-workspace/server-core/knowledge";
import { asksSomething, faqMatches } from "./answers.ts";
import { as, chatFor, startHomeserver } from "./testing-setup.ts";

/*
 * Public answers of a space's agent through Chat's capabilities (CA2; AGH-210 to AGH-215, HAT-75 to HAT-78, HAT-18),
 * against the Matrix stand-in, the stand-ins of the keeper and the run (space-agent.testing.ts), and a stand-in of the
 * knowledge module's answers that knows which file holds which words and asks Chat, as Knowledge does, whether it may
 * use each. The same over HTTP and MCP on both databases is apps/api/src/chat-space-answers.test.ts.
 */

let homeserver: Awaited<ReturnType<typeof startHomeserver>>;
before(async () => { homeserver = await startHomeserver(); });
after(async () => { await homeserver.stop(); });

const agents = { ada: { id: "agent-ada", name: "Mochi" }, grace: { id: "agent-grace", name: "Pico" } };
type Page = { messages: ChatMessage[] };

/** Knowledge as far as the answers need it: a file holds a sentence, found by its words, used only where Chat lets it. */
function knowledge(files: Record<string, { words: string[]; answer: string }>) {
  const asked: string[] = [];
  const passage = (id: string): KnowledgePassage => ({ id: "p-" + id, resource: { workspace: "acme", type: "drive.file", id }, revision: "1", updatedAt: 1, anchor: { kind: "paragraph", index: 0 }, text: files[id].answer } as never);
  const matching = async (question: string, access: SharedFileAccess) => {
    const words = question.toLowerCase();
    const found: string[] = [];
    for (const [id, file] of Object.entries(files)) if (file.words.some((word) => words.includes(word)) && access.files.has(id) && await access.readable(id)) found.push(id);
    return found;
  };
  const port: SharedFileAnswers = {
    async answer(question: string, _service: ExecutionContext, shared: () => Promise<SharedFileAccess>): Promise<KnowledgeAnswer> {
      asked.push(question);
      const found = await matching(question, await shared());
      return found.length ? { found: true, answer: files[found[0]].answer, sources: found.map(passage) } : { found: false, sources: [] };
    },
    async search(input, _service, shared) {
      return { passages: (await matching(input.query ?? "", await shared())).map(passage) };
    },
  };
  return { port, asked };
}

async function space(options: Parameters<typeof chatFor>[2] = {}) {
  const world = chatFor(homeserver.url, {}, { agents, ...options });
  const sales = await world.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Sales", people: ["grace", "bob", "mei"] }, as("ada"));
  const resource = { workspace: "acme", type: "chat.conversation", id: sales.id };
  const mention = (text: string, who: string, thread?: string) => world.call<ChatMessage>("chat.message.send", {
    conversation: sales.id, text: `@Mochi ${text}`, ...(thread ? { thread } : {}), mentions: [{ ref: { kind: "agent", id: "agent-ada", resource }, start: 0, length: 6 }],
  }, as(who));
  const replies = async (thread: string, who = "bob") => (await world.call<Page>("chat.message.list", { conversation: sales.id, thread }, as(who))).messages;
  const agentReplies = async (thread: string, who = "bob") => (await replies(thread, who)).filter((message) => message.sender.kind === "app");
  return { ...world, sales, mention, replies, agentReplies };
}

test("the rules tell a question and a frequent question by words alone (AGH-306, AGH-214)", () => {
  for (const text of ["What is the refund window?", "how do refunds work", "退款期限是多久？", "可以退款吗", "Is billing monthly"]) assert.equal(asksSomething(text), true, text);
  for (const text of ["Thanks all", "I'll send the quote on Friday.", "好的", ""]) assert.equal(asksSomething(text), false, text);
  assert.equal(faqMatches("What's our refund window for annual plans?", { question: "What is the refund window?" }), true);
  assert.equal(faqMatches("When is the offsite?", { question: "What is the refund window?" }), false);
});

test("a member's question is answered in its thread with a file card; a later reader without access sees it restricted (HAT-75)", async () => {
  const facts = knowledge({ "f-refund": { words: ["refund"], answer: "Refunds are accepted within 30 days." } });
  const world = await space({ answers: facts.port });
  world.drive.add("f-refund", "ada", "Refund policy", ["grace", "bob", "mei"]);
  await world.call("chat.message.send", { conversation: world.sales.id, text: "Our policy", files: ["f-refund"] }, as("ada"));
  await world.call("chat.agent.appoint", { conversation: world.sales.id, duties: ["answering"] }, as("ada"));
  const asked = await world.mention("what is the refund window?", "grace");
  await world.deliver();
  const [answer] = await world.agentReplies(asked.id);
  assert.deepEqual([answer.text, answer.thread, answer.sender.id, answer.files.map((card) => [card.id, card.state, card.name])],
    ["Refunds are accepted within 30 days.", asked.id, "agent-ada", [["f-refund", "ok", "Refund policy"]]]);
  assert.deepEqual(answer.agentAnswer, {});
  // A member added later with all of the history, who cannot open the file, sees the card restricted and nothing of it.
  await world.call("chat.member.add", { conversation: world.sales.id, people: ["lee"], history: { mode: "all" } }, as("ada"));
  const [seen] = await world.agentReplies(asked.id, "lee");
  assert.deepEqual(seen.files, [{ id: "f-refund", state: "restricted" }]);
  // The same message is answered once, however often its run asks.
  await world.agents!.mentioned(world.of("chat.mention.created").at(-1)!);
  assert.equal((await world.agentReplies(asked.id)).length, 1);
});

test("where only a file some member cannot open answers it, the agent says it cannot answer here and names nothing (HAT-76)", async () => {
  const facts = knowledge({ "f-board": { words: ["margin"], answer: "The margin is 42 percent." } });
  const world = await space({ answers: facts.port });
  world.drive.add("f-board", "ada", "Board minutes", ["grace"]);
  await world.call("chat.agent.appoint", { conversation: world.sales.id, sources: [{ type: "drive.file", id: "f-board" }] }, as("ada"));
  const asked = await world.mention("what is our margin?", "grace");
  await world.deliver();
  const [answer] = await world.agentReplies(asked.id);
  assert.equal(answer.text, "I cannot answer that here: what answers it is not something everyone in this space may read.");
  assert.deepEqual(answer.files, []);
  const shown = JSON.stringify(await world.replies(asked.id));
  assert.ok(!shown.includes("42 percent") && !shown.includes("Board minutes") && !shown.includes("f-board"));
  // Once everyone may open it, the same question is answered from it.
  world.drive.files.get("f-board")!.readers = new Set(["grace", "bob", "mei"]);
  const again = await world.mention("and the margin now?", "bob");
  await world.deliver();
  assert.equal((await world.agentReplies(again.id))[0].text, "The margin is 42 percent.");
});

test("a question its sources do not answer is handed over to the person named for the topic, once; it never guesses (HAT-77)", async () => {
  const world = await space({ answers: knowledge({}).port });
  await world.call("chat.agent.appoint", { conversation: world.sales.id, contacts: [{ topic: "billing", person: "mei" }] }, as("ada"));
  assert.deepEqual((await world.call<{ agent: { contacts: unknown } }>("chat.agent.get", { conversation: world.sales.id }, as("bob"))).agent.contacts, [{ topic: "billing", person: "mei" }]);
  // Someone who is not in the space, or a guest, is not named.
  assert.equal(await world.call("chat.agent.update", { conversation: world.sales.id, revision: 1, contacts: [{ topic: "legal", person: "lee" }] }, as("ada")).then(() => "allowed", (error) => error.code), "invalid_input");
  const asked = await world.mention("why was my billing doubled?", "grace");
  await world.deliver();
  const [handed] = await world.agentReplies(asked.id);
  assert.equal(handed.text, "I don't know the answer from this space's sources. @Mei Lin can help with billing.");
  assert.deepEqual(handed.mentions.map((mention) => mention.ref.id), ["mei"]);
  // Asked again in the same thread, Mei is not mentioned a second time.
  const again = await world.mention("any news on billing?", "grace", asked.id);
  await world.deliver();
  const latest = (await world.agentReplies(asked.id)).at(-1)!;
  assert.notEqual(latest.id, handed.id);
  assert.deepEqual([latest.text, latest.mentions], ["I don't know the answer from this space's sources.", []]);
  assert.ok(again.id);
  // A question on no named topic is answered with "I don't know".
  const other = await world.mention("who won the game?", "bob");
  await world.deliver();
  assert.equal((await world.agentReplies(other.id))[0].text, "I don't know the answer from this space's sources.");
  // A handover and "I don't know" are no answers: they take neither Helpful nor Wrong.
  assert.equal(handed.agentAnswer, undefined);
  assert.equal(await world.call("chat.agent.feedback", { conversation: world.sales.id, message: handed.id, verdict: "wrong" }, as("bob")).then(() => "allowed", (error) => error.code), "invalid_input");
});

test("a resolved thread proposes a person's answer, never the agent's \"I don't know\" (AGH-214)", async () => {
  const world = await space({ answers: knowledge({}).port });
  await world.call("chat.agent.appoint", { conversation: world.sales.id, duties: ["answering"] }, as("ada"));
  const unanswered = await world.mention("who approves travel?", "grace");
  await world.deliver();
  assert.equal((await world.agentReplies(unanswered.id))[0].text, "I don't know the answer from this space's sources.");
  await world.call("chat.thread.resolve", { conversation: world.sales.id, thread: unanswered.id }, as("grace"));
  assert.deepEqual((await world.call<{ entries: FaqEntry[] }>("chat.faq.list", { conversation: world.sales.id }, as("ada"))).entries, []);
  // Where a person answered after the agent, theirs is proposed.
  const asked = await world.mention("who approves expenses?", "grace");
  await world.deliver();
  await world.call("chat.message.send", { conversation: world.sales.id, thread: asked.id, text: "Your manager approves expenses." }, as("bob"));
  await world.call("chat.thread.resolve", { conversation: world.sales.id, thread: asked.id }, as("grace"));
  const [proposed] = (await world.call<{ entries: FaqEntry[] }>("chat.faq.list", { conversation: world.sales.id }, as("ada"))).entries;
  assert.equal(proposed.answer, "Your manager approves expenses.");
  // The reply it was copied from is removed: the entry goes with it, though the thread stays.
  const reply = (await world.replies(asked.id)).find((message) => message.text === "Your manager approves expenses.")!;
  await world.call("chat.message.remove", { conversation: world.sales.id, message: reply.id }, as("bob"));
  await world.deliver();
  assert.deepEqual((await world.call<{ entries: FaqEntry[] }>("chat.faq.list", { conversation: world.sales.id }, as("ada"))).entries, []);
});

test("a resolved thread is proposed as a frequent question, accepted, then cited; a wrong answer is disputed until corrected (HAT-78)", async () => {
  // A correction and the next dispute can arrive in the same millisecond.
  let frozen: number | undefined;
  const world = await space({ answers: knowledge({}).port, now: () => frozen ?? Date.now() });
  await world.call("chat.agent.appoint", { conversation: world.sales.id, duties: ["answering"] }, as("ada"));
  const root = await world.call<ChatMessage>("chat.message.send", { conversation: world.sales.id, text: "What is the refund window?" }, as("grace"));
  await world.call("chat.message.send", { conversation: world.sales.id, thread: root.id, text: "Thirty days from purchase." }, as("bob"));
  // Only whoever started the thread or a manager resolves it.
  assert.equal(await world.call("chat.thread.resolve", { conversation: world.sales.id, thread: root.id }, as("mei")).then(() => "allowed", (error) => error.code), "forbidden");
  const resolved = await world.call<{ resolved: { by: string } }>("chat.thread.resolve", { conversation: world.sales.id, thread: root.id }, as("grace"));
  assert.equal(resolved.resolved.by, "grace");
  assert.deepEqual((await world.call<ChatMessage>("chat.message.get", { conversation: world.sales.id, message: root.id }, as("bob"))).replies?.resolved?.by, "grace");
  // Proposed to the managers alone; members see nothing until it is accepted.
  const [proposed] = (await world.call<{ entries: FaqEntry[] }>("chat.faq.list", { conversation: world.sales.id }, as("ada"))).entries;
  assert.deepEqual([proposed.state, proposed.question, proposed.answer, proposed.thread, proposed.by], ["proposed", "What is the refund window?", "Thirty days from purchase.", root.id, "agent-ada"]);
  assert.deepEqual((await world.call<{ entries: FaqEntry[] }>("chat.faq.list", { conversation: world.sales.id }, as("bob"))).entries, []);
  assert.deepEqual(world.answerNotices.map((notice) => [notice.recipients, notice.title.id]), [[["ada"], "chat.faqProposed.title"]]);
  assert.equal(await world.call("chat.faq.update", { conversation: world.sales.id, faq: proposed.id, version: 1, action: "accept" }, as("bob")).then(() => "allowed", (error) => error.code), "forbidden");
  await world.call("chat.faq.update", { conversation: world.sales.id, faq: proposed.id, version: 1, action: "accept" }, as("ada"));
  assert.equal((await world.call<{ entries: FaqEntry[] }>("chat.faq.list", { conversation: world.sales.id }, as("bob"))).entries[0].state, "accepted");
  // The same question later is answered from it, citing its thread, with no model asked.
  const later = await world.mention("what's the refund window for annual plans?", "mei");
  await world.deliver();
  const [cited] = await world.agentReplies(later.id);
  assert.equal(cited.text, `Thirty days from purchase.\n\nFrom this space's frequent questions: #/chat/c/${world.sales.id}/t/${root.id}`);
  // A member marks it wrong: it is disputed for everyone, and the managers are told, until a manager marks it corrected.
  frozen = Date.now();
  const marked = await world.call<{ disputed?: true; mine?: string }>("chat.agent.feedback", { conversation: world.sales.id, message: cited.id, verdict: "wrong" }, as("bob"));
  assert.deepEqual(marked, { message: cited.id, disputed: true, mine: "wrong" });
  assert.deepEqual((await world.agentReplies(later.id, "grace"))[0].agentAnswer, { disputed: true });
  assert.equal(world.answerNotices.at(-1)!.title.id, "chat.agentDisputed.title");
  assert.deepEqual(world.of("chat.agent.disputed").map((event) => (event.data as { disputed: boolean }).disputed), [true]);
  assert.equal(await world.call("chat.agent.feedback", { conversation: world.sales.id, message: cited.id, verdict: "corrected" }, as("bob")).then(() => "allowed", (error) => error.code), "forbidden");
  await world.call("chat.agent.feedback", { conversation: world.sales.id, message: cited.id, verdict: "corrected" }, as("ada"));
  assert.deepEqual((await world.agentReplies(later.id, "grace"))[0].agentAnswer, {});
  // The managers are told once per dispute, however many say it is wrong; marked wrong again after the correction, again.
  const disputes = () => world.answerNotices.filter((notice) => notice.title.id === "chat.agentDisputed.title").length;
  assert.equal(disputes(), 1);
  await world.call("chat.agent.feedback", { conversation: world.sales.id, message: cited.id, verdict: "wrong" }, as("grace"));
  await world.call("chat.agent.feedback", { conversation: world.sales.id, message: cited.id, verdict: "wrong" }, as("mei"));
  assert.equal(disputes(), 2);
  // Someone added without the history, a manager among them, is not shown an entry from before it: its text is that history.
  await world.call("chat.member.add", { conversation: world.sales.id, people: ["lee"], history: { mode: "none" } }, as("ada"));
  await world.call("chat.member.update", { conversation: world.sales.id, user: "lee", role: "manager" }, as("ada"));
  assert.deepEqual((await world.call<{ entries: FaqEntry[] }>("chat.faq.list", { conversation: world.sales.id }, as("lee"))).entries, []);
  // A member's own message takes no feedback; the entry goes with its thread.
  assert.equal(await world.call("chat.agent.feedback", { conversation: world.sales.id, message: root.id, verdict: "wrong" }, as("bob")).then(() => "allowed", (error) => error.code), "invalid_input");
  await world.call("chat.message.remove", { conversation: world.sales.id, message: root.id }, as("grace"));
  await world.deliver();
  assert.deepEqual((await world.call<{ entries: FaqEntry[] }>("chat.faq.list", { conversation: world.sales.id }, as("ada"))).entries, []);
  assert.equal(await world.repository.resolution("acme", root.id), undefined, "the resolution goes with its thread");
  // What was said of an answer goes with the answer; the repository contract proves a deleted conversation takes all.
  assert.equal((await world.repository.feedback("acme", [cited.id])).length > 0, true);
  await world.call("chat.message.remove", { conversation: world.sales.id, message: cited.id }, as("ada"));
  await world.deliver();
  assert.deepEqual(await world.repository.feedback("acme", [cited.id]), []);
});

test("no run but the appointed agent's gives a public answer (AGH-001, AGH-013)", async () => {
  const world = await space({ answers: knowledge({}).port });
  await world.call("chat.agent.appoint", { conversation: world.sales.id }, as("ada"));
  const asked = await world.call<ChatMessage>("chat.message.send", { conversation: world.sales.id, text: "What now?" }, as("grace"));
  const asAgent: ExecutionContext = { ...as("ada"), actor: { ...as("ada").actor, agent: { id: "agent-ada", name: "Mochi" } }, channel: "automation" };
  for (const context of [{ ...as("ada"), channel: "automation" as const }, { ...as("grace"), channel: "automation" as const }, asAgent]) {
    assert.equal(await world.call("chat.agent.answer", { conversation: world.sales.id, message: asked.id }, context).then(() => "allowed", (error) => error.code), "forbidden");
  }
  assert.deepEqual(await world.agentReplies(asked.id), []);
});

test("managed mode answers an unanswered question after the wait, within its limits, and tells the managers past them (AGH-212, HAT-72, HAT-18)", async () => {
  let clock = 10_000_000;
  const facts = knowledge({ "f-refund": { words: ["refund"], answer: "Refunds are accepted within 30 days." } });
  const world = await space({ answers: facts.port, now: () => clock });
  world.drive.add("f-refund", "ada", "Refund policy", ["grace", "bob", "mei"]);
  await world.call("chat.message.send", { conversation: world.sales.id, text: "Our policy", files: ["f-refund"] }, as("ada"));
  await world.call("chat.agent.appoint", { conversation: world.sales.id, duties: ["answering"] }, as("ada"));
  // In the mode "when mentioned" nothing waits.
  await world.call("chat.message.send", { conversation: world.sales.id, text: "What is the refund window?" }, as("grace"));
  await world.deliver();
  assert.equal(world.waiting.length, 0);
  await world.call("chat.agent.mode.set", { conversation: world.sales.id, mode: "managed" }, as("ada"));
  // What the rules leave out waits for nothing: no question, a person addressed, a reply, the agent mentioned.
  const resource = { workspace: "acme", type: "chat.conversation", id: world.sales.id };
  await world.call("chat.message.send", { conversation: world.sales.id, text: "Thanks everyone" }, as("bob"));
  await world.call("chat.message.send", { conversation: world.sales.id, text: "@Bob Kahn what is the refund window?", mentions: [{ ref: { kind: "person", id: "bob", resource }, start: 0, length: 9 }] }, as("grace"));
  const answeredByPeople = await world.call<ChatMessage>("chat.message.send", { conversation: world.sales.id, text: "Does the refund cover shipping?" }, as("mei"));
  const open = await world.call<ChatMessage>("chat.message.send", { conversation: world.sales.id, text: "How long do refunds take?" }, as("bob"));
  await world.deliver();
  assert.deepEqual(world.waiting.map((entry) => [entry.task.message, entry.runAfter - clock]), [[answeredByPeople.id, 120_000], [open.id, 120_000]]);
  // A person answers one while it waits: the agent leaves that thread alone.
  await world.call("chat.message.send", { conversation: world.sales.id, thread: answeredByPeople.id, text: "Yes, it does." }, as("grace"));
  clock += 60_000;
  assert.deepEqual(await world.due(clock), []);
  clock += 60_000;
  assert.deepEqual((await world.due(clock)).map((result) => result.woken || result.skip), ["answered", true]);
  assert.deepEqual(await world.agentReplies(answeredByPeople.id), []);
  const [unprompted] = await world.agentReplies(open.id);
  assert.equal(unprompted.text, "Refunds are accepted within 30 days.");
  assert.deepEqual(world.runs.wakes.map((wake) => wake.wake.reason), ["managed"]);
  // Forty questions in a minute: no more than six an hour are answered; the rest are left, and the managers told once.
  const asked: ChatMessage[] = [];
  for (let index = 0; index < 40; index++) asked.push(await world.call<ChatMessage>("chat.message.send", { conversation: world.sales.id, text: `Refund question ${index}?` }, as(index % 2 ? "grace" : "mei")));
  await world.deliver();
  clock += 121_000;
  const results = await world.due(clock);
  assert.equal(results.filter((result) => result.woken).length, 5, "one of six was given above");
  assert.deepEqual([...new Set(results.filter((result) => !result.woken).map((result) => result.skip))], ["hour"]);
  let answered = 0;
  for (const message of asked) answered += (await world.agentReplies(message.id)).length;
  assert.equal(answered, 5);
  const limits = world.answerNotices.filter((notice) => notice.title.id === "chat.agentLimit.title");
  assert.deepEqual([limits.length, limits[0].recipients], [1, ["ada"]]);
  // Turned off, nothing more waits.
  await world.call("chat.agent.mode.set", { conversation: world.sales.id, mode: "mentioned" }, as("ada"));
  await world.call("chat.message.send", { conversation: world.sales.id, text: "Anyone?" }, as("bob"));
  await world.deliver();
  assert.equal(world.waiting.length, 0);
});

test("tasks due at once cannot pass managed mode's limits: each counts and reserves its place in one step (AGH-032, HAT-18)", async () => {
  let clock = 20_000_000;
  const facts = knowledge({ "f-refund": { words: ["refund"], answer: "Refunds are accepted within 30 days." } });
  const world = await space({ answers: facts.port, now: () => clock });
  world.drive.add("f-refund", "ada", "Refund policy", ["grace", "bob", "mei"]);
  await world.call("chat.message.send", { conversation: world.sales.id, text: "Our policy", files: ["f-refund"] }, as("ada"));
  await world.call("chat.agent.appoint", { conversation: world.sales.id, duties: ["answering"] }, as("ada"));
  await world.call("chat.agent.mode.set", { conversation: world.sales.id, mode: "managed" }, as("ada"));
  const asked: ChatMessage[] = [];
  for (let index = 0; index < 20; index++) asked.push(await world.call<ChatMessage>("chat.message.send", { conversation: world.sales.id, text: `Refund question ${index}?` }, as(index % 2 ? "grace" : "mei")));
  await world.deliver();
  clock += 121_000;
  const results = await world.due(clock, true);
  assert.equal(results.filter((result) => result.woken).length, 6);
  let answered = 0;
  for (const message of asked) answered += (await world.agentReplies(message.id)).length;
  assert.equal(answered, 6);
  assert.equal((await world.repository.unprompted("acme", world.sales.id, 0)).length, 6);
});

test("in managed mode a question inside a thread where people talk to each other is left to them (AGH-212)", async () => {
  let clock = 30_000_000;
  const world = await space({ answers: knowledge({}).port, now: () => clock });
  await world.call("chat.agent.appoint", { conversation: world.sales.id, duties: ["answering"] }, as("ada"));
  await world.call("chat.agent.mode.set", { conversation: world.sales.id, mode: "managed" }, as("ada"));
  // Someone else's thread: a question asked in it is for its people.
  const theirs = await world.call<ChatMessage>("chat.message.send", { conversation: world.sales.id, text: "Lunch plans for Friday" }, as("grace"));
  const inTheirs = await world.call<ChatMessage>("chat.message.send", { conversation: world.sales.id, thread: theirs.id, text: "Who is booking the table?" }, as("bob"));
  // One's own thread where someone else already wrote, even before the question.
  const own = await world.call<ChatMessage>("chat.message.send", { conversation: world.sales.id, text: "Quarterly numbers" }, as("mei"));
  await world.call("chat.message.send", { conversation: world.sales.id, thread: own.id, text: "Looking good" }, as("grace"));
  const inOwn = await world.call<ChatMessage>("chat.message.send", { conversation: world.sales.id, thread: own.id, text: "When is the review due?" }, as("mei"));
  // One's own thread nobody else wrote in: the agent may answer.
  const alone = await world.call<ChatMessage>("chat.message.send", { conversation: world.sales.id, text: "Notes on refunds" }, as("bob"));
  const inAlone = await world.call<ChatMessage>("chat.message.send", { conversation: world.sales.id, thread: alone.id, text: "What is the refund window?" }, as("bob"));
  await world.deliver();
  const decided = await Promise.all([inTheirs, inOwn, inAlone].map((message) => world.managed!.decide("acme", world.sales.id, message.id)));
  assert.deepEqual(decided, ["answered", "answered", undefined]);
});

test("a question is a message that ends with a question mark or starts with a question word (AGH-306)", () => {
  assert.equal(asksSomething("Is the office open on Friday"), true);
  assert.equal(asksSomething("Can someone review this?"), true);
  assert.equal(asksSomething("退款需要多久？"), true);
  assert.equal(asksSomething("See https://example.com/?ref=chat for the details"), false);
  assert.equal(asksSomething("The answer to \"why?\" is in the doc."), false);
});

test("one answer reads who is in the space once and weighs at most 40 sources (AGH-010)", async () => {
  const many: Record<string, { words: string[]; answer: string }> = {};
  for (let index = 0; index < 45; index++) many[`f-${index}`] = { words: ["refund"], answer: `Refund rule ${index}.` };
  const world = await space({ answers: knowledge(many).port });
  for (const id of Object.keys(many)) world.drive.add(id, "ada", id, ["grace", "bob", "mei"]);
  for (let index = 0; index < 45; index += 15) await world.call("chat.message.send", { conversation: world.sales.id, text: "Policies", files: Object.keys(many).slice(index, index + 15) }, as("ada"));
  await world.call("chat.agent.appoint", { conversation: world.sales.id, duties: ["answering"] }, as("ada"));
  const allowed = world.drive.documents.allowed.bind(world.drive.documents);
  const weighed = new Set<string>();
  world.drive.documents.allowed = (async (...input: Parameters<typeof allowed>) => { weighed.add(input[1]); return allowed(...input); }) as typeof allowed;
  const asked = await world.mention("what is the refund rule?", "grace");
  world.audienceReads.of = 0;
  weighed.clear();
  await world.deliver();
  const [reply] = await world.agentReplies(asked.id);
  assert.match(reply.text, /^Refund rule \d+\.$/);
  assert.equal(world.audienceReads.of, 1, "the audience is read once per answer");
  assert.ok(weighed.size <= 40, `${weighed.size} files were weighed`);
});

test("an answer's cards are checked as the member the agent reads as; the agent's own post as its run (AGH-001, AGH-204)", async () => {
  const facts = knowledge({ "f-refund": { words: ["refund"], answer: "Refunds are accepted within 30 days." } });
  const world = await space({ answers: facts.port });
  world.drive.add("f-refund", "ada", "Refund policy", ["grace", "bob", "mei"]);
  await world.call("chat.message.send", { conversation: world.sales.id, text: "Our policy", files: ["f-refund"] }, as("ada"));
  const { delegation } = await world.call<{ delegation: AgentDelegation }>("chat.agent.appoint", { conversation: world.sales.id, duties: ["answering"] }, as("ada"));
  // As Drive does, an agent's run opens no file its person did not grant it.
  const allowed = world.drive.documents.allowed.bind(world.drive.documents);
  world.drive.documents.allowed = (async (caller, id, level) => caller.context?.actor.agent ? false : allowed(caller, id, level)) as typeof allowed;
  const asked = await world.mention("what is the refund window?", "grace");
  await world.deliver();
  const [answer] = await world.agentReplies(asked.id);
  assert.deepEqual(answer.files.map((card) => card.id), ["f-refund"], "the answer's card, checked as Ada");
  const run: ExecutionContext = { ...as("ada"), actor: { ...as("ada").actor, agent: { id: "agent-ada", name: "Mochi" } }, channel: "automation" };
  const sent = await world.call("chat.message.send", { conversation: world.sales.id, text: "Here it is", files: ["f-refund"] }, withAppointment(run, delegation))
    .then(() => "posted", (error) => error.code);
  assert.equal(sent, "forbidden", "a post of its own sends only what the run may open");
});

test("a space owns its reader across manager changes and pauses under organization policy (CA9)", async () => {
  const facts = knowledge({
    policy: { words: ["refund"], answer: "Refunds take two days." },
    private: { words: ["margin"], answer: "Private forecast." },
  });
  const world = await space({ answers: facts.port });
  const conversation = world.sales.id;
  world.drive.add("policy", "ada", "Policy", ["grace", "bob", "mei"]);
  world.drive.add("private", "ada", "Forecast", []);
  const read = () => world.call<{ offers: { space: { id: string; name: string } } }>("chat.agent.get", { conversation }, as("ada"));
  const { id, name } = (await read()).offers.space;
  const ask = async (question: string) => {
    const asked = await world.call<ChatMessage>("chat.message.send", {
      conversation, text: `@${name} ${question}`, mentions: [{ ref: { kind: "agent", id, resource: { workspace: "acme", type: "chat.conversation", id: conversation } }, start: 0, length: name.length + 1 }],
    }, as("bob"));
    await world.deliver();
    return world.agentReplies(asked.id);
  };
  const input = { conversation, agent: id, duties: ["answering"], sources: ["policy", "private"].map(file => ({ type: "drive.file", id: file })) };
  await assert.rejects(world.call("chat.agent.appoint", input, as("bob")));
  await world.call("chat.agent.appoint", input, as("ada"));
  const [hidden] = await ask("what is our margin?");
  const [unknown] = await ask("where is the library?");
  assert.equal(hidden.text, unknown.text);
  assert.deepEqual(hidden.files, []);
  await world.call("chat.member.update", { conversation, user: "grace", role: "manager" }, as("ada"));
  world.roles.delete("ada");
  await world.chat.forget("acme", "ada", "membership");
  await world.deliver();
  const [answer] = await ask("what is the refund policy?");
  assert.equal(answer.text, "Refunds take two days.");
  assert.equal(answer.sender.id, id);
  assert.ok(answer.sender.kind === "app" && answer.sender.spaceAgent && !answer.sender.of);
  assert.equal(answer.files[0].id, "policy");
  assert.ok(world.runs.wakes.every(({ context }) => context.actor.kind === "service" && context.actor.id === id));
  world.settingsValues["chat.agents.allowed"] = false;
  assert.deepEqual(await ask("refund policy?"), []);
  assert.equal(facts.asked.length, 3);
  world.settingsValues["chat.agents.allowed"] = true;
  assert.equal((await ask("refund policy?"))[0].text, answer.text);
  await world.call("chat.agent.stop", { conversation }, as("grace"));
});
