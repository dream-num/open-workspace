import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultSpaceSettings } from "@open-workspace/chat-contracts";
import { project, systemContext } from "./projection.ts";
import type { ProviderMessage } from "./provider.ts";
import type { ChatRepository, StoredConversation, StoredFaq, StoredMember, StoredMessage, StoredSpaceAgent } from "./repository.ts";

/*
 * What every store of Chat's does, run against each: memory here (memory.test.ts), SQLite and PostgreSQL in
 * platform/database. The organization `default` exists in each, and so does `other`.
 */

const conversation = (id: string, change: Partial<StoredConversation> = {}): StoredConversation => ({
  workspace: "default", id, kind: "space", name: id, historyEnabled: true, allowsGuests: false, discoverable: false, settings: defaultSpaceSettings,
  createdBy: "ada", createdAt: 1, changedAt: 1, lastPosition: 0, lastActivityAt: 1, version: 1, ...change,
});
const member = (conversationId: string, user: string, change: Partial<StoredMember> = {}): StoredMember => ({
  workspace: "default", conversation: conversationId, user, role: "member", state: "active", firstPosition: 0, history: { mode: "all" },
  addedAt: 1, notify: "default", muted: false, starred: false, clearedBeforePosition: 0, changedAt: 1, ...change,
});
const message = (id: string, position: number, change: Partial<StoredMessage> = {}): StoredMessage => ({
  workspace: "default", conversation: "c1", id, eventId: `$${id}`, position, thread: "", sender: "ada", sentAt: position * 10,
  mentions: [], everyone: false, files: [], ...change,
});

export function chatRepositoryContract(name: string, make: () => ChatRepository | Promise<ChatRepository>) {
  test(`${name}: organization emoji are private until approved and published names stay reserved`, async () => {
    const store = await make();
    const item = { id: "one", name: "team", status: "pending" as const, creator: "ada", blob: "one.gif" };
    assert.equal(await store.addEmoji("default", item), true);
    assert.equal(await store.addEmoji("default", { ...item, id: "two" }), false);
    assert.deepEqual(await store.emojis("default", "bob", false), []);
    assert.equal((await store.emojis("default", "ada", false))[0].name, "team");
    assert.equal((await store.emojis("default", "bob", true))[0].status, "pending");
    assert.equal(await store.reviewEmoji("other", item.id, "approve"), undefined);
    assert.equal((await store.reviewEmoji("default", item.id, "approve"))?.status, "approved");
    assert.equal(await store.reviewEmoji("default", item.id, "reject"), undefined);
    assert.equal((await store.emojis("default", "bob", false))[0].name, item.name);
    assert.equal((await store.reviewEmoji("default", item.id, "remove"))?.status, "removed");
    assert.equal(await store.emoji("default", item.name), undefined);
    assert.equal(await store.addEmoji("default", { ...item, id: "three" }), false);
    assert.equal(await store.addEmoji("other", item), true);
    assert.equal((await store.reviewEmoji("other", item.id, "reject"))?.blob, item.blob);
    assert.equal(await store.addEmoji("other", { ...item, id: "new" }), true);
  });

  test(`${name}: a space keeps its agent, found by its appointment and its appointer, and what it is given stays when the appointment ends`, async () => {
    const store = await make();
    for (const id of ["c1", "c2", "c3"]) await store.putConversation(conversation(id));
    const mochi = { kind: "personal" as const, id: "agent-ada", name: "Mochi", person: "ada" };
    const appointed: StoredSpaceAgent = {
      workspace: "default", conversation: "c1", delegation: "d1", agent: mochi, mode: "managed", duties: ["answering", "summaries"],
      sources: [{ type: "drive.folder", id: "f1" }, { type: "knowledge.source", id: "k1" }], tone: "Brief and kind", appointedBy: "ada", appointedAt: 10, expiresAt: 90, revision: 3, changedAt: 12,
    };
    await store.putSpaceAgent(appointed);
    await store.putSpaceAgent({ workspace: "default", conversation: "c2", delegation: "d2", agent: { kind: "organization", id: "svc-1", name: "Helper" }, mode: "mentioned", duties: [], sources: [], appointedBy: "ada", appointedAt: 11, revision: 1, changedAt: 11 });
    assert.deepEqual(await store.spaceAgent("default", "c1"), appointed);
    assert.equal(await store.spaceAgent("other", "c1"), undefined);
    assert.equal(await store.spaceAgent("default", "c3"), undefined);
    assert.deepEqual((await store.spaceAgents("default", ["c3", "c2", "c1"])).map((entry) => entry.conversation), ["c1", "c2"]);
    assert.deepEqual(await store.spaceAgents("default", []), []);
    assert.equal((await store.spaceAgentByDelegation("default", "d2"))?.conversation, "c2");
    assert.equal(await store.spaceAgentByDelegation("other", "d2"), undefined);
    assert.deepEqual((await store.spaceAgentsAppointedBy("default", "ada")).map((entry) => entry.conversation), ["c1", "c2"]);
    assert.deepEqual(await store.spaceAgentsAppointedBy("default", "grace"), []);
    // Ended, the row keeps the space's duties, sources and tone and names no appointment.
    const ended: StoredSpaceAgent = {
      workspace: "default", conversation: "c1", mode: "mentioned", duties: appointed.duties, sources: appointed.sources, tone: appointed.tone,
      ended: { at: 20, reason: "appointer_left", agent: mochi, appointedBy: "ada" }, revision: 4, changedAt: 20,
    };
    await store.putSpaceAgent(ended);
    assert.deepEqual(await store.spaceAgent("default", "c1"), ended);
    assert.equal(await store.spaceAgentByDelegation("default", "d1"), undefined);
    assert.deepEqual((await store.spaceAgentsAppointedBy("default", "ada")).map((entry) => entry.conversation), ["c2"]);
    // Two spaces without an appointment are two rows: the appointment's index holds only those in force.
    await store.putSpaceAgent({ ...ended, conversation: "c3" });
    assert.equal((await store.spaceAgents("default", ["c1", "c3"])).length, 2);
  });

  test(`${name}: a resolved thread, a space's frequent questions and what members said of an answer are kept`, async () => {
    const store = await make();
    await store.putResolution({ workspace: "default", conversation: "c1", thread: "t1", by: "ada", at: 5 });
    await store.putResolution({ workspace: "default", conversation: "c1", thread: "t1", by: "grace", at: 7 });
    assert.deepEqual(await store.resolution("default", "t1"), { workspace: "default", conversation: "c1", thread: "t1", by: "grace", at: 7 });
    assert.equal(await store.resolution("other", "t1"), undefined);
    const faq = (id: string, at: number, change: Partial<StoredFaq> = {}): StoredFaq => ({
      workspace: "default", conversation: "c1", id, state: "proposed", thread: "t1", question: "Refund window?", answer: "30 days.", by: "agent-ada", at, changedAt: at, version: 1, ...change,
    });
    await store.putFaq(faq("q2", 20));
    await store.putFaq(faq("q1", 10, { conversation: "c1" }));
    await store.putFaq(faq("q3", 30, { conversation: "c2" }));
    await store.putFaq(faq("q2", 20, { state: "accepted", answer: "Thirty days.", changedBy: "ada", version: 2 }));
    assert.deepEqual((await store.faqs("default", "c1")).map((entry) => [entry.id, entry.state, entry.answer]), [["q1", "proposed", "30 days."], ["q2", "accepted", "Thirty days."]]);
    assert.deepEqual(await store.faq("default", "q2"), faq("q2", 20, { state: "accepted", answer: "Thirty days.", changedBy: "ada", version: 2 }));
    await store.removeFaq("default", "q1");
    assert.deepEqual((await store.faqs("default", "c1")).map((entry) => entry.id), ["q2"]);
    assert.deepEqual(await store.faqs("other", "c1"), []);
    await store.putFeedback({ workspace: "default", conversation: "c1", message: "m1", user: "bob", verdict: "helpful", at: 1 });
    await store.putFeedback({ workspace: "default", conversation: "c1", message: "m1", user: "mei", verdict: "wrong", at: 2 });
    await store.putFeedback({ workspace: "default", conversation: "c1", message: "m1", user: "bob", verdict: "wrong", at: 3 });
    await store.putFeedback({ workspace: "default", conversation: "c1", message: "m2", user: "ada", verdict: "corrected", at: 4 });
    assert.deepEqual((await store.feedback("default", ["m1", "m2"])).map((entry) => [entry.message, entry.user, entry.verdict]), [["m1", "mei", "wrong"], ["m1", "bob", "wrong"], ["m2", "ada", "corrected"]]);
    assert.deepEqual(await store.feedback("default", []), []);
    assert.deepEqual(await store.feedback("other", ["m1"]), []);
    // What was kept of a removed message goes with it; of a removed conversation, all of it.
    await store.putResolution({ workspace: "default", conversation: "c2", thread: "t9", by: "ada", at: 8 });
    await store.putFeedback({ workspace: "default", conversation: "c2", message: "m9", user: "bob", verdict: "helpful", at: 9 });
    assert.deepEqual(await store.forgetAnswerRecords("default", "c1", ["t1", "m1"]), ["q2"]);
    assert.deepEqual([await store.resolution("default", "t1"), await store.faqs("default", "c1"), (await store.feedback("default", ["m1", "m2"])).map((entry) => entry.message)], [undefined, [], ["m2"]]);
    assert.deepEqual(await store.forgetAnswerRecords("default", "c1", []), []);
    // An entry copied from a reply goes with that reply, though its thread stays.
    await store.putFaq(faq("q4", 40, { thread: "t4", source: "r4" }));
    assert.deepEqual(await store.forgetAnswerRecords("default", "c1", ["r4"]), ["q4"]);
    assert.deepEqual(await store.faqs("default", "c1"), []);
    assert.deepEqual(await store.forgetAnswerRecords("default", "c2"), ["q3"]);
    assert.deepEqual([await store.resolution("default", "t9"), await store.feedback("default", ["m9"]), await store.faqs("default", "c2")], [undefined, [], []]);
    assert.equal((await store.feedback("default", ["m2"])).length, 1);
  });

  test(`${name}: who asks for a space's digest is kept once each, and a digest once per reader and period, newest first`, async () => {
    const store = await make();
    await store.putDigestSubscriber({ workspace: "default", conversation: "c1", user: "mei", at: 20 });
    await store.putDigestSubscriber({ workspace: "default", conversation: "c1", user: "bob", at: 10 });
    await store.putDigestSubscriber({ workspace: "default", conversation: "c1", user: "bob", at: 30 });
    await store.putDigestSubscriber({ workspace: "default", conversation: "c2", user: "ada", at: 5 });
    assert.deepEqual((await store.digestSubscribers("default", "c1")).map((entry) => [entry.user, entry.at]), [["bob", 10], ["mei", 20]]);
    await store.removeDigestSubscriber("default", "c1", "bob");
    assert.deepEqual((await store.digestSubscribers("default", "c1")).map((entry) => entry.user), ["mei"]);
    assert.deepEqual(await store.digestSubscribers("other", "c1"), []);
    const digest = (id: string, reader: string, period: string, at: number) => ({
      workspace: "default", conversation: "c1", id, reader, period, through: at * 2, items: [{ kind: "decision" as const, text: "Ship on Friday.", thread: "t1" }], files: ["f1"], at,
    });
    assert.equal(await store.putDigest({ ...digest("d1", "", "2026-12-04", 100), message: "m9" }), true);
    assert.equal(await store.putDigest(digest("d2", "", "2026-12-04", 101)), false, "a period is made once for a reader");
    assert.equal(await store.putDigest(digest("d3", "bob", "2026-12-04", 102)), true);
    assert.equal(await store.putDigest(digest("d4", "", "2026-12-05", 200)), true);
    assert.deepEqual(await store.digests("default", "c1", "", 5), [digest("d4", "", "2026-12-05", 200), { ...digest("d1", "", "2026-12-04", 100), message: "m9" }]);
    assert.deepEqual((await store.digests("default", "c1", "bob", 5)).map((entry) => entry.id), ["d3"]);
    assert.deepEqual((await store.digests("default", "c1", "", 1)).map((entry) => entry.id), ["d4"]);
    assert.deepEqual(await store.digests("other", "c1", "", 5), []);
    // The decision log's entries, once per thread, oldest first (AGH-243).
    const decision = (thread: string, at: number) => ({ workspace: "default", conversation: "c1", thread, file: "log", text: `Decided in ${thread}`, by: "Ada", at });
    assert.equal(await store.putDecision(decision("t2", 20)), true);
    assert.equal(await store.putDecision({ ...decision("t1", 10), worktree: true }), true);
    assert.equal(await store.putDecision(decision("t2", 30)), false);
    assert.deepEqual(await store.decisions("default", "c1"), [{ ...decision("t1", 10), worktree: true }, decision("t2", 20)]);
    assert.deepEqual(await store.decisions("other", "c1"), []);
  });

  test(`${name}: space to-do reminders, private-reminder preferences and weekly lists are kept once each`, async () => {
    const store = await make();
    const first = { workspace: "default", conversation: "c1", todo: "t1", kind: "before_due" as const, dueKey: "2026-12-04", owner: "bob", message: "m-rem-1", thread: "th1", sentAt: 100 };
    const second = { workspace: "default", conversation: "c1", todo: "t1", kind: "overdue" as const, dueKey: "2026-12-04", owner: "bob", message: "m-rem-2", thread: "th1", sentAt: 200 };
    assert.equal(await store.putTodoReminder(first), true);
    assert.equal(await store.putTodoReminder({ ...first, message: "m-dup" }), false);
    assert.equal(await store.putTodoReminder(second), true);
    assert.deepEqual(await store.todoReminder("default", "t1", "before_due", "2026-12-04"), first);
    assert.equal(await store.todoReminder("other", "t1", "before_due", "2026-12-04"), undefined);
    assert.deepEqual(await store.todoReminderByMessage("default", "m-rem-1"), first);
    assert.equal(await store.todoReminderByMessage("other", "m-rem-1"), undefined);
    assert.deepEqual(await store.todoRemindersByMessages("default", ["m-rem-1", "m-rem-2"]), [first, second]);
    assert.deepEqual(await store.todoRemindersByMessages("default", []), []);
    assert.deepEqual(await store.todoRemindersInThread("default", "c1", "th1"), [first, second]);
    assert.deepEqual(await store.todoRemindersInThread("other", "c1", "th1"), []);

    assert.equal(await store.todoPreference("default", "c1", "bob"), undefined);
    await store.putTodoPreference({ workspace: "default", conversation: "c1", user: "bob", remindInPrivate: true, updatedAt: 50 });
    assert.deepEqual(await store.todoPreference("default", "c1", "bob"), { workspace: "default", conversation: "c1", user: "bob", remindInPrivate: true, updatedAt: 50 });
    await store.putTodoPreference({ workspace: "default", conversation: "c1", user: "bob", remindInPrivate: false, updatedAt: 60 });
    assert.equal((await store.todoPreference("default", "c1", "bob"))?.remindInPrivate, false);

    assert.equal(await store.putTodoWeekly({ workspace: "default", conversation: "c1", period: "2026-12-07", message: "m-wk-1", sentAt: 300 }), true);
    assert.equal(await store.putTodoWeekly({ workspace: "default", conversation: "c1", period: "2026-12-07", message: "m-wk-dup", sentAt: 301 }), false);
    assert.equal(await store.putTodoWeekly({ workspace: "default", conversation: "c1", period: "2026-12-14", sentAt: 400 }), true);
    assert.deepEqual((await store.todoWeeklies("default", "c1", 5)).map((entry) => [entry.period, entry.message]), [["2026-12-14", undefined], ["2026-12-07", "m-wk-1"]]);
    assert.deepEqual(await store.todoWeeklies("other", "c1", 5), []);
  });

  test(`${name}: pins, batched welcomes, violation flags, inactive proposals and member activity hold the contract`, async () => {
    const store = await make();
    await store.putConversation(conversation("c1"));
    await store.putConversation(conversation("c2"));
    // Pins: newest first, idempotent upsert, remove returns boolean, forgotten on message removal.
    await store.putPin({ workspace: "default", conversation: "c1", message: "m1", pinnedBy: "ada", pinnedAt: 100, note: "Key decision" });
    await store.putPin({ workspace: "default", conversation: "c1", message: "m2", pinnedBy: "ada", pinnedAt: 200, byAgent: "agent-1" });
    await store.putPin({ workspace: "other", conversation: "c1", message: "m1", pinnedBy: "ada", pinnedAt: 150 });
    assert.deepEqual((await store.pins("default", "c1")).map((entry) => entry.message), ["m2", "m1"]);
    assert.equal((await store.pin("default", "c1", "m2"))?.byAgent, "agent-1");
    assert.equal(await store.removePin("default", "c1", "m2"), true);
    assert.equal(await store.removePin("default", "c1", "m2"), false);
    assert.deepEqual((await store.pins("default", "c1")).map((entry) => entry.message), ["m1"]);
    // Pending welcomes: batched and cleared atomically per batch.
    await store.putPendingWelcome({ workspace: "default", conversation: "c1", user: "bob", joinedAt: 10, batchId: "b1" });
    await store.putPendingWelcome({ workspace: "default", conversation: "c1", user: "carol", joinedAt: 20, batchId: "b1" });
    await store.putPendingWelcome({ workspace: "default", conversation: "c1", user: "dana", joinedAt: 30, batchId: "b2" });
    assert.deepEqual((await store.pendingWelcomes("default", "c1", "b1")).map((entry) => entry.user), ["bob", "carol"]);
    assert.deepEqual((await store.clearPendingWelcomes("default", "c1", "b1")).map((entry) => entry.user), ["bob", "carol"]);
    assert.deepEqual((await store.pendingWelcomes("default", "c1")).map((entry) => entry.user), ["dana"]);
    // Violation flags: deduplicated per (conversation, message, rule), resolvable.
    const flag = { workspace: "default", id: "f1", conversation: "c1", message: "m1", rule: "No external links", reason: "Contains URL", state: "open" as const, flaggedBy: "agent-1", flaggedAt: 50 };
    assert.equal(await store.putFlag(flag), true);
    assert.equal(await store.putFlag({ ...flag, id: "f2", flaggedAt: 60 }), false);
    await store.updateFlag({ ...flag, state: "dismissed", resolvedBy: "ada", resolvedAt: 70 });
    assert.equal((await store.flag("default", "f1"))?.state, "dismissed");
    assert.equal((await store.flags("default", "c1")).length, 1);
    // Inactive member proposals: one open per user, allows a new one after dismissal.
    const prop = { workspace: "default", id: "p1", conversation: "c1", user: "bob", lastActiveAt: 1, inactiveDays: 95, state: "proposed" as const, proposedBy: "agent-1", proposedAt: 100 };
    assert.equal(await store.putInactiveProposal(prop), true);
    assert.equal(await store.putInactiveProposal({ ...prop, id: "p2", proposedAt: 110 }), false);
    await store.updateInactiveProposal({ ...prop, state: "dismissed", decidedBy: "ada", decidedAt: 120 });
    assert.equal((await store.inactiveProposal("default", "p1"))?.state, "dismissed");
    assert.equal(await store.putInactiveProposal({ ...prop, id: "p3", proposedAt: 130 }), true);
    assert.equal((await store.inactiveProposals("default", "c1")).length, 2);
    // Member activity aggregates human non-removed posts and read positions.
    await store.putMessage(message("m1", 1, { conversation: "c1", sender: "ada", sentAt: 500 }));
    await store.putMessage(message("m2", 2, { conversation: "c1", sender: "agent-1", sentAt: 900, app: { name: "Mochi", requester: "ada" } }));
    await store.putRead({ workspace: "default", conversation: "c1", user: "bob", thread: "", position: 1, at: 600 });
    assert.deepEqual(await store.memberActivity("default", "c1"), [
      { user: "ada", lastMessageAt: 500, lastReadAt: 0 },
      { user: "bob", lastMessageAt: 0, lastReadAt: 600 },
    ]);
    // Forgetting records clears per message or whole conversation.
    await store.forgetManagementRecords("default", "c1", ["m1"]);
    assert.deepEqual(await store.pins("default", "c1"), []);
    assert.deepEqual(await store.flags("default", "c1"), []);
    assert.equal((await store.pendingWelcomes("default", "c1")).length, 1);
    await store.forgetManagementRecords("default", "c1");
    assert.deepEqual(await store.pendingWelcomes("default", "c1"), []);
    assert.deepEqual(await store.inactiveProposals("default", "c1"), []);
  });

  test(`${name}: the agent's unprompted messages are kept once each, read since a time and forgotten before one`, async () => {
    const store = await make();
    for (const [message, at] of [["m1", 100], ["m2", 200], ["m3", 300]] as const) await store.putUnprompted({ workspace: "default", conversation: "c1", message, thread: message === "m3" ? "t1" : "", at });
    await store.putUnprompted({ workspace: "default", conversation: "c1", message: "m2", thread: "", at: 999 });
    await store.putUnprompted({ workspace: "default", conversation: "c2", message: "n1", thread: "", at: 250 });
    await store.putUnprompted({ workspace: "other", conversation: "c1", message: "o1", thread: "", at: 250 });
    assert.deepEqual((await store.unprompted("default", "c1", 0)).map((entry) => [entry.message, entry.thread, entry.at]), [["m1", "", 100], ["m2", "", 200], ["m3", "t1", 300]]);
    assert.deepEqual((await store.unprompted("default", "c1", 200)).map((entry) => entry.message), ["m2", "m3"]);
    assert.equal(await store.forgetUnprompted("default", 260), 3);
    assert.deepEqual((await store.unprompted("default", "c1", 0)).map((entry) => entry.message), ["m3"]);
    assert.deepEqual(await store.unprompted("default", "c2", 0), []);
    assert.equal((await store.unprompted("other", "c1", 0)).length, 1);
    await store.releaseUnprompted("default", "m3");
    assert.deepEqual(await store.unprompted("default", "c1", 0), []);
  });

  test(`${name}: places for unprompted messages counted and reserved in one transaction are never given past the limit`, async () => {
    const store = await make();
    // Twenty wakes at once for a limit of six, as managed mode reserves before it wakes the agent (AGH-032).
    const reserved = await Promise.all(Array.from({ length: 20 }, (_, index) => store.atomically("default", async (inside) => {
      if ((await inside.unprompted("default", "c9", 0)).length >= 6) return false;
      await inside.putUnprompted({ workspace: "default", conversation: "c9", message: `q${index}`, thread: "", at: 500 + index });
      return true;
    })));
    assert.equal(reserved.filter(Boolean).length, 6);
    assert.equal((await store.unprompted("default", "c9", 0)).length, 6);
  });

  test(`${name}: conversations are kept, a direct message is found by its people, and only discoverable spaces are offered`, async () => {
    const store = await make();
    await store.putConversation(conversation("c1", { description: "Plans", room: "!r1", settings: { membersMayAdd: false, everyone: "managers" } }));
    await store.putConversation(conversation("d1", { kind: "direct", name: "", directKey: "ada|grace" }));
    await store.putConversation(conversation("s1", { discoverable: true, name: "Beta" }));
    await store.putConversation(conversation("s2", { discoverable: true, name: "Alpha" }));
    await store.putConversation(conversation("s3", { discoverable: true, allowsGuests: true }));
    await store.putConversation(conversation("o1", { workspace: "other" }));
    assert.deepEqual(await store.conversation("default", "c1"), conversation("c1", { description: "Plans", room: "!r1", settings: { membersMayAdd: false, everyone: "managers" } }));
    assert.equal(await store.conversation("other", "c1"), undefined);
    assert.equal((await store.direct("default", "ada|grace"))?.id, "d1");
    assert.equal((await store.conversationByRoom("default", "!r1"))?.id, "c1");
    assert.equal(await store.conversationByRoom("other", "!r1"), undefined);
    await assert.rejects(store.putConversation(conversation("d2", { kind: "direct", directKey: "ada|grace" })));
    assert.deepEqual((await store.discoverable("default")).map((entry) => entry.id), ["s2", "s1"]);
    await store.putConversation(conversation("s1", { discoverable: true, deletedAt: 5 }));
    assert.deepEqual((await store.allConversations("default", 2)).map((entry) => entry.id), ["c1", "d1"]);
    assert.deepEqual((await store.allConversations("default", 5, "d1")).map((entry) => entry.id), ["s2", "s3"]);
    assert.deepEqual(await store.workspaces(), ["default", "other"]);
  });

  test(`${name}: a retried provider send returns its original event without advancing the stream`, async () => {
    const store = await make();
    const entry = { workspace: "default", room: "r1", sender: "ada", txKey: "t1", eventId: "e1", at: 10,
      payload: { message: { text: "One" } }, searchText: "one" };
    const append = (input: typeof entry) => store.atomically("default", tx => tx.appendProviderMessage(input));
    const first = await append(entry);
    assert.deepEqual(first, { ...entry, type: "message", seq: 1 });
    assert.deepEqual(await append({ ...entry, eventId: "retry", at: 20 }), first);
    assert.equal((await append({ ...entry, txKey: "t2", eventId: "e2" })).seq, 2);
    assert.equal(await store.latestProviderSeq("default"), 2);
  });

  test(`${name}: Chat search follows committed provider changes and hydrates only the current built-in event`, async () => {
    const store = await make();
    await store.putConversation(conversation("c1"));
    await store.putMessage(message("m1", 1, { editEvent: "edit" }));
    const base = { workspace: "default", room: "r1", sender: "ada", at: 10, payload: {} };
    await store.atomically("default", async tx => {
      await tx.appendProviderMessage({ ...base, txKey: "send", eventId: "$m1", searchText: "before" });
      await tx.putProviderEvent({ ...base, seq: await tx.nextProviderSeq("default"), type: "edit", eventId: "edit", target: "$m1", searchText: "after" });
    });
    assert.deepEqual(await store.providerSearchHeads(), [{ workspace: "default", seq: 2 }]);
    assert.deepEqual(await store.providerSearchChanges("default", 1, 1), [{ room: "r1", eventId: "edit", seq: 2, searchText: "after" }]);
    assert.deepEqual(await store.providerSearchChanges("other", 0, 5), []);
    const lookup = (ids: string[]) => store.messagesByEvents("default", ids, "builtin");
    assert.deepEqual(await lookup(["$m1"]), []);
    assert.deepEqual((await lookup(["$m1", "edit"])).map(row => row.id), ["m1"]);
    await store.atomically("default", async tx => {
      await tx.redactProviderEvent("default", "r1", "edit", 11);
      await tx.putProviderEvent({ ...base, seq: await tx.nextProviderSeq("default"), type: "redaction", eventId: "delete", target: "edit" });
    });
    assert.deepEqual(await lookup(["edit"]), []);
    assert.deepEqual(await store.providerSearchChanges("default", 1, 2), [
      { room: "r1", eventId: "edit", seq: 2 },
      { room: "r1", eventId: "delete", seq: 3, remove: "edit" },
    ]);
  });

  test(`${name}: members keep their role, state, history and preferences`, async () => {
    const store = await make();
    await store.putConversation(conversation("c1", { changedAt: 15 }));
    await store.putMember(member("c1", "ada", { role: "manager" }));
    await store.putMember(member("c1", "grace", { addedAt: 2, firstPosition: 7, history: { mode: "last", count: 20 }, addedBy: "ada", notify: "all", muted: true, starred: true }));
    assert.deepEqual(await store.member("default", "c1", "grace"), member("c1", "grace", { addedAt: 2, firstPosition: 7, history: { mode: "last", count: 20 }, addedBy: "ada", notify: "all", muted: true, starred: true }));
    await store.putMember(member("c1", "ada", { role: "manager", state: "left", changedAt: 3 }));
    const readers = ["ada", ...Array.from({ length: 500 }, (_, i) => `unknown-${i}`), "grace"];
    assert.deepEqual([...await store.readerRoles("default", "c1", readers)], [["grace", "member"]]);
    assert.equal((await store.readerRoles("other", "c1", readers)).size, 0);
    assert.deepEqual((await store.members("default", "c1")).map((entry) => `${entry.user} ${entry.state}`), ["ada left", "grace active"]);
    assert.deepEqual((await store.memberships("default", "grace")).map((entry) => entry.conversation), ["c1"]);
    assert.deepEqual(await store.memberships("other", "grace"), []);
    await store.putMember(member("c1", "zoe", { addedAt: 1 }));
    await store.putMember(member("c1", "bea", { addedAt: 1 }));
    assert.deepEqual(await store.activeMemberIds("default", "c1", true), ["bea", "zoe", "grace"]);
    assert.deepEqual(await store.activeMemberIds("other", "c1", true), []);
    await store.putConversation(conversation("c1", { workspace: "other" }));
    await store.putMember(member("c1", "lin", { workspace: "other" }));
    const room = await store.conversation("default", "c1");
    const grace = await store.member("default", "c1", "grace");
    assert.deepEqual(await store.conversationMembership("default", "c1", "grace"), { conversation: room, member: grace });
    assert.equal((await store.conversationMembership("default", "c1", "ada"))?.member.state, "left");
    assert.equal(await store.conversationMembership("other", "c1", "grace"), undefined);
    assert.equal(await store.conversationMembership("default", "c1", "lin"), undefined);
    await store.putConversation(conversation("deleted", { deletedAt: 100 }));
    await store.putMember(member("deleted", "grace"));
    assert.deepEqual(await store.activeConversationMemberships("default", "grace"), [{ conversation: room, member: grace }]);
    assert.deepEqual(await store.activeConversationMemberships("default", "grace", ["deleted", "c1", "c1"]), [{ conversation: room, member: grace }]);
    assert.deepEqual(await store.activeConversationMemberships("default", "grace", ["deleted"]), []);
    assert.deepEqual(await store.activeConversationMemberships("default", "grace", []), []);
    assert.deepEqual(await store.activeConversationMemberships("default", "ada"), []);
    assert.deepEqual(await store.activeConversationMemberships("other", "grace"), []);
  });

  test(`${name}: notification candidates include selected active members and unmuted All subscribers`, async () => {
    const store = await make();
    await store.putConversation(conversation("c1"));
    for (const user of ["ordinary", "mentioned", "subscribed", "muted", "removed"]) {
      await store.putMember(member("c1", user, {
        notify: ["subscribed", "muted", "removed"].includes(user) ? "all" : "default",
        muted: user === "muted", state: user === "removed" ? "removed" : "active",
      }));
    }
    const users = async (selected?: string[]) => (await store.projectionMembers("default", "c1", selected)).map(entry => entry.user).sort();
    assert.deepEqual((await store.activeMemberIds("default", "c1")).sort(), ["mentioned", "muted", "ordinary", "subscribed"]);
    assert.deepEqual(await users(), ["mentioned", "muted", "ordinary", "subscribed"]);
    assert.deepEqual(await users(["mentioned", "muted", "removed", "unknown"]), ["mentioned", "muted", "subscribed"]);
    assert.deepEqual(await users([]), ["subscribed"]);
    assert.deepEqual(await users(["mentioned", ...Array.from({ length: 600 }, (_, i) => "unknown-" + i)]), ["mentioned", "subscribed"]);
    assert.deepEqual(await store.projectionMembers("other", "c1", ["mentioned"]), []);
  });

  test(`${name}: positions rise, messages are indexed by id and event, and timelines page in order`, async () => {
    const store = await make();
    await store.putConversation(conversation("c1"));
    const positions = await store.atomically("default", async (inside) => [await inside.nextPosition("default"), await inside.nextPosition("default")]);
    assert.ok(positions[1] > positions[0]);
    for (let index = 1; index <= 5; index++) await store.putMessage(message(`m${index}`, index, { files: index === 2 ? ["f1", "f2"] : [] }));
    await store.putMessage(message("r1", 6, { thread: "m2", sender: "grace", mentions: ["ada"] }));
    await store.putMessage(message("r2", 7, { thread: "m2", removedAt: 8, removedBy: "author" }));
    await store.putMessage(message("n1", 8, { eventId: "notice:n1", notice: { kind: "added", by: "ada", people: ["grace"], history: { mode: "none" } } }));
    assert.deepEqual(await store.message("default", "r1"), message("r1", 6, { thread: "m2", sender: "grace", mentions: ["ada"] }));
    // A voice message keeps its recording's facts and where its transcript stands; the transcript's event is found like an edit's.
    const clip = { media: "mxc://chat.test/abc", mediaType: "audio/wav", size: 64_044, seconds: 2, waveform: [0, 512, 1024], transcript: "pending" as const, language: "en-US" };
    await store.putMessage(message("v1", 20, { voice: clip }));
    assert.deepEqual(await store.message("default", "v1"), message("v1", 20, { voice: clip }));
    await store.putMessage(message("v1", 20, { voice: { ...clip, transcript: "ready" }, editEvent: "$v1-transcript" }));
    assert.deepEqual((await store.messagesByEvents("default", ["$v1-transcript"])).map((entry) => entry.voice?.transcript), ["ready"]);
    assert.deepEqual(await store.deleteMessages("default", ["v1"]), [message("v1", 20, { voice: { ...clip, transcript: "ready" }, editEvent: "$v1-transcript" })]);
    assert.equal((await store.messageByEvent("default", "$m3"))?.id, "m3");
    assert.equal(await store.hasMessage("default", "m3", "$new-event"), true);
    assert.equal(await store.hasMessage("default", "new-id", "$m3"), true);
    assert.equal(await store.hasMessage("default", "new-id", "$new-event"), false);
    assert.equal(await store.hasMessage("other", "m3", "$m3"), false);
    assert.deepEqual((await store.messagesByEvents("default", ["$m1", "$m4", "$nothing"])).map((entry) => entry.id), ["m1", "m4"]);
    assert.deepEqual((await store.messagesById("default", ["m4", "m1", "nothing"])).map((entry) => entry.id), ["m1", "m4"]);
    assert.deepEqual(await store.messagesById("other", ["m1"]), []);
    assert.deepEqual(await store.messagesById("default", []), []);
    await store.putMessage(message("m3", 3, { editedAt: 31, editEvent: "$m3-edit" }));
    assert.deepEqual((await store.messagesByEvents("default", ["$m3-edit"])).map((entry) => entry.id), ["m3"]);
    await assert.rejects(store.putMessage(message("x", 9, { eventId: "$m1" })));
    const page = (query: Partial<Parameters<ChatRepository["timeline"]>[2]>) =>
      store.timeline("default", "c1", { thread: "", from: 0, limit: 10, order: "desc", ...query }).then((found) => found.map((entry) => entry.id));
    assert.deepEqual(await page({}), ["n1", "m5", "m4", "m3", "m2", "m1"]);
    assert.deepEqual(await page({ before: 4, limit: 2 }), ["m3", "m2"]);
    assert.deepEqual(await page({ after: 2, order: "asc", limit: 2 }), ["m3", "m4"]);
    assert.deepEqual(await page({ from: 3, before: 6 }), ["m5", "m4", "m3"]);
    assert.deepEqual(await page({ from: 3, after: 1, before: 5, order: "asc" }), ["m3", "m4"]);
    assert.deepEqual(await page({ from: 3, after: 3, before: 5 }), ["m4"]);
    assert.deepEqual(await page({ from: 3, after: 4, before: 5 }), []);
    assert.deepEqual(await page({ thread: "m2", order: "asc" }), ["r1", "r2"]);
    const order = (after: number, limit: number, conversation?: string) => store.messagesAfter("default", after, limit, conversation).then((found) => found.map((entry) => entry.id));
    assert.deepEqual(await order(0, 3), ["m1", "m2", "m3"]);
    assert.deepEqual(await order(5, 10), ["r1", "r2", "n1"]);
    assert.deepEqual(await order(5, 10, "c1"), ["r1", "r2", "n1"]);
    assert.deepEqual(await order(0, 10, "elsewhere"), []);
    assert.deepEqual(await store.messagesAfter("other", 0, 10), []);
    assert.deepEqual(await store.threads("default", "c1", ["m2", "m3"], 0), [{ root: "m2", replies: 1, lastAt: 60, lastPosition: 6, repliers: ["grace"] }]);
    assert.deepEqual((await store.withFiles("default", "c1", { from: 0, limit: 5 })).map((entry) => entry.files), [["f1", "f2"]]);
    // What a post gave the conversation on its files is kept with it (CA5; a card sent as "can view" or "can edit").
    await store.putMessage(message("m2", 2, { files: ["f1", "f2"], shared: { f1: "editor", f2: "viewer" } }));
    assert.deepEqual((await store.message("default", "m2"))?.shared, { f1: "editor", f2: "viewer" });
    assert.equal((await store.message("default", "m1"))?.shared, undefined);
    assert.deepEqual(await store.editState("default", "m1"), { retaining: false, pending: [] });
    await store.putEditState("default", "m1", { retaining: true, pending: ["edit-1"] });
    await store.putMessage(message("m1", 1));
    assert.deepEqual(await store.editState("default", "m1"), { retaining: true, pending: ["edit-1"] });
    assert.deepEqual((await store.deleteMessages("default", ["m1", "r1"])).map((entry) => entry.id).sort(), ["m1", "r1"]);
    assert.deepEqual(await store.deleteMessages("default", ["m1", "r1"]), []);
    assert.equal(await store.editState("default", "m1"), undefined);
    assert.equal(await store.message("default", "m1"), undefined);
    assert.deepEqual((await store.expired("default", ["space"], 45, 10)).map((entry) => entry.id), ["m2", "m3", "m4"]);
    assert.deepEqual((await store.expired("default", ["direct", "group"], 45, 10)), []);
    assert.deepEqual(await store.stats("default"), { conversations: 1, messages: 4 });
  });

  test(`${name}: app replies keep their requester and task state without sharing a person's identity`, async () => {
    const store = await make();
    const room = conversation("c1", { encrypted: true });
    await store.putConversation(room);
    await store.putMember(member("c1", "grace"));
    assert.equal((await store.conversationMembership("default", "c1", "grace"))?.conversation.encrypted, true);

    await store.putMessage(message("m1", 1));
    const reply = message("status", 2, { thread: "m1", sender: "grace",
      app: { name: "Reviewer", requester: "ada", task: "review", state: "queued" } });
    await store.putMessage(reply);
    assert.deepEqual(await store.messageByEvent("default", reply.eventId), reply);
    const update = { ...reply, app: { ...reply.app!, state: "running" as const } };
    await store.putMessage(update);
    assert.deepEqual(await store.timeline("default", "c1", { thread: "m1", from: 0, limit: 5, order: "asc" }), [update]);
    assert.deepEqual(await store.threads("default", "c1", ["m1"], 0), [
      { root: "m1", replies: 1, lastAt: reply.sentAt, lastPosition: 2, repliers: [] },
    ]);
    assert.deepEqual(await store.threadUnread("default", "grace", "c1", ["m1"], 0), [{ root: "m1", unread: 1, mentions: 0 }]);
  });

  test(`${name}: delayed task edits and retries keep the highest sequence across projections`, async () => {
    const store = await make();
    const room = conversation("c1", { room: "!room" });
    await store.putConversation(room);
    const app = { name: "Planner", connector: "planner", requester: "ada", task: "plan" };
    const draft: ProviderMessage = { id: "status", text: "", mentions: [], everyone: false, files: [] };
    const deps = { roles: async () => new Map<string, string>(), now: () => 1 };
    const context = systemContext(room.workspace);
    await store.atomically(room.workspace, (repo) => project(repo, deps, room, {
      type: "message", room: "!room", eventId: "$post", at: 1,
      message: { ...draft, app: { ...app, state: "running", sequence: 2 } },
    }, context));
    for (const [sequence, state, at, expected] of [
      [1, "queued", 50, "running"], [2, "failed", 51, "running"], [3, "waiting_for_input", 40, "waiting_for_input"],
      [4, "completed", 30, "completed"], [3, "waiting_for_input", 60, "completed"],
    ] as const) {
      await store.atomically(room.workspace, (repo) => project(repo, deps, room, {
        type: "edit", room: "!room", eventId: "$edit" + at, target: "$post", at,
        message: { ...draft, app: { ...app, state, sequence } },
      }, context));
      assert.equal((await store.message(room.workspace, draft.id))?.app?.state, expected);
    }
    assert.equal((await store.message(room.workspace, draft.id))?.stateSequence, 4);
  });

  test(`${name}: simultaneous acknowledgements advance a read position once`, async () => {
    const store = await make();
    await store.putConversation(conversation("c1"));
    await store.putMember(member("c1", "grace"));
    const marker = { workspace: "default", conversation: "c1", user: "grace", thread: "", position: 20 };
    const attempts = await Promise.all(Array.from({ length: 12 }, (_, at) => store.putRead({ ...marker, at })));
    assert.equal(attempts.filter(Boolean).length, 1);
    assert.equal(await store.putRead({ ...marker, position: 19, at: 30 }), false);
    assert.deepEqual(await store.reads("default", "grace", "c1"), [{ ...marker, at: attempts.indexOf(true) }]);
  });

  test(`${name}: search batches thread state with a separate history floor and read marker for each room`, async () => {
    const store = await make();
    for (const id of ["c1", "c2"]) await store.putConversation(conversation(id));
    await store.putMessage(message("m1", 1));
    await store.putMessage(message("m2", 2, { conversation: "c2" }));
    await store.putMessage(message("m3", 3));
    await store.putMessage(message("r1", 4, { thread: "m1", mentions: ["grace"] }));
    await store.putMessage(message("r2", 5, { conversation: "c2", thread: "m2", mentions: ["grace"] }));
    await store.putMessage(message("r3", 6, { thread: "m1", sender: "grace" }));
    await store.putMessage(message("r4", 7, { conversation: "c2", thread: "m2", sender: "bob", everyone: true }));
    await store.putMessage(message("r5", 8, { thread: "m1", expiresAt: 100 }));
    await store.putMessage(message("r6", 9, { conversation: "c2", thread: "m2", removedAt: 95, removedBy: "author" }));
    await store.putRead({ workspace: "default", conversation: "c1", thread: "m1", user: "grace", position: 4, at: 50 });
    const follow = { workspace: "default", conversation: "c1", user: "grace", thread: "m3", following: true, at: 51 };
    const resolution = { workspace: "default", conversation: "c2", thread: "m2", by: "ada", at: 52 };
    await store.putFollow(follow);
    await store.putFollow({ ...follow, user: "ada", thread: "m1" });
    await store.putResolution(resolution);
    const roots = [{ conversation: "c2", root: "m2", from: 6 }, { conversation: "c1", root: "m1", from: 1 }, { conversation: "c1", root: "m3", from: 1 }];
    const details = await store.threadDetails("default", "grace", roots, 100);
    assert.deepEqual(details, {
      threads: [
        { root: "m2", replies: 1, lastAt: 70, lastPosition: 7, repliers: ["bob"] },
        { root: "m1", replies: 2, lastAt: 60, lastPosition: 6, repliers: ["grace", "ada"] },
      ],
      unread: [{ root: "m2", unread: 1, mentions: 1 }, { root: "m1", unread: 0, mentions: 0 }, { root: "m3", unread: 0, mentions: 0 }],
      follows: [follow], resolutions: [resolution],
    });
    const empty = { threads: [], unread: [], follows: [], resolutions: [] };
    assert.deepEqual(await store.threadDetails("default", "grace", [], 100), empty);
    const missing = { ...empty, unread: [{ root: "m2", unread: 0, mentions: 0 }] };
    assert.deepEqual(await store.threadDetails("default", "grace", [{ conversation: "c1", root: "m2", from: 1 }], 100), missing);
    assert.deepEqual(await store.threadDetails("other", "grace", roots.slice(0, 1), 100), missing);
  });

  test(`${name}: unread counts keep the main timeline, mentions and followed threads apart`, async () => {
    const store = await make();
    await store.putConversation(conversation("c1"));
    await store.putConversation(conversation("c2"));
    await store.putMember(member("c1", "ada"));
    await store.putMember(member("c1", "grace", { firstPosition: 2 }));
    await store.putMember(member("c2", "grace", { state: "left" }));
    await store.putMessage(message("m1", 1));
    await store.putMessage(message("m2", 2));
    await store.putMessage(message("m3", 3, { mentions: ["grace"] }));
    await store.putMessage(message("m4", 4, { sender: "grace" }));
    await store.putMessage(message("m5", 5, { removedAt: 6, removedBy: "author" }));
    await store.putMessage(message("r1", 6, { thread: "m2" }));
    await store.putMessage(message("r2", 7, { thread: "m2", mentions: ["grace"] }));
    await store.putMessage(message("r3", 8, { thread: "m3" }));
    await store.putMessage(message("x1", 9, { conversation: "c2" }));
    await store.putFollow({ workspace: "default", conversation: "c1", thread: "m2", user: "grace", following: true, at: 1 });
    await store.putFollow({ workspace: "default", conversation: "c1", thread: "m3", user: "grace", following: false, at: 1 });
    assert.deepEqual(await store.unread("default", "grace"), [{ conversation: "c1", unread: 2, mentions: 2, threadUnread: 1 }]);
    assert.deepEqual(await store.threadUnread("default", "grace", "c1", ["m2", "m3"], 2), [{ root: "m2", unread: 2, mentions: 1 }, { root: "m3", unread: 1, mentions: 0 }]);
    // Reading the main timeline leaves the thread's replies unread (CHAT-030).
    assert.equal(await store.putRead({ workspace: "default", conversation: "c1", user: "grace", thread: "", position: 5, at: 10 }), true);
    assert.equal(await store.putRead({ workspace: "default", conversation: "c1", user: "grace", thread: "", position: 4, at: 11 }), false);
    assert.deepEqual(await store.unread("default", "grace"), [{ conversation: "c1", unread: 0, mentions: 1, threadUnread: 1 }]);
    await store.putRead({ workspace: "default", conversation: "c1", user: "grace", thread: "m2", position: 6, at: 12 });
    assert.deepEqual(await store.unread("default", "grace"), [{ conversation: "c1", unread: 0, mentions: 1, threadUnread: 1 }]);
    await store.putRead({ workspace: "default", conversation: "c1", user: "grace", thread: "m2", position: 7, at: 13 });
    assert.deepEqual(await store.unread("default", "grace"), [{ conversation: "c1", unread: 0, mentions: 0, threadUnread: 0 }]);
    assert.deepEqual((await store.reads("default", "grace", "c1")).map((entry) => `${entry.thread}:${entry.position}`).sort(), [":5", "m2:7"]);
    assert.deepEqual((await store.mentioning("default", "grace", { limit: 10 })).map((entry) => entry.id), ["r2", "m3"]);
    assert.deepEqual((await store.followers("default", "c1", "m2")).map((entry) => entry.user), ["grace"]);
    assert.deepEqual((await store.follows("default", "grace", "c1")).map((entry) => `${entry.thread} ${entry.following}`).sort(), ["m2 true", "m3 false"]);
    assert.deepEqual((await store.followed("default", "grace", 10)).map((entry) => entry.thread), ["m2"]);
  });

  test(`${name}: unread broadcasts and personal mentions use each timeline's own read and membership floor`, async () => {
    const store = await make();
    await store.putConversation(conversation("c1"));
    await store.putMember(member("c1", "grace", { firstPosition: 10 }));
    const both = { everyone: true, mentions: ["grace"] };
    await store.putMessage(message("before-join", 9, both));
    await store.putMessage(message("first-visible", 10, both));
    await store.putMessage(message("own", 11, { ...both, sender: "grace" }));
    await store.putMessage(message("notice", 12, { ...both, notice: { kind: "added", by: "ada", people: ["grace"], history: { mode: "none" } } }));
    await store.putMessage(message("root", 13, { ...both, removedAt: 14, removedBy: "author" }));
    await store.putMessage(message("broadcast-reply", 14, { thread: "root", everyone: true }));
    await store.putMessage(message("named-reply", 15, { thread: "root", mentions: ["grace"] }));
    await store.putMessage(message("named-main", 16, { mentions: ["grace", "grace"] }));
    await store.putFollow({ workspace: "default", conversation: "c1", thread: "root", user: "grace", following: true, at: 1 });
    const counts = async (unread: number, mentions: number, threadUnread: number) => {
      assert.deepEqual(await store.unread("default", "grace"), [{ conversation: "c1", unread, mentions, threadUnread }]);
    };
    const read = (thread: string, position: number) => store.putRead({ workspace: "default", conversation: "c1", user: "grace", thread, position, at: position });
    await counts(2, 4, 1);
    await read("", 10);
    await counts(1, 3, 1);
    await read("root", 14);
    await counts(1, 2, 1);
    await read("", 16);
    await counts(0, 1, 1);
    // A personal mention becoming a broadcast stays one mention; a removed reply counts toward neither total.
    await store.putMessage(message("named-reply", 15, { thread: "root", ...both }));
    await counts(0, 1, 1);
    await store.putMessage(message("named-reply", 15, { thread: "root", ...both, removedAt: 17 }));
    await counts(0, 0, 0);
  });

  test(`${name}: a mention whose marks are held back is an ordinary unread message until they are lifted (MN1)`, async () => {
    const store = await make();
    await store.putConversation(conversation("c1"));
    await store.putMember(member("c1", "ada"));
    await store.putMember(member("c1", "grace"));
    await store.putMessage(message("m1", 1, { mentions: ["grace"] }));
    await store.putMessage(message("m2", 2, { everyone: true }));
    await store.putMessage(message("r1", 3, { thread: "m1", mentions: ["grace"] }));
    await store.holdMentionMarks("default", "c1", "m1", ["grace"], 10);
    await store.holdMentionMarks("default", "c1", "m2", ["grace"], 10);
    await store.holdMentionMarks("default", "c1", "r1", ["grace"], 10);
    await store.holdMentionMarks("default", "c1", "r1", ["grace"], 11);
    // Held: unread at once, and a mention nowhere: not counted, not in the Mentions view, not awaiting her reply.
    assert.deepEqual(await store.unread("default", "grace"), [{ conversation: "c1", unread: 2, mentions: 0, threadUnread: 0 }]);
    assert.deepEqual(await store.threadUnread("default", "grace", "c1", ["m1"], 0), [{ root: "m1", unread: 1, mentions: 0 }]);
    assert.deepEqual(await store.mentioning("default", "grace", { limit: 10 }), []);
    assert.deepEqual(await store.awaitingReply("default", "grace", undefined, 10), []);
    assert.deepEqual(await store.awaitingReply("default", "grace", "c1", 10), []);
    // Lifted one by one, each is a mention from then on; a mark lifted once is not lifted again.
    assert.deepEqual([await store.mentionMarkHeld("default", "m1", "grace"), await store.mentionMarkHeld("default", "m1", "ada")], [true, false]);
    assert.equal(await store.liftMentionMark("default", "m1", "grace"), true);
    assert.equal(await store.liftMentionMark("default", "m1", "grace"), false);
    assert.equal(await store.mentionMarkHeld("default", "m1", "grace"), false);
    assert.equal(await store.liftMentionMark("default", "m1", "ada"), false);
    assert.deepEqual(await store.unread("default", "grace"), [{ conversation: "c1", unread: 2, mentions: 1, threadUnread: 0 }]);
    assert.deepEqual((await store.mentioning("default", "grace", { limit: 10 })).map((entry) => entry.id), ["m1"]);
    assert.deepEqual(await store.awaitingReply("default", "grace", undefined, 10), [{ conversation: "c1", source: "m1", root: "m1" }]);
    assert.equal(await store.liftMentionMark("default", "m2", "grace"), true);
    assert.equal(await store.liftMentionMark("default", "r1", "grace"), true);
    assert.deepEqual(await store.unread("default", "grace"), [{ conversation: "c1", unread: 2, mentions: 3, threadUnread: 0 }]);
    assert.deepEqual(await store.threadUnread("default", "grace", "c1", ["m1"], 0), [{ root: "m1", unread: 1, mentions: 1 }]);
    assert.deepEqual((await store.mentioning("default", "grace", { limit: 10 })).map((entry) => entry.id), ["r1", "m2", "m1"]);
    assert.deepEqual(await store.awaitingReply("default", "grace", undefined, 10), [{ conversation: "c1", source: "r1", root: "m1" }]);
    // A held mark goes with its message.
    await store.putMessage(message("m4", 4, { mentions: ["grace"] }));
    await store.holdMentionMarks("default", "c1", "m4", ["grace"], 12);
    await store.deleteMessages("default", ["m4"]);
    assert.equal(await store.liftMentionMark("default", "m4", "grace"), false);
  });

  test(`${name}: reactions, notifications, pauses, the provider's place and upload folders are kept`, async () => {
    const store = await make();
    await store.putConversation(conversation("c1"));
    await store.putMessage(message("m1", 1));
    const reaction = { workspace: "default", conversation: "c1", message: "m1", user: "grace", emoji: "\u{1F44D}", eventId: "$e1", at: 5 };
    await store.putReaction(reaction);
    await store.putReaction({ ...reaction, eventId: "$e2", at: 6 });
    await store.putReaction({ ...reaction, user: "ada", eventId: "$e3", at: 7 });
    assert.deepEqual((await store.reactions("default", ["m1"])).map((entry) => entry.eventId), ["$e2", "$e3"]);
    await store.starMessage({ workspace: "default", personId: "ada", messageId: "m1", conversationId: "c1", starredAt: 7 });
    const origin = { conversation: "original", message: "source", conversationName: "Source", authorName: "Ada", sentAt: 1 };
    await store.bindForward("default", "ada", "op", "digest");
    await store.recordForward("default", "ada", "op", { address: "c1", message: "m1", origin });
    const page = await store.messageDetails("default", "ada", ["m1", "missing", "m1"]);
    assert.deepEqual(page.reactions, await store.reactions("default", ["m1"]));
    assert.deepEqual(page.starredIds, ["m1"]);
    assert.deepEqual(page.forwards, [{ message: "m1", origin }]);
    assert.deepEqual((await store.messageDetails("default", "grace", ["m1"])).starredIds, []);
    const empty = { reactions: [], starredIds: [], proposals: [], polls: [], surveys: [], forwards: [] };
    assert.deepEqual(await store.messageDetails("other", "ada", ["m1"]), empty);
    assert.deepEqual(await store.messageDetails("default", "ada", []), empty);
    assert.deepEqual(await store.reactionByEvent("default", "$e3"), { ...reaction, user: "ada", eventId: "$e3", at: 7 });
    await store.removeReaction("default", "$e3");
    assert.equal(await store.reactionByEvent("default", "$e3"), undefined);
    const notification = { workspace: "default", id: "n1", user: "grace", conversation: "c1", thread: "", message: "m1", position: 1, reason: "mention" as const, at: 10 };
    await store.putNotification(notification);
    await store.putNotification({ ...notification, id: "n2", thread: "m1", position: 3, at: 11 });
    assert.deepEqual((await store.notifications("default", "grace", { limit: 5 })).map((entry) => entry.id), ["n2", "n1"]);
    await store.readNotifications("default", "grace", "c1", "", 2, 20);
    assert.deepEqual(await store.notification("default", "n1"), { ...notification, readAt: 20 });
    assert.equal((await store.notification("default", "n2"))?.readAt, undefined);
    assert.equal(await store.pausedUntil("default", "grace"), undefined);
    await store.putPause("default", "grace", 500);
    assert.equal(await store.pausedUntil("default", "grace"), 500);
    await store.putPause("default", "grace", undefined);
    assert.equal(await store.pausedUntil("default", "grace"), undefined);
    await store.putStream("default", "s10", 1);
    await store.putStream("default", "s12", 2);
    assert.equal(await store.stream("default"), "s12");
    assert.equal(await store.stream("other"), undefined);
  });

  test(`${name}: a transaction keeps all of its changes or none`, async () => {
    const store = await make();
    await assert.rejects(store.atomically("default", async (inside) => {
      await inside.putConversation(conversation("c9"));
      throw new Error("stop");
    }));
    assert.equal(await store.conversation("default", "c9"), undefined);
    await store.atomically("default", async (inside) => {
      await inside.putConversation(conversation("c9"));
      await inside.putMember(member("c9", "ada"));
    });
    assert.equal((await store.member("default", "c9", "ada"))?.state, "active");
  });

  test(`${name}: space meetings keep proposals, votes, Meet links, and lookup by poll message or Meet id (CA6)`, async () => {
    const store = await make();
    await store.putConversation(conversation("c1"));
    const first = {
      workspace: "default", id: "mtg-1", conversation: "c1", thread: "m1", state: "proposed" as const,
      title: "Q4 sync", durationMinutes: 30, askedBy: "ada", invitees: ["ada", "bob"], agenda: "• Review launch",
      slots: [{ start: "2026-12-07T15:00:00.000Z", end: "2026-12-07T15:30:00.000Z" }],
      votes: { "0": ["ada"] }, pollMessageId: "poll-1", createdAt: 100, updatedAt: 100, version: 1,
    };
    await store.putSpaceMeeting(first);
    assert.deepEqual(await store.spaceMeeting("default", "mtg-1"), first);
    assert.deepEqual(await store.spaceMeetingsByMessages("default", ["poll-1", "other"]), [first]);
    assert.deepEqual((await store.messageDetails("default", "ada", ["poll-1"])).proposals, [first]);
    const scheduled = { ...first, state: "scheduled" as const, chosenSlot: 0, meetId: "meet-9", calendarEventId: "evt-9", updatedAt: 200, version: 2 };
    assert.equal(await store.swapSpaceMeeting(scheduled, 99), false);
    assert.equal(await store.swapSpaceMeeting(scheduled, 1), true);
    assert.equal(await store.swapSpaceMeeting({ ...scheduled, version: 3 }, 1), false);
    assert.deepEqual(await store.spaceMeetingByMeet("default", "meet-9"), scheduled);
    assert.deepEqual(await store.spaceMeetings("default", "c1", "m1"), [scheduled]);
    assert.deepEqual(await store.spaceMeetings("default", "c1", "other-thread"), []);
    assert.equal(await store.spaceMeeting("other", "mtg-1"), undefined);
  });

  test(`${name}: polls, anonymous surveys, and daily stand-ups preserve unlinkable anonymity and atomic updates (CA7)`, async () => {
    const store = await make();
    await store.putConversation(conversation("c1"));

    // Named poll + vote replacement
    const namedPoll = {
      workspace: "default", id: "poll-1", conversation: "c1", messageId: "m-poll-1", question: "Lunch?",
      options: ["Pizza", "Sushi"], multiple: false, anonymous: false, state: "open" as const,
      createdBy: "ada", createdAt: 100, version: 1,
    };
    await store.putPoll(namedPoll);
    assert.deepEqual(await store.poll("default", "poll-1"), namedPoll);
    assert.deepEqual(await store.pollsByMessages("default", ["m-poll-1"]), [namedPoll]);
    await store.replacePollVotes("default", "poll-1", "ada", [0], 110);
    await store.replacePollVotes("default", "poll-1", "ada", [1], 120);
    assert.deepEqual((await store.pollVotes("default", "poll-1")).map((v) => [v.user, v.optionIndex]), [["ada", 1]]);
    assert.equal(await store.swapPoll({ ...namedPoll, state: "closed", closedAt: 200, version: 2 }, 99), false);
    assert.equal(await store.swapPoll({ ...namedPoll, state: "closed", closedAt: 200, version: 2 }, 1), true);

    // Anonymous poll: receipts and votes are completely separate
    const anonPoll = { ...namedPoll, id: "poll-2", messageId: "m-poll-2", anonymous: true, createdAt: 150 };
    await store.putPoll(anonPoll);
    assert.equal(await store.putPollReceipt("default", "poll-2", "ada"), true);
    assert.equal(await store.putPollReceipt("default", "poll-2", "ada"), false);
    assert.equal(await store.hasPollReceipt("default", "poll-2", "ada"), true);
    assert.equal(await store.pollReceiptCount("default", "poll-2"), 1);
    assert.deepEqual(await store.pollReceiptsForUser("default", ["poll-1", "poll-2"], "ada"), ["poll-2"]);
    await store.addPollAnonVotes("default", [{ workspace: "default", poll: "poll-2", id: "anon-vote-1", optionIndex: 0 }]);
    assert.deepEqual((await store.pollAnonVotes("default", "poll-2")).map((v) => v.optionIndex), [0]);

    // Anonymous survey: receipts have no response link, responses have no respondent or timestamp
    const survey = {
      workspace: "default", id: "srv-1", conversation: "c1", messageId: "m-srv-1", title: "Retro",
      anonymous: true, state: "open" as const,
      questions: [{ id: "q1", prompt: "Feedback", kind: "text" as const }],
      createdBy: "ada", createdAt: 300, version: 1,
    };
    await store.putSurvey(survey);
    assert.deepEqual(await store.surveysByMessages("default", ["m-srv-1"]), [survey]);
    const cards = await store.messageDetails("default", "ada", ["m-srv-1", "m-poll-2"]);
    assert.deepEqual(cards.surveys, [survey]);
    assert.deepEqual(cards.polls, [anonPoll]);
    assert.equal(await store.putSurveyReceipt("default", "srv-1", "ada"), true);
    assert.equal(await store.putSurveyReceipt("default", "srv-1", "ada"), false);
    assert.equal(await store.surveyReceiptCount("default", "srv-1"), 1);
    await store.addSurveyResponse({
      workspace: "default", survey: "srv-1", id: "resp-uuid-b", answers: [{ questionId: "q1", text: "Great sprint" }],
    });
    const responses = await store.surveyResponses("default", "srv-1");
    assert.equal(responses.length, 1);
    assert.equal(responses[0].respondent, undefined);
    assert.equal(responses[0].submittedAt, undefined);
    assert.equal((await store.surveyResponseCounts("default", ["srv-1"])).get("srv-1"), 1);
    assert.equal(await store.swapSurvey({ ...survey, state: "closed", closedAt: 400, version: 2 }, 1), true);

    // Daily stand-up config, round, and prompts with once-only reminder
    const cfg = {
      workspace: "default", conversation: "c1", enabled: true, time: "09:30", cutoffMinutes: 60, remindAfterMinutes: 30,
      questions: ["Yesterday?", "Today?", "Blockers?"], participants: [], updatedBy: "ada", updatedAt: 500, version: 1,
    };
    await store.putStandupConfig(cfg);
    assert.deepEqual(await store.standupConfig("default", "c1"), cfg);
    const round = {
      workspace: "default", id: "rnd-1", conversation: "c1", date: "2026-12-07", state: "collecting" as const,
      questions: cfg.questions, expected: ["ada", "bob"], off: ["carol"],
      askedAt: 600, remindAt: 630, cutoffAt: 660, createdAt: 600, version: 1,
    };
    assert.equal(await store.putStandupRound(round), true);
    assert.equal(await store.putStandupRound({ ...round, id: "rnd-dup" }), false);
    assert.deepEqual(await store.standupRoundByDate("default", "c1", "2026-12-07"), round);
    await store.putStandupPrompt({ workspace: "default", round: "rnd-1", conversation: "c1", user: "ada", promptedAt: 600 });
    assert.equal(await store.markStandupReminded("default", "rnd-1", "ada", 630), true);
    assert.equal(await store.markStandupReminded("default", "rnd-1", "ada", 640), false);
    await store.putStandupPrompt({
      workspace: "default", round: "rnd-1", conversation: "c1", user: "ada", promptedAt: 600, remindedAt: 630, submittedAt: 645,
      answers: [{ question: "Today?", answer: "Ship CA7" }],
    });
    assert.equal((await store.standupPrompt("default", "rnd-1", "ada"))?.submittedAt, 645);
    assert.equal(await store.swapStandupRound({ ...round, state: "compiled", compiledAt: 660, version: 2 }, 1), true);
  });

  test(`${name}: lifecycle pin, monotonic clearHistory, expiry due scan, ephemeral timers/read trigger and classified search hold the contract`, async () => {
    const store = await make();
    await store.putConversation(conversation("c1"));
    await store.putConversation(conversation("c2"));
    await store.putConversation(conversation("eph1", {
      kind: "ephemeral",
      name: "",
      ephemeralConfig: { initiator: "ada", readSeconds: 30, unreadSeconds: 3600 },
    }));
    await store.putConversation(conversation("other-c", { workspace: "other" }));
    await store.putMember(member("c1", "ada", { role: "manager" }));
    await store.putMember(member("c1", "grace", { firstPosition: 2 }));
    await store.putMember(member("c2", "grace", { firstPosition: 0 }));
    await store.putMember(member("eph1", "ada"));
    await store.putMember(member("eph1", "grace"));

    // Personal pin: set and unset independently of starring.
    await store.setPin("default", "c1", "grace", 500, 500);
    assert.equal((await store.member("default", "c1", "grace"))?.pinnedAt, 500);
    assert.equal((await store.conversationMembership("default", "c1", "grace"))?.member.pinnedAt, 500);
    await store.setPin("default", "c1", "grace", null, 510);
    assert.equal((await store.member("default", "c1", "grace"))?.pinnedAt, undefined);

    // Personal clearHistory: monotonic floor; lower values never regress it.
    assert.equal(await store.clearHistory("default", "c1", "grace", 4, 600), 4);
    assert.equal(await store.clearHistory("default", "c1", "grace", 2, 610), 4);
    assert.equal(await store.clearHistory("default", "c1", "grace", 6, 620), 6);
    assert.equal((await store.member("default", "c1", "grace"))?.clearedBeforePosition, 6);
    assert.equal((await store.conversationMembership("default", "c1", "grace"))?.member.clearedBeforePosition, 6);
    assert.equal(await store.clearHistory("default", "c1", "missing", 10, 625), 0);

    // Messages with historyEnabled, expiry deadlines, mentions, files, and thread replies.
    await store.putMessage(message("m1", 5, { sender: "ada", mentions: ["grace"], files: ["f1"] }));
    await store.putMessage(message("m2", 6, { sender: "ada", mentions: ["grace"], files: ["f2"] }));
    await store.putMessage(message("m3", 7, { sender: "ada", mentions: ["grace"], files: ["f3"], historyEnabled: false, expiresAt: 1_000 }));
    await store.putMessage(message("m4", 8, { sender: "ada", mentions: ["grace"], files: ["f4"], historyEnabled: false, expiresAt: 2_000 }));
    await store.putMessage(message("m5", 9, { sender: "ada", historyEnabled: true }));
    await store.putMessage(message("r-exp", 10, { thread: "m5", sender: "ada", mentions: ["grace"], expiresAt: 1_000 }));
    await store.putMessage(message("r-live", 11, { thread: "m5", sender: "ada", mentions: ["grace"], expiresAt: 2_000 }));
    await store.putMessage(message("other-m", 1, { workspace: "other", conversation: "other-c", expiresAt: 500 }));
    await store.putFollow({ workspace: "default", conversation: "c1", thread: "m5", user: "grace", following: true, at: 1 });

    // Round-trip of historyEnabled (three states: undefined, false, true) and expiresAt.
    assert.equal((await store.message("default", "m1"))?.historyEnabled, undefined);
    assert.equal((await store.message("default", "m3"))?.historyEnabled, false);
    assert.equal((await store.message("default", "m5"))?.historyEnabled, true);

    // Timeline, threads, unread, unreadMessages, threadUnread, mentioning, withFiles honor clearedBeforePosition and now.
    assert.deepEqual((await store.timeline("default", "c1", { thread: "", from: 7, limit: 2, order: "desc", now: 1_500 })).map((m) => m.id), ["m5", "m4"]);
    assert.deepEqual((await store.timeline("default", "c1", { thread: "", from: 7, limit: 5, order: "asc", now: 1_500 })).map((m) => m.id), ["m4", "m5"]);
    assert.deepEqual((await store.threads("default", "c1", ["m5"], 7, 1_500)).map((t) => [t.root, t.replies]), [["m5", 1]]);
    assert.deepEqual(await store.unread("default", "grace", 1_500), [
      { conversation: "c1", unread: 2, mentions: 2, threadUnread: 1 },
      { conversation: "c2", unread: 0, mentions: 0, threadUnread: 0 },
      { conversation: "eph1", unread: 0, mentions: 0, threadUnread: 0 },
    ]);
    assert.deepEqual((await store.unreadMessages("default", "grace", "c1", 7, 10, 1_500)).map((m) => m.id), ["m4", "m5", "r-live"]);
    assert.deepEqual(await store.threadUnread("default", "grace", "c1", ["m5"], 7, 1_500), [{ root: "m5", unread: 1, mentions: 1 }]);
    assert.deepEqual((await store.mentioning("default", "grace", { limit: 10, now: 1_500 })).map((m) => m.id), ["r-live", "m4"]);
    assert.deepEqual((await store.withFiles("default", "c1", { from: 7, limit: 10, now: 1_500 })).map((m) => m.id), ["m4"]);

    // dueForExpiry returns only non-removed due rows in the workspace ordered by expiresAt ASC.
    await store.putMessage(message("m-removed-due", 12, { expiresAt: 500, removedAt: 600, removedBy: "expiry" }));
    assert.deepEqual((await store.dueForExpiry("default", 1_500, 10)).map((m) => m.id), ["m3", "r-exp"]);
    assert.deepEqual((await store.dueForExpiry("default", 2_000, 2)).map((m) => m.id), ["m3", "r-exp"]);
    assert.deepEqual((await store.dueForExpiry("other", 1_500, 10)).map((m) => m.id), ["other-m"]);

    // Ephemeral config, timer update, atomic read-trigger (never extending expiresAt), and idempotent end.
    assert.deepEqual((await store.conversation("default", "eph1"))?.ephemeralConfig, { initiator: "ada", readSeconds: 30, unreadSeconds: 3600 });
    await store.updateEphemeralTimer("default", "eph1", { initiator: "ada", readSeconds: 10, unreadSeconds: 1800 }, 1_000);
    assert.deepEqual((await store.conversation("default", "eph1"))?.ephemeralConfig, { initiator: "ada", readSeconds: 10, unreadSeconds: 1800 });

    await store.putMessage(message("e1", 20, { conversation: "eph1", unreadExpiresAt: 50_000, expiresAt: 50_000 }));
    await store.putMessage(message("e2", 21, { conversation: "eph1", unreadExpiresAt: 15_000, expiresAt: 15_000 }));
    await store.putMessage(message("e3", 22, { conversation: "eph1", unreadExpiresAt: 10_000, expiresAt: 10_000 }));
    await store.putMessage(message("e4", 23, { conversation: "eph1", unreadExpiresAt: 50_000, expiresAt: 50_000, removedAt: 9_000, removedBy: "author" }));
    // At now = 10_000 with readSeconds = 10 (readDeadline = 20_000):
    // - e1 tightens from 50_000 to 20_000
    // - e2 stays at 15_000 (never extends!)
    // - e3 is already expired (10_000 <= 10_000), skipped
    // - e4 is removed, skipped
    const triggered = await store.triggerEphemeralRead("default", "eph1", ["e1", "e2", "e3", "e4", "e1"], 10_000, 10);
    assert.deepEqual(triggered, [
      { id: "e1", expiresAt: 20_000, readTriggeredAt: 10_000 },
      { id: "e2", expiresAt: 15_000, readTriggeredAt: 10_000 },
    ]);
    // Second trigger is a no-op because readTriggeredAt is already set.
    assert.deepEqual(await store.triggerEphemeralRead("default", "eph1", ["e1", "e2"], 11_000, 5), []);
    assert.equal((await store.message("default", "e1"))?.readTriggeredAt, 10_000);
    assert.equal((await store.message("default", "e1"))?.expiresAt, 20_000);
    assert.equal((await store.message("default", "e2"))?.expiresAt, 15_000);

    await store.endEphemeral("default", "eph1", "grace", 12_000);
    await store.endEphemeral("default", "eph1", "ada", 13_000);
    const ended = await store.conversation("default", "eph1");
    assert.equal(ended?.ephemeralEndedAt, 12_000);
    assert.equal(ended?.ephemeralEndedBy, "grace");

    // Unclassified messages queue + setMessageClassifications + searchByType.
    await store.putMessage(message("c2-img", 30, { conversation: "c2", sender: "ada", sentAt: 3_000, hasImage: true, hasFile: true, classifiedAt: 3_000 }));
    await store.putMessage(message("c2-vid", 31, { conversation: "c2", sender: "grace", sentAt: 3_100, hasVideo: true, hasFile: true, classifiedAt: 3_100 }));
    await store.putMessage(message("c2-lnk", 32, { conversation: "c2", sender: "ada", sentAt: 3_200, hasLink: true, classifiedAt: 3_200 }));
    await store.putMessage(message("c2-txt", 33, { conversation: "c2", sender: "ada", sentAt: 3_300, classifiedAt: 3_300 }));
    await store.putMessage(message("c2-exp", 34, { conversation: "c2", sender: "ada", sentAt: 3_400, hasImage: true, expiresAt: 1_500, classifiedAt: 3_400 }));
    await store.putMessage(message("c2-uncls", 35, { conversation: "c2", sender: "ada", sentAt: 3_500 }));
    await store.putMessage(message("c2-notice", 36, { conversation: "c2", eventId: "notice:c2-notice", notice: { kind: "created", by: "ada" } }));

    const unclassified = await store.unclassifiedMessages("default", 3);
    assert.equal(unclassified[0]?.id, "c2-uncls");
    assert.ok(!unclassified.some((m) => m.id === "c2-notice" || m.id === "c2-txt" || m.id === "m-removed-due"));
    await store.setMessageClassifications("default", [
      { id: "c2-uncls", hasImage: false, hasVideo: false, hasLink: true, hasFile: true, classifiedAt: 4_000 },
    ]);
    const classified = await store.message("default", "c2-uncls");
    assert.equal(classified?.hasLink, true);
    assert.equal(classified?.hasFile, true);
    assert.equal(classified?.hasImage, undefined);
    assert.equal(classified?.classifiedAt, 4_000);
    assert.ok(!(await store.unclassifiedMessages("default", 50)).some((m) => m.id === "c2-uncls"));

    assert.deepEqual((await store.searchByType("default", {
      conversations: ["c1", "c2"], floors: { c1: 7, c2: 0 }, type: "image", now: 1_500, limit: 10,
    })).map((m) => m.id), ["c2-img"]);
    assert.deepEqual((await store.searchByType("default", {
      conversations: ["c2"], floors: { c2: 0 }, type: "video", sender: "grace", now: 1_500, limit: 10,
    })).map((m) => m.id), ["c2-vid"]);
    assert.deepEqual((await store.searchByType("default", {
      conversations: ["c2"], floors: { c2: 0 }, type: "link", after: 3_150, before: 3_600, now: 1_500, limit: 10,
    })).map((m) => m.id), ["c2-uncls", "c2-lnk"]);
    assert.deepEqual((await store.searchByType("default", {
      conversations: ["c2"], floors: { c2: 0 }, type: "file", beforePosition: 35, now: 1_500, limit: 10,
    })).map((m) => m.id), ["c2-vid", "c2-img"]);
    assert.deepEqual((await store.searchByType("default", {
      conversations: ["c2"], floors: { c2: 33 }, type: "text", now: 1_500, limit: 10,
    })).map((m) => m.id), ["c2-txt"]);
  });
}
