import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { ChatMessage, ConversationView, FlagView, InactiveMemberView, PinView } from "@open-workspace/chat-contracts";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { WorkspaceRequest } from "@open-workspace/core/request";
import { SPACE_ROLE_ACTS, type SpaceAgentView } from "@open-workspace/core/space-agent";
import { matchRuleViolation } from "./management.ts";
import { as, chatFor, people, startHomeserver } from "./testing-setup.ts";

/*
 * Space group management by the space's agent (CA3; AGH-220 to AGH-227, HAT-79 to HAT-83):
 * batched welcomes with rules, join requests with directory-grounded manager advice and guarded
 * auto-admit, AX2-safe duplicate linking and one-time off-topic space routing, private rule
 * violation flags, pins for people and agent pin/unpin tidiness, and inactive member proposals
 * with permanent refusal of agent member removal.
 *
 * Full-stack HTTP + MCP + real AX1 delegations + identity.activity.undo on both SQLite and
 * PostgreSQL is in apps/api/src/chat-space-management.test.ts.
 */

let homeserver: Awaited<ReturnType<typeof startHomeserver>>;
before(async () => { homeserver = await startHomeserver(); });
after(async () => { await homeserver.stop(); });

const agents = { ada: { id: "agent-ada", name: "Mochi" }, grace: { id: "agent-grace", name: "Pico" } };

const refusal = async (work: Promise<unknown>) => {
  try { await work; } catch (error) { if (error instanceof WorkspaceError) return { code: error.code, message: error.message }; throw error; }
  assert.fail("expected refusal");
};

for (const kind of ["group", "space"] as const) {
  test(`${kind}: guest conversion retires appointments without silently restoring them on return`, async () => {
    const { call, roles, chat } = chatFor(homeserver.url);
    const { id: conversation } = await call<ConversationView>("chat.conversation.create", {
      kind, ...(kind === "space" && { name: "Review" }), people: ["bob", "grace", "mei"], allowsGuests: true,
    }, as("grace"));
    for (const user of ["mei", "bob"]) {
      await call("chat.member.update", { conversation, user, role: "manager" }, as("grace"));
    }
    for (const user of ["bob", "grace"]) {
      roles.set(user, "guest");
      await chat.forget("acme", user, "guest");
      await chat.forget("acme", user, "guest");
      roles.set(user, "member");
      const { may } = await call<ConversationView>("chat.conversation.get", { conversation }, as(user));
      assert.equal(may.manageRoles.allowed, false);
      assert.equal(may.removeMembers.allowed, false);
    }
    const successor = await call<ConversationView>("chat.conversation.get", { conversation }, as("mei"));
    assert.equal(successor.may.manageRoles.allowed, true);
  });

  test(`${kind}: ownership transfer leaves daily moderation with managers and protects the successor`, async () => {
    const { call } = chatFor(homeserver.url);
    const room = await call<ConversationView>("chat.conversation.create", {
      kind, ...(kind === "space" && { name: "Review" }), people: ["grace", "bob", "mei"],
    }, as("ada"));
    const conversation = room.id;
    const view = (user: string) => call<ConversationView>("chat.conversation.get", { conversation }, as(user));
    const change = (by: string, user: string, role: string) => call("chat.member.update", { conversation, user, role }, as(by));
    const remove = (by: string, user: string) => call("chat.member.remove", { conversation, user }, as(by));
    const owners = async () => (await call<{ id: string; isOwner?: boolean }[]>("chat.member.list", { conversation }, as("bob")))
      .filter(member => member.isOwner).map(member => member.id);
    assert.deepEqual(await owners(), ["ada"]);
    assert.equal((await refusal(remove("bob", "mei"))).code, "forbidden");
    await change("ada", "grace", "manager");
    assert.equal((await view("grace")).may.removeMembers.allowed, true);
    assert.equal((await view("grace")).may.manageRoles.allowed, false);
    assert.equal((await refusal(change("grace", "bob", "manager"))).code, "forbidden");
    assert.equal((await refusal(remove("grace", "ada"))).code, "forbidden");
    assert.equal((await refusal(change("ada", "ada", "member"))).code, "conflict");
    await remove("grace", "mei");
    await change("ada", "bob", "owner");
    assert.deepEqual(await owners(), ["bob"]);
    assert.equal((await view("ada")).may.manageRoles.allowed, false);
    assert.equal((await refusal(change("ada", "grace", "member"))).code, "forbidden");
    assert.equal((await refusal(remove("ada", "bob"))).code, "forbidden");
    if (kind === "space") {
      assert.equal((await refusal(call("chat.conversation.delete", { conversation }, as("ada")))).code, "forbidden");
      assert.equal((await view("bob")).may.deleteSpace.allowed, true);
    }
    await change("bob", "ada", "member");
    await call("chat.conversation.leave", { conversation }, as("bob"));
    assert.equal((await view("grace")).may.manageRoles.allowed, true);
    assert.equal((await view("ada")).may.manageRoles.allowed, false);
  });
}

async function createSpace(options: Parameters<typeof chatFor>[2] = {}, members = ["grace", "bob", "mei"]) {
  const world = chatFor(homeserver.url, {}, { agents, ...options });
  const space = await world.call<ConversationView>("chat.conversation.create", {
    kind: "space", name: "Engineering", discoverable: true, people: members,
  }, as("ada"));
  const resource = { workspace: "acme", type: "chat.conversation", id: space.id };
  const mention = (text: string, who: string, thread?: string) => world.call<ChatMessage>("chat.message.send", {
    conversation: space.id, text: `@Mochi ${text}`, ...(thread ? { thread } : {}),
    mentions: [{ ref: { kind: "agent", id: "agent-ada", resource }, start: 0, length: 6 }],
  }, as(who));
  const messages = async (who = "ada", thread?: string) =>
    (await world.call<{ messages: ChatMessage[] }>("chat.message.list", { conversation: space.id, ...(thread ? { thread } : {}) }, as(who))).messages;
  return { ...world, space, mention, messages };
}

test("matchRuleViolation checks only written rules and ignores compliant messages (AGH-225)", () => {
  const rules = ["No vendor promotions or unsolicited sales pitches.", "Never post customer passwords or API keys in chat."];
  assert.equal(matchRuleViolation("Let's review the Q3 roadmap tomorrow.", rules), undefined);
  assert.equal(matchRuleViolation("Check out our unsolicited vendor promotions today!", rules)?.rule, rules[0]);
  assert.equal(matchRuleViolation("Staging password=supersecret123 for everyone.", rules)?.rule, rules[1]);
  assert.equal(matchRuleViolation("Anything goes", []), undefined);
});

test("HAT-79: agent welcomes one joiner and batches five joiners within 10 minutes into one welcome with rules (AGH-220)", async () => {
  let clock = 10_000_000;
  // Add extra people to roles for a 5-person join burst.
  const roles = new Map(people.map((person) => [person.id, person.role]));
  const world = await createSpace({ now: () => clock, roles }, ["grace"]);
  await world.call("chat.agent.appoint", {
    conversation: world.space.id,
    duties: ["welcoming"],
    rules: ["Keep discussions respectful.", "Post deployment notices in threads."],
    welcome: { intro: "Welcome to Engineering!", startHere: "Read the onboarding doc first." },
  }, as("ada"));

  // In "mentioned" mode, joining triggers no unprompted welcome.
  await world.call("chat.member.add", { conversation: world.space.id, people: ["bob"] }, as("ada"));
  await world.deliver();
  clock += 601_000;
  await world.welcomesDue(clock);
  assert.equal((await world.messages()).filter((m) => m.sender.kind === "app").length, 0);

  // Switch to managed mode: adding a single member schedules a batched welcome posted once due.
  await world.call("chat.agent.mode.set", { conversation: world.space.id, mode: "managed" }, as("ada"));
  await world.call("chat.member.add", { conversation: world.space.id, people: ["mei"] }, as("ada"));
  await world.deliver();
  // Before the 10-minute batch window ends, nothing is posted yet.
  clock += 300_000;
  await world.welcomesDue(clock);
  assert.equal((await world.messages()).filter((m) => m.sender.kind === "app").length, 0);
  // Once the 10-minute window elapses, one welcome message posts with rules and start-here guidance.
  clock += 301_000;
  await world.welcomesDue(clock);
  const firstWelcomes = (await world.messages()).filter((m) => m.sender.kind === "app");
  assert.equal(firstWelcomes.length, 1);
  assert.match(firstWelcomes[0].text, /Welcome to Engineering!/);
  assert.match(firstWelcomes[0].text, /Mei Lin/);
  assert.match(firstWelcomes[0].text, /Keep discussions respectful\./);
  assert.match(firstWelcomes[0].text, /Read the onboarding doc first\./);
  assert.equal(world.of("chat.agent.welcomed").length, 1);

  // Five joins within the 10-minute batch window produce ONE combined welcome message naming all of them, not five separate messages.
  const batchStart = clock;
  for (const [index, user] of ["lee", "hedy", "bob", "mei", "grace"].entries()) {
    await world.repository.putPendingWelcome({ workspace: "acme", conversation: world.space.id, user, joinedAt: batchStart + index * 30_000, batchId: "batch-5" });
  }
  const res = await world.management!.welcomeDue("acme", { conversation: world.space.id, batchId: "batch-5" }, { id: "batch-5", correlationid: "batch-5" });
  assert.equal(res.welcomed, true);
  assert.equal((res.result as { users: string[] }).users.length, 3, "only active members in space are welcomed");
  const allWelcomes = (await world.messages()).filter((m) => m.sender.kind === "app");
  assert.equal(allWelcomes.length, 2, "joins within one window produce one additional welcome message");
  assert.match(allWelcomes[1].text, /Bob Kahn/);
  assert.match(allWelcomes[1].text, /Mei Lin/);
  assert.match(allWelcomes[1].text, /Grace Hopper/);
});

test("HAT-80: join approval routes to managers with directory advice hidden from requester; guarded auto-admit only when configured and set to free (AGH-221)", async () => {
  const world = await createSpace({
    groups: { lee: ["grp-eng"] },
    groupNames: { "grp-eng": "Engineering" },
  }, ["grace", "bob"]);
  await world.call("chat.conversation.update", { conversation: world.space.id, settings: { joinApproval: true } }, as("ada"));
  await world.call("chat.agent.appoint", {
    conversation: world.space.id, duties: ["housekeeping"], admitGroups: ["grp-eng"],
  }, as("ada"));
  await world.call("chat.agent.mode.set", { conversation: world.space.id, mode: "managed" }, as("ada"));

  // Direct join is refused when joinApproval is on.
  const directRefused = await refusal(world.call("chat.conversation.join", { conversation: world.space.id }, as("lee")));
  assert.equal(directRefused.code, "forbidden");
  assert.match(directRefused.message, /approval/i);

  // By default chat.join.admit starts on "ask": requesting to join does NOT auto-admit Lee,
  // and routes a pending AP3 access request to managers with directory-backed advice.
  const requested = await world.call<{ admitted: boolean; request?: WorkspaceRequest }>("chat.join.request", {
    conversation: world.space.id, message: "Joining the core team",
  }, as("lee"));
  assert.equal(requested.admitted, false);
  assert.ok(requested.request);
  assert.equal(requested.request.state, "waiting");
  // Requester does NOT see the private manager advice on the request view!
  assert.equal(requested.request.shown?.advice, undefined, "asker must not see manager advice");

  // Manager sees the request WITH directory-grounded advice naming Lee's Engineering group.
  const mgrList = await world.call<WorkspaceRequest[]>("workspace.request.list", { role: "decider", states: ["waiting"] }, as("ada"));
  const pending = mgrList.find((r) => r.id === requested.request!.id);
  assert.ok(pending);
  assert.equal(pending.shown?.advice?.fit, "matches");
  assert.match(pending.shown?.advice?.summary ?? "", /Engineering/);

  // Manager approves -> Lee is admitted as a member.
  await world.call("workspace.request.decide", { id: pending.id, decision: "approve" }, as("ada"));
  const afterApprove = await world.call<ConversationView>("chat.conversation.get", { conversation: world.space.id }, as("lee"));
  assert.equal(afterApprove.id, world.space.id);

  // Now move chat.join.admit to "free" with admitGroups: ["grp-eng"]:
  const current = await world.call<{ agent: SpaceAgentView }>("chat.agent.get", { conversation: world.space.id }, as("ada"));
  await world.call("chat.agent.update", {
    conversation: world.space.id, revision: current.agent.revision,
    admitGroups: ["grp-eng"],
    actRules: [{ capability: "chat.join.admit", ruling: "free" }],
  }, as("ada"));

  // Remove Lee and request again: Lee IS in Engineering -> agent auto-admits!
  await world.call("chat.member.remove", { conversation: world.space.id, user: "lee" }, as("ada"));
  const auto = await world.call<{ admitted: boolean; request?: WorkspaceRequest }>("chat.join.request", {
    conversation: world.space.id, message: "Back again",
  }, as("lee"));
  assert.equal(auto.admitted, true);
  assert.equal(auto.request, undefined);

  // Mei is NOT in grp-eng -> guarded auto-admit does NOT admit Mei; goes to managers with advice!
  const meiReq = await world.call<{ admitted: boolean; request?: WorkspaceRequest }>("chat.join.request", {
    conversation: world.space.id, message: "Can I join?",
  }, as("mei"));
  assert.equal(meiReq.admitted, false);
  assert.ok(meiReq.request);
  const meiMgr = (await world.call<WorkspaceRequest[]>("workspace.request.list", { role: "decider", states: ["waiting"] }, as("ada"))).find((r) => r.id === meiReq.request!.id);
  assert.equal(meiMgr?.shown?.advice?.fit, "outside");
});

test("HAT-81: duplicate questions link earlier answered threads (respecting AX2 pre-join isolation) and off-topic questions suggest the right space once (AGH-222, AGH-223)", async () => {
  const world = await createSpace({}, ["grace", "bob"]);
  const billing = await world.call<ConversationView>("chat.conversation.create", {
    kind: "space", name: "Billing Support", description: "Invoices, refunds and payment plans", discoverable: true, people: ["grace"],
  }, as("ada"));
  await world.call("chat.agent.appoint", {
    conversation: world.space.id,
    duties: ["answering", "housekeeping"],
    relatedSpaces: [{ topic: "invoices billing payment", conversation: billing.id }],
  }, as("ada"));

  // Earlier question answered by a person:
  const first = await world.call<ChatMessage>("chat.message.send", { conversation: world.space.id, text: "How do we deploy canary builds to staging?" }, as("grace"));
  await world.call("chat.message.send", { conversation: world.space.id, thread: first.id, text: "Run pnpm deploy:canary from the release branch." }, as("bob"));

  // Same question asked again -> agent links the earlier thread!
  const dup = await world.mention("how do we deploy canary builds to staging?", "bob");
  await world.deliver();
  const dupReplies = (await world.messages("bob", dup.id)).filter((m) => m.sender.kind === "app");
  assert.equal(dupReplies.length, 1);
  assert.match(dupReplies[0].text, new RegExp(first.id));

  // Add Mei with NO prior history (CHAT-004 / AX2): Mei cannot read `first`, so asking the same question again
  // MUST NOT link or reveal `first`!
  await world.call("chat.member.add", { conversation: world.space.id, people: ["mei"], history: { mode: "none" } }, as("ada"));
  const afterJoin = await world.mention("how do we deploy canary builds to staging?", "mei");
  await world.deliver();
  const safeReplies = (await world.messages("mei", afterJoin.id)).filter((m) => m.sender.kind === "app");
  assert.equal(safeReplies.length, 1);
  assert.ok(!safeReplies[0].text.includes(first.id), "earlier thread outside new member's history must not be linked");

  // Off-topic question -> suggests Billing Support once in that thread, and not a second time.
  const off = await world.mention("where do I send quarterly customer invoices?", "grace");
  await world.deliver();
  const routeReplies = (await world.messages("grace", off.id)).filter((m) => m.sender.kind === "app");
  assert.equal(routeReplies.length, 1);
  assert.match(routeReplies[0].text, /Billing Support/);
  assert.match(routeReplies[0].text, new RegExp(billing.id));

  // Follow-up in the same thread does NOT repeat the off-topic suggestion.
  await world.mention("any update on those customer invoices?", "grace", off.id);
  await world.deliver();
  const allOff = (await world.messages("grace", off.id)).filter((m) => m.sender.kind === "app");
  assert.equal(allOff.length, 2);
  assert.ok(!allOff[1].text.includes("Billing Support"));
});

test("HAT-82: rule violations are flagged privately to managers only; nothing posted publicly and nothing removed (AGH-225)", async () => {
  const world = await createSpace({}, ["grace", "bob"]);
  await world.call("chat.agent.appoint", {
    conversation: world.space.id,
    duties: ["housekeeping"],
    rules: ["No vendor promotions or unsolicited sales pitches."],
  }, as("ada"));
  await world.call("chat.agent.mode.set", { conversation: world.space.id, mode: "managed" }, as("ada"));

  const beforeMessages = (await world.messages()).length;
  const bad = await world.call<ChatMessage>("chat.message.send", {
    conversation: world.space.id, text: "Buy now! Check out our unsolicited vendor promotions!",
  }, as("bob"));
  await world.deliver();

  // Nothing posted publicly in the space, and Bob's message is NOT removed!
  const afterMessages = await world.messages();
  assert.equal(afterMessages.length, beforeMessages + 1);
  const storedBad = afterMessages.find((m) => m.id === bad.id);
  assert.ok(storedBad && !storedBad.removed);

  // Manager sees the private flag and received a private manager-only notification.
  const flags = await world.call<{ flags: FlagView[] }>("chat.flag.list", { conversation: world.space.id }, as("ada"));
  assert.equal(flags.flags.length, 1);
  assert.equal(flags.flags[0].message, bad.id);
  assert.equal(flags.flags[0].state, "open");
  assert.match(flags.flags[0].rule, /vendor promotions/i);
  const flagNotice = world.answerNotices.find((n) => n.title.id === "chat.agentFlag.title");
  assert.ok(flagNotice);
  assert.deepEqual(flagNotice.recipients, ["ada"]);

  // Non-manager cannot view or resolve flags.
  assert.equal((await refusal(world.call("chat.flag.list", { conversation: world.space.id }, as("grace")))).code, "forbidden");
  assert.equal((await refusal(world.call("chat.flag.resolve", { conversation: world.space.id, flag: flags.flags[0].id, action: "dismiss" }, as("grace")))).code, "forbidden");

  // Manager resolves the flag cleanly.
  const resolved = await world.call<{ flag: FlagView }>("chat.flag.resolve", {
    conversation: world.space.id, flag: flags.flags[0].id, action: "acknowledge",
  }, as("ada"));
  assert.equal(resolved.flag.state, "acknowledged");
  assert.equal(resolved.flag.resolvedBy, "ada");
});

test("HAT-83: pins work for people, agent proposes pinning decisions and unpinning superseded pins (or pins directly when free), and never-acts cannot be widened (AGH-224, AGH-227)", async () => {
  const world = await createSpace({}, ["grace", "bob"]);
  await world.call("chat.agent.appoint", { conversation: world.space.id, duties: ["housekeeping"] }, as("ada"));
  await world.call("chat.agent.mode.set", { conversation: world.space.id, mode: "managed" }, as("ada"));

  // People can pin and unpin directly, respecting CHAT-004 join history floor.
  const intro = await world.call<ChatMessage>("chat.message.send", { conversation: world.space.id, text: "Sprint schedule is Mondays at 10am." }, as("grace"));
  const pinned = await world.call<{ pin: PinView }>("chat.message.pin", { conversation: world.space.id, message: intro.id }, as("grace"));
  assert.equal(pinned.pin.message, intro.id);
  assert.equal((await world.call<{ pins: PinView[] }>("chat.pin.list", { conversation: world.space.id }, as("bob"))).pins.length, 1);

  // New member joined with history: none does not see pins predating their join position.
  await world.call("chat.member.add", { conversation: world.space.id, people: ["mei"], history: { mode: "none" } }, as("ada"));
  assert.equal((await world.call<{ pins: PinView[] }>("chat.pin.list", { conversation: world.space.id }, as("mei"))).pins.length, 0);
  await world.call("chat.message.unpin", { conversation: world.space.id, message: intro.id }, as("grace"));
  assert.equal((await world.call<{ pins: PinView[] }>("chat.pin.list", { conversation: world.space.id }, as("bob"))).pins.length, 0);

  // Permanent never-list guard: managers CANNOT move chat.member.remove, chat.member.update, chat.conversation.update, chat.conversation.delete, or chat.file.grant to "free" or "ask".
  const current = await world.call<{ agent: SpaceAgentView }>("chat.agent.get", { conversation: world.space.id }, as("ada"));
  for (const forbidden of ["chat.member.remove", "chat.member.update", "chat.conversation.update", "chat.conversation.delete", "chat.file.grant"]) {
    for (const ruling of ["free", "ask"] as const) {
      const err = await refusal(world.call("chat.agent.update", {
        conversation: world.space.id, revision: current.agent.revision,
        actRules: [{ capability: forbidden, ruling }],
      }, as("ada")));
      assert.equal(err.code, "invalid_input", `${forbidden} must not accept ${ruling}`);
    }
  }

  // With chat.message.pin on its default "ask", posting a decision proposes pinning to managers via AP3.
  const decision1 = await world.call<ChatMessage>("chat.message.send", {
    conversation: world.space.id, text: "Decision: we will freeze releases every Friday at 15:00.",
  }, as("grace"));
  await world.deliver();
  assert.equal((await world.call<{ pins: PinView[] }>("chat.pin.list", { conversation: world.space.id }, as("ada"))).pins.length, 0, "not pinned until manager approves");
  const waiting = await world.call<WorkspaceRequest[]>("workspace.request.list", { role: "decider", states: ["waiting"] }, as("ada"));
  const pinProposal = waiting.find((r) => r.kind === "confirmation" && r.capability === "chat.message.pin");
  assert.ok(pinProposal, "agent proposed pinning the decision to managers");

  // Manager approves the proposal -> onRequestApproved runs the pin!
  await world.call("workspace.request.decide", { id: pinProposal.id, decision: "approve" }, as("ada"));
  await world.deliver();
  const afterApproval = await world.call<{ pins: PinView[] }>("chat.pin.list", { conversation: world.space.id }, as("ada"));
  assert.equal(afterApproval.pins.length, 1);
  assert.equal(afterApproval.pins[0].message, decision1.id);

  // Move chat.message.pin to "free": next decision is pinned directly without asking!
  const beforeFree = await world.call<{ agent: SpaceAgentView }>("chat.agent.get", { conversation: world.space.id }, as("ada"));
  await world.call("chat.agent.update", {
    conversation: world.space.id, revision: beforeFree.agent.revision,
    actRules: [{ capability: "chat.message.pin", ruling: "free" }],
  }, as("ada"));
  const decision2 = await world.call<ChatMessage>("chat.message.send", {
    conversation: world.space.id, text: "Decision: we will freeze releases every Thursday at 17:00 instead.",
  }, as("grace"));
  await world.deliver();
  const afterFree = await world.call<{ pins: PinView[] }>("chat.pin.list", { conversation: world.space.id }, as("ada"));
  assert.ok(afterFree.pins.some((p) => p.message === decision2.id), "decision2 pinned directly when set to free");

  // Superseded pin check: older pin (decision1) about freezing releases is proposed for unpinning (since chat.message.unpin is still "ask").
  const unpinWaiting = await world.call<WorkspaceRequest[]>("workspace.request.list", { role: "decider", states: ["waiting"] }, as("ada"));
  const unpinProposal = unpinWaiting.find((r) => r.kind === "confirmation" && r.capability === "chat.message.unpin");
  assert.ok(unpinProposal, "superseded pin proposed for unpinning");
  await world.call("workspace.request.decide", { id: unpinProposal.id, decision: "approve" }, as("ada"));
  await world.deliver();
  const finalPins = await world.call<{ pins: PinView[] }>("chat.pin.list", { conversation: world.space.id }, as("ada"));
  assert.deepEqual(finalPins.pins.map((p) => p.message), [decision2.id]);
});

test("AGH-226 & AGH-227: inactive members past 90 days are proposed to managers only; managers decide removal in person and the agent never removes anyone", async () => {
  let clock = 1_700_000_000_000;
  const world = await createSpace({ now: () => clock }, ["grace", "bob", "mei"]);
  world.settingsValues["identity.grantUntilRevoked"] = true;
  await world.call("chat.agent.appoint", { conversation: world.space.id, duties: ["housekeeping"], duration: "until_revoked" }, as("ada"));
  await world.call("chat.agent.mode.set", { conversation: world.space.id, mode: "managed" }, as("ada"));

  // Advance 80 days: Grace posts a message (active), Bob stays silent since join.
  clock += 80 * 86_400_000;
  await world.call("chat.message.send", { conversation: world.space.id, text: "Still active here!" }, as("grace"));
  // Advance another 15 days (total 95 days since join; Grace was active 15 days ago; Bob & Mei inactive 95 days).
  clock += 15 * 86_400_000;

  // Non-manager cannot scan, list, or decide inactive proposals.
  assert.equal((await refusal(world.call("chat.inactive.scan", { conversation: world.space.id }, as("grace")))).code, "forbidden");
  assert.equal((await refusal(world.call("chat.inactive.list", { conversation: world.space.id }, as("grace")))).code, "forbidden");

  // Manager scans: Bob and Mei are proposed; Ada (manager) and Grace (active 15d ago) are NOT proposed; nobody is removed yet!
  const scan = await world.call<{ proposals: InactiveMemberView[]; thresholdDays: number }>("chat.inactive.scan", { conversation: world.space.id }, as("ada"));
  assert.equal(scan.thresholdDays, 90);
  const proposedUsers = scan.proposals.map((p) => p.user).sort();
  assert.deepEqual(proposedUsers, ["bob", "mei"]);

  const membersBefore = (await world.call<ConversationView>("chat.conversation.get", { conversation: world.space.id }, as("ada"))).memberCount;
  assert.equal(membersBefore, 4, "scanning never removes members");

  // Agent context is refused from deciding removal (personInPerson).
  const bobProposal = scan.proposals.find((p) => p.user === "bob")!;
  const meiProposal = scan.proposals.find((p) => p.user === "mei")!;
  const agentContext = { ...as("ada"), actor: { ...as("ada").actor, agent: { id: "agent-ada", name: "Mochi" } } };
  assert.equal((await refusal(world.call("chat.inactive.decide", {
    conversation: world.space.id, proposal: bobProposal.id, decision: "remove",
  }, agentContext))).code, "forbidden");

  // Manager removes Bob in person and dismisses Mei's proposal.
  const removed = await world.call<{ proposal: InactiveMemberView }>("chat.inactive.decide", {
    conversation: world.space.id, proposal: bobProposal.id, decision: "remove",
  }, as("ada"));
  assert.equal(removed.proposal.state, "removed");
  const dismissed = await world.call<{ proposal: InactiveMemberView }>("chat.inactive.decide", {
    conversation: world.space.id, proposal: meiProposal.id, decision: "dismiss",
  }, as("ada"));
  assert.equal(dismissed.proposal.state, "dismissed");

  // Bob is no longer in the space; Mei remains!
  assert.equal((await refusal(world.call("chat.conversation.get", { conversation: world.space.id }, as("bob")))).code, "not_found");
  assert.equal((await world.call<ConversationView>("chat.conversation.get", { conversation: world.space.id }, as("mei"))).id, world.space.id);
});

test("B1: relatedSpaces enforces caller visibility, private spaces are not suggested to non-members, and spaces with guests do not suggest discoverable org spaces", async () => {
  const world = await createSpace({}, ["grace", "bob"]);
  // Private space created by Grace without Ada -> Ada cannot attach it to relatedSpaces (not_found).
  const secretForGrace = await world.call<ConversationView>("chat.conversation.create", {
    kind: "space", name: "Executive Compensation", discoverable: false, people: [],
  }, as("grace"));
  const invisibleErr = await refusal(world.call("chat.agent.appoint", {
    conversation: world.space.id, duties: ["housekeeping"],
    relatedSpaces: [{ topic: "compensation", conversation: secretForGrace.id }],
  }, as("ada")));
  assert.equal(invisibleErr.code, "not_found");

  // Private space created by Ada (with Grace, NOT Bob) -> Ada can attach it,
  // but because Bob is in world.space and NOT in privateFin, the agent MUST NOT suggest privateFin!
  const privateFin = await world.call<ConversationView>("chat.conversation.create", {
    kind: "space", name: "Private Treasury", description: "Treasury invoices and wire transfers", discoverable: false, people: ["grace"],
  }, as("ada"));
  await world.call("chat.agent.appoint", {
    conversation: world.space.id, duties: ["answering", "housekeeping"],
    relatedSpaces: [{ topic: "treasury wire transfers", conversation: privateFin.id }],
  }, as("ada"));
  const askedPrivate = await world.mention("where do we send treasury wire transfers?", "grace");
  await world.deliver();
  const privReplies = (await world.messages("bob", askedPrivate.id)).filter((m) => m.sender.kind === "app");
  assert.equal(privReplies.length, 1);
  assert.ok(!privReplies[0].text.includes("Private Treasury") && !privReplies[0].text.includes(privateFin.id), "private space must not be suggested when a member is not in it");

  // A space that allows guests (with guest Hedy) must NOT suggest discoverable org spaces (even if configured or discoverable).
  const orgBilling = await world.call<ConversationView>("chat.conversation.create", {
    kind: "space", name: "Org Billing", description: "Quarterly billing invoices and payments", discoverable: true, people: ["grace"],
  }, as("ada"));
  const guestSpace = await world.call<ConversationView>("chat.conversation.create", {
    kind: "space", name: "Partner Room", discoverable: false, allowsGuests: true, people: ["grace", "hedy"],
  }, as("ada"));
  await world.call("chat.agent.appoint", {
    conversation: guestSpace.id, duties: ["answering", "housekeeping"],
    relatedSpaces: [{ topic: "billing invoices", conversation: orgBilling.id }],
  }, as("ada"));
  const guestResource = { workspace: "acme", type: "chat.conversation", id: guestSpace.id };
  const askedGuest = await world.call<ChatMessage>("chat.message.send", {
    conversation: guestSpace.id, text: "@Mochi where do quarterly billing invoices go?",
    mentions: [{ ref: { kind: "agent", id: "agent-ada", resource: guestResource }, start: 0, length: 6 }],
  }, as("grace"));
  await world.deliver();
  const guestReplies = (await world.call<{ messages: ChatMessage[] }>("chat.message.list", { conversation: guestSpace.id, thread: askedGuest.id }, as("hedy"))).messages.filter((m) => m.sender.kind === "app");
  assert.equal(guestReplies.length, 1);
  assert.ok(!guestReplies[0].text.includes("Org Billing") && !guestReplies[0].text.includes(orgBilling.id), "discoverable org space must not be suggested in a guest space");
});

test("B2: join-request approval validates discoverable and requester eligibility before committing", async () => {
  const roles = new Map(people.map((person) => [person.id, person.role]));
  const world = await createSpace({ roles }, ["grace"]);
  await world.call("chat.conversation.update", { conversation: world.space.id, settings: { joinApproval: true } }, as("ada"));

  // Lee requests to join, then Lee loses org membership before Ada approves.
  const leeReq = await world.call<{ admitted: boolean; request?: WorkspaceRequest }>("chat.join.request", { conversation: world.space.id }, as("lee"));
  assert.equal(leeReq.admitted, false);
  roles.delete("lee");
  const lostMemberErr = await refusal(world.call("workspace.request.decide", { id: leeReq.request!.id, decision: "approve" }, as("ada")));
  assert.equal(lostMemberErr.code, "precondition_failed");
  const stillWaiting1 = (await world.call<WorkspaceRequest[]>("workspace.request.list", { role: "decider", states: ["waiting"] }, as("ada"))).find((r) => r.id === leeReq.request!.id);
  assert.equal(stillWaiting1?.state, "waiting", "failed approval must leave request waiting, not committed approved");

  // Mei requests to join, then space becomes non-discoverable before Ada approves.
  const meiReq = await world.call<{ admitted: boolean; request?: WorkspaceRequest }>("chat.join.request", { conversation: world.space.id }, as("mei"));
  assert.equal(meiReq.admitted, false);
  await world.call("chat.conversation.update", { conversation: world.space.id, discoverable: false }, as("ada"));
  const notDiscoverableErr = await refusal(world.call("workspace.request.decide", { id: meiReq.request!.id, decision: "approve" }, as("ada")));
  assert.equal(notDiscoverableErr.code, "precondition_failed");
  const stillWaiting2 = (await world.call<WorkspaceRequest[]>("workspace.request.list", { role: "decider", states: ["waiting"] }, as("ada"))).find((r) => r.id === meiReq.request!.id);
  assert.equal(stillWaiting2?.state, "waiting", "non-discoverable refusal must leave request waiting");
});

test("B3: chat.join.admit is role-only and refused when space or agent preconditions are not met", async () => {
  const admitAct = SPACE_ROLE_ACTS.find((act) => act.capability === "chat.join.admit");
  assert.equal(admitAct && "only" in admitAct && admitAct.only, true, "chat.join.admit must be only: true");

  const world = await createSpace({ groups: { lee: ["grp-eng"] }, groupNames: { "grp-eng": "Engineering" } }, ["grace"]);
  await world.call("chat.conversation.update", { conversation: world.space.id, settings: { joinApproval: true } }, as("ada"));
  await world.call("chat.agent.appoint", {
    conversation: world.space.id, duties: ["housekeeping"], admitGroups: ["grp-eng"],
    actRules: [{ capability: "chat.join.admit", ruling: "free" }],
  }, as("ada"));

  // While agent is in "mentioned" mode (not managed), direct chat.join.admit under appointment is refused.
  const actingMentioned = (await world.agents!.underAppointment("acme", world.space.id, { id: "b3-1", correlationid: "b3-1" }))!;
  const errMentioned = await refusal(world.call("chat.join.admit", { conversation: world.space.id, user: "lee" }, actingMentioned.context));
  assert.equal(errMentioned.code, "forbidden");

  // Turn on managed mode, then disable joinApproval -> guard refuses chat.join.admit.
  await world.call("chat.agent.mode.set", { conversation: world.space.id, mode: "managed" }, as("ada"));
  await world.call("chat.conversation.update", { conversation: world.space.id, settings: { joinApproval: false } }, as("ada"));
  const actingNoApproval = (await world.agents!.underAppointment("acme", world.space.id, { id: "b3-2", correlationid: "b3-2" }))!;
  const errNoApproval = await refusal(world.call("chat.join.admit", { conversation: world.space.id, user: "lee" }, actingNoApproval.context));
  assert.equal(errNoApproval.code, "forbidden");
});

test("B4: welcomeDue preserves pending batch across transient errors and succeeds on retry", async () => {
  let clock = 20_000_000;
  const world = await createSpace({ now: () => clock }, ["grace"]);
  await world.deliver();
  await world.call("chat.agent.appoint", {
    conversation: world.space.id, duties: ["welcoming"],
    rules: ["Be kind."], welcome: { intro: "Hello!" },
  }, as("ada"));
  await world.call("chat.agent.mode.set", { conversation: world.space.id, mode: "managed" }, as("ada"));
  await world.call("chat.member.add", { conversation: world.space.id, people: ["bob"] }, as("ada"));
  await world.deliver();

  const pendingBefore = await world.repository.pendingWelcomes("acme", world.space.id);
  assert.equal(pendingBefore.length, 1);
  const batchId = pendingBefore[0].batchId;

  // Inject a single transient provider send failure; welcomeDue must throw and keep chat_welcome_pending intact.
  const originalSend = world.provider.send.bind(world.provider);
  let failOnce = true;
  world.provider.send = async (...args) => {
    if (failOnce) { failOnce = false; throw new WorkspaceError("unavailable", "Temporary homeserver outage"); }
    return originalSend(...args);
  };
  await assert.rejects(() => world.management!.welcomeDue("acme", { conversation: world.space.id, batchId }, { id: "try-1", correlationid: "try-1" }), /Temporary homeserver outage/);
  assert.equal((await world.repository.pendingWelcomes("acme", world.space.id, batchId)).length, 1, "pending welcomes must survive transient failure");

  // Retry succeeds, delivers the welcome once, and clears chat_welcome_pending.
  const retry = await world.management!.welcomeDue("acme", { conversation: world.space.id, batchId }, { id: "try-2", correlationid: "try-2" });
  assert.equal(retry.welcomed, true);
  assert.equal((await world.repository.pendingWelcomes("acme", world.space.id, batchId)).length, 0, "pending welcomes cleared after success");
  assert.equal((await world.messages()).filter((m) => m.sender.kind === "app" && m.text.includes("Hello!")).length, 1);
});

test("B5: a manager added without earlier history gets not_found on pre-join unpin and resolveFlag (CHAT-004)", async () => {
  const world = await createSpace({}, ["grace"]);
  await world.call("chat.agent.appoint", {
    conversation: world.space.id, duties: ["housekeeping"],
    rules: ["No vendor promotions or unsolicited sales pitches."],
  }, as("ada"));
  await world.call("chat.agent.mode.set", { conversation: world.space.id, mode: "managed" }, as("ada"));

  const prePinMsg = await world.call<ChatMessage>("chat.message.send", { conversation: world.space.id, text: "Pre-join pinned policy." }, as("ada"));
  await world.call("chat.message.pin", { conversation: world.space.id, message: prePinMsg.id }, as("ada"));
  const preFlagMsg = await world.call<ChatMessage>("chat.message.send", { conversation: world.space.id, text: "Check out our unsolicited vendor promotions!" }, as("grace"));
  await world.deliver();
  const [flag] = (await world.call<{ flags: FlagView[] }>("chat.flag.list", { conversation: world.space.id }, as("ada"))).flags;
  assert.equal(flag.message, preFlagMsg.id);

  // Add Mei with history: none, then promote Mei to manager.
  await world.call("chat.member.add", { conversation: world.space.id, people: ["mei"], history: { mode: "none" } }, as("ada"));
  await world.call("chat.member.update", { conversation: world.space.id, user: "mei", role: "manager" }, as("ada"));

  // Mei cannot unpin the pre-join pin or resolve the pre-join flag (not_found), and both remain intact for Ada.
  assert.equal((await refusal(world.call("chat.message.unpin", { conversation: world.space.id, message: prePinMsg.id }, as("mei")))).code, "not_found");
  assert.equal((await refusal(world.call("chat.flag.resolve", { conversation: world.space.id, flag: flag.id, action: "dismiss" }, as("mei")))).code, "not_found");
  assert.equal((await world.call<{ pins: PinView[] }>("chat.pin.list", { conversation: world.space.id }, as("ada"))).pins.length, 1);
  assert.equal((await world.call<{ flags: FlagView[] }>("chat.flag.list", { conversation: world.space.id }, as("ada"))).flags[0].state, "open");
});
