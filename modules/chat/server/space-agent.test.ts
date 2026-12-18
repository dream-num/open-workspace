import assert from "node:assert/strict";
import { spaceAgentId } from "@open-workspace/server-core/space-agents";
import { after, before, test } from "node:test";
import type { ChatMessage, ConversationView } from "@open-workspace/chat-contracts";
import type { AgentDelegation } from "@open-workspace/core/agent-delegation";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { SPACE_ROLE_ACTS, type SpaceAgentOffers, type SpaceAgentView } from "@open-workspace/core/space-agent";
import { withAppointment } from "@open-workspace/server-core/agent-delegations";
import type { ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import { as, chatFor, startHomeserver } from "./testing-setup.ts";

/*
 * The agent of a space through Chat's capabilities (CA1; AGH-200 to AGH-204, HAT-71 to HAT-74), against the Matrix
 * stand-in, with stand-ins for the keeper of appointments (AX1), people's agents and the module that runs them
 * (space-agent.testing.ts). The same scenarios run over HTTP and MCP on both databases in
 * apps/api/src/chat-space-agent.test.ts; what a person sees of them is in tests/chat-space-agent.spec.ts.
 */

let homeserver: Awaited<ReturnType<typeof startHomeserver>>;
before(async () => { homeserver = await startHomeserver(); });
after(async () => { await homeserver.stop(); });

const agents = { ada: { id: "agent-ada", name: "Mochi" }, grace: { id: "agent-grace", name: "Pico" }, bob: { id: "agent-bob", name: "Nori", paused: true } };
type Answer = { agent: SpaceAgentView; delegation: AgentDelegation };
type Read = { agent?: SpaceAgentView; offers?: SpaceAgentOffers };
type Page = { messages: ChatMessage[] };

const refusal = async (work: Promise<unknown>) => {
  try { await work; } catch (error) { if (error instanceof WorkspaceError) return { code: error.code, message: error.message }; throw error; }
  assert.fail("it was allowed");
};

/** A space named Sales that Ada manages, with Grace, Bob and Mei as members and Hedy as a guest. */
async function sales(options: Parameters<typeof chatFor>[2] = {}) {
  const world = chatFor(homeserver.url, {}, { agents, ...options });
  const space = await world.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Sales", people: ["grace", "bob", "mei", "hedy"], allowsGuests: true }, as("ada"));
  const notices = async (reader = "ada") => (await world.call<Page>("chat.message.list", { conversation: space.id }, as(reader))).messages.flatMap((message) => message.notice?.kind === "agent" ? [message.notice] : []);
  const view = (reader = "ada") => world.call<ConversationView>("chat.conversation.get", { conversation: space.id }, as(reader));
  const read = (reader = "ada") => world.call<Read>("chat.agent.get", { conversation: space.id }, as(reader));
  const mention = (text: string, reader: string, thread?: string) => world.call<ChatMessage>("chat.message.send", {
    conversation: space.id, text: `@Mochi ${text}`, ...(thread ? { thread } : {}),
    mentions: [{ ref: { kind: "agent", id: "agent-ada", resource: { workspace: "acme", type: "chat.conversation", id: space.id } }, start: 0, length: 6 }],
  }, as(reader));
  return { ...world, space, notices, view, read, mention };
}

/** The agent's own run, as the module that runs it makes its calls: the person with the agent named, in the run's chain. */
const runOf = (context: ExecutionContext, run: string): ExecutionContext =>
  ({ workspace: context.workspace, role: context.role, actor: context.actor, scopes: context.scopes, channel: "automation", requestId: `call-${run}`, correlationId: run });

test("a manager can customize only the dedicated assistant without changing its identity (CA12)", async () => {
  const world = await sales();
  const conversation = world.space.id;
  const agent = spaceAgentId("acme", conversation);
  const face = { shape: "cat", color: "#14b3a5", eyes: "#202124" };
  const appoint = (settings: object) => world.call<Answer>("chat.agent.appoint", { conversation, ...settings }, as("ada"));
  const update = (revision: number, settings: object, actor = "ada") =>
    world.call<Answer>("chat.agent.update", { conversation, revision, ...settings }, as(actor));
  assert.equal((await refusal(appoint({ displayName: "New name" }))).code, "invalid_input");
  const appointed = await appoint({ agent, displayName: "  Studio Guide  ", face });
  assert.deepEqual((await world.read("grace")).agent?.agent, { kind: "space", id: agent, name: "Studio Guide", face });
  assert.equal((await refusal(update(1, { displayName: "New name" }, "grace"))).code, "forbidden");
  assert.equal((await refusal(update(1, { face: { ...face, shape: "unknown" } }))).code, "invalid_input");
  assert.equal((await refusal(update(1, { displayName: "Invalid\nname" }))).code, "invalid_input");
  assert.equal((await refusal(update(1, { displayName: "x".repeat(41) }))).code, "invalid_input");
  const changed = await update(1, { tone: "Kind" });
  assert.equal(changed.delegation.id, appointed.delegation.id);
  assert.equal((await world.view("bob")).agent?.name, "Studio Guide");
  assert.equal((await refusal(update(1, { displayName: "Stale" }))).code, "conflict");
  const reset = await update(2, { displayName: "" });
  assert.deepEqual(reset.agent.agent, { kind: "space", id: agent, name: "Group Assistant", face });
});

test("a manager appoints their own agent: the space, its list and a notice show it, in the mode mentioned (HAT-71)", async () => {
  const world = await sales();
  const { space } = world;
  assert.deepEqual((await world.view()).may.appointAgent, { allowed: true });
  assert.deepEqual((await world.read()).offers, { space: { id: spaceAgentId("acme", space.id), name: "Group Assistant" }, own: { id: "agent-ada", name: "Mochi" }, organization: [] });
  assert.equal((await world.read("grace")).offers, undefined, "only a manager is told what can be appointed");

  const { agent, delegation } = await world.call<Answer>("chat.agent.appoint", { conversation: space.id, duties: ["answering", "summaries"], tone: "Brief and kind" }, as("ada"));
  assert.deepEqual([agent.agent, agent.mode, agent.duties, agent.tone, agent.appointedBy, agent.revision],
    [{ kind: "personal", id: "agent-ada", name: "Mochi", person: "ada" }, "mentioned", ["answering", "summaries"], "Brief and kind", "ada", 1]);
  // The appointment is a delegation of this one space, for 90 days, with the role's acts on the lists they start on (AGH-001, AGH-003).
  assert.deepEqual([delegation.place, delegation.role, delegation.agent.id, delegation.appointedBy, delegation.source], [{ type: "chat.conversation", id: space.id }, "spaceAgent", "agent-ada", "ada", "consent"]);
  assert.equal(delegation.expiresAt! - delegation.startsAt, 90 * 86_400_000);
  assert.deepEqual(delegation.free, SPACE_ROLE_ACTS.filter((act) => act.starts === "free").map((act) => act.capability));
  assert.deepEqual(delegation.never, SPACE_ROLE_ACTS.filter((act) => act.starts === "never").map((act) => act.capability));
  assert.equal(agent.expiresAt, delegation.expiresAt);

  // Every member is shown the agent, whose it is, its mode and that it makes summaries; a guest too (AGH-203, AGH-204, AGH-240).
  for (const reader of ["ada", "grace", "hedy"]) {
    assert.deepEqual((await world.view(reader)).agent, { kind: "personal", id: "agent-ada", name: "Mochi", of: { id: "ada", name: "Ada Lovelace" }, owner: { kind: "person", id: "ada", name: "Ada Lovelace" }, mode: "mentioned", summaries: true }, reader);
    assert.equal((await world.read(reader)).agent?.agent.name, "Mochi", reader);
  }
  const listed = (await world.call<ConversationView[]>("chat.conversation.list", {}, as("grace"))).find((entry) => entry.id === space.id);
  assert.equal(listed?.agent?.name, "Mochi");
  // One notice says who appointed whose agent, and one event says it for programs.
  assert.deepEqual(await world.notices("bob"), [{ kind: "agent", change: "appointed", by: "ada", people: ["ada"], agent: { kind: "personal", id: "agent-ada", name: "Mochi", of: "ada" } }]);
  assert.deepEqual(world.of("chat.agent.appointed").map((event) => event.data), [{ conversation: space.id, agent: "agent-ada", by: "ada", delegation: delegation.id }]);

  // Appointing again answers the appointment in force: no second notice, no second event.
  const again = await world.call<Answer>("chat.agent.appoint", { conversation: space.id }, as("ada"));
  assert.equal(again.delegation.id, delegation.id);
  assert.equal((await world.notices()).length, 1);
  assert.equal(world.of("chat.agent.appointed").length, 1);
});

test("the agent acts when a member mentions it and not otherwise; turning managed mode on or off tells the space (HAT-72)", async () => {
  const world = await sales();
  const { space } = world;
  const { delegation } = await world.call<Answer>("chat.agent.appoint", { conversation: space.id }, as("ada"));
  // The stand-in agent answers in the thread of what woke it, through the capability every agent posts with.
  world.runs.state.act = async (context, wake) => {
    await world.call("chat.message.send", { conversation: wake.space.conversation, thread: wake.thread, text: "The refund window is 30 days." }, runOf(context, world.runs.wakes.at(-1)!.run));
  };

  // A question without a mention wakes nobody and gets no reply.
  const plain = await world.call<ChatMessage>("chat.message.send", { conversation: space.id, text: "What is the refund window?" }, as("grace"));
  await world.deliver();
  assert.equal(world.runs.wakes.length, 0);
  assert.equal((await world.call<Page>("chat.message.list", { conversation: space.id, thread: plain.id }, as("grace"))).messages.length, 0);
  // Text that only looks like a mention is none (CHAT-011).
  await world.call("chat.message.send", { conversation: space.id, text: "@Mochi what is the refund window?" }, as("grace"));
  await world.deliver();
  assert.equal(world.runs.wakes.length, 0);

  // With a mention the agent is woken once, for that message, under its appointment, as the member its person is.
  const asked = await world.mention("what is the refund window?", "grace");
  assert.equal(asked.text, "@Mochi what is the refund window?");
  await world.deliver();
  assert.equal(world.runs.wakes.length, 1);
  const [{ context, wake }] = world.runs.wakes;
  assert.deepEqual([wake.reason, wake.message, wake.thread, wake.author, wake.delegation.id, wake.space.mode], ["mentioned", asked.id, asked.id, "grace", delegation.id, "mentioned"]);
  assert.deepEqual([context.actor.id, context.actor.kind, context.actor.agent?.id, context.actor.agent?.name, context.role], ["ada", "person", "agent-ada", "Mochi · Ada Lovelace's agent", "owner"]);
  // The reply is the agent's own message in the thread, labeled with whose agent it is (AGH-210, WSA-031).
  const replies = (await world.call<Page>("chat.message.list", { conversation: space.id, thread: asked.id }, as("bob"))).messages;
  assert.equal(replies.length, 1);
  assert.deepEqual([replies[0].text, replies[0].thread, replies[0].sender.kind, replies[0].sender.id, replies[0].sender.name], ["The refund window is 30 days.", asked.id, "app", "agent-ada", "Mochi"]);
  assert.deepEqual(replies[0].sender.kind === "app" && [replies[0].sender.personalAgent, replies[0].sender.of], [true, "Ada Lovelace"]);
  // The same event delivered again wakes nothing: the message was answered.
  await world.agents!.mentioned(world.of("chat.mention.created").at(-1)!);
  assert.equal(world.runs.wakes.length, 1);
  // What the agent itself posts starts nothing, whatever it names (AGH-027).
  assert.equal(world.of("chat.mention.created").length, 1);

  // Managed mode is turned on by a manager, and everyone is told once.
  const managed = await world.call<Answer>("chat.agent.mode.set", { conversation: space.id, mode: "managed" }, as("ada"));
  assert.deepEqual([managed.agent.mode, managed.agent.revision], ["managed", 2]);
  await world.call("chat.agent.mode.set", { conversation: space.id, mode: "managed" }, as("ada"));
  assert.deepEqual((await world.notices("mei")).map((notice) => notice.change), ["appointed", "managed"]);
  assert.deepEqual(world.of("chat.agent.mode.changed").map((event) => event.data), [{ conversation: space.id, agent: "agent-ada", by: "ada", mode: "managed" }]);
  assert.equal((await world.view("hedy")).agent?.mode, "managed");
  // Turned off again, what it was doing by itself is cancelled, and the space is told.
  await world.call("chat.agent.mode.set", { conversation: space.id, mode: "mentioned" }, as("ada"));
  assert.deepEqual(world.runs.cancelled, [{ workspace: "acme", delegation: delegation.id, only: "managed" }]);
  assert.deepEqual((await world.notices()).map((notice) => notice.change), ["appointed", "managed", "mentioned"]);
  // An organization may forbid managed mode; the refusal names the rule.
  world.settingsValues["chat.agents.managedMode"] = false;
  assert.deepEqual((await refusal(world.call("chat.agent.mode.set", { conversation: space.id, mode: "managed" }, as("ada")))).code, "forbidden");
});

test("only a manager appoints or changes the mode; an encrypted space is refused with the reason and a group has no agent (HAT-73)", async () => {
  const world = await sales();
  const { space } = world;
  // A member, then a guest: each is told why.
  for (const [who, why, said] of [["grace", "managers", /Only the space's managers/], ["hedy", "guest", /Guests can't appoint/]] as const) {
    const may = (await world.view(who)).may.appointAgent;
    assert.deepEqual([may.allowed, !may.allowed && may.why], [false, why]);
    const refused = await refusal(world.call("chat.agent.appoint", { conversation: space.id }, as(who)));
    assert.equal(refused.code, "forbidden");
    assert.match(refused.message, said);
  }
  await world.call("chat.agent.appoint", { conversation: space.id }, as("ada"));
  for (const who of ["grace", "hedy"]) {
    for (const [id, input] of [["chat.agent.mode.set", { mode: "managed" }], ["chat.agent.update", { revision: 1, duties: ["answering"] }], ["chat.agent.stop", {}]] as const) {
      assert.equal((await refusal(world.call(id, { conversation: space.id, ...input }, as(who)))).code, "forbidden", `${who} ${id}`);
    }
  }
  assert.equal((await world.read()).agent?.mode, "mentioned");
  // Someone who is not in the space learns nothing of it.
  assert.equal((await refusal(world.call("chat.agent.get", { conversation: space.id }, as("lee")))).code, "not_found");
  assert.equal((await refusal(world.call("chat.agent.appoint", { conversation: space.id }, as("lee")))).code, "not_found");
  // No agent appoints itself, changes its duties or turns managed mode on, whoever its person is (AGH-013).
  const asAgent: ExecutionContext = { ...as("ada"), actor: { ...as("ada").actor, agent: { id: "agent-ada", name: "Mochi" } } };
  // Nor does an app acting for a manager, by whatever grant she gave it: these are her own acts, in person. Asked of
  // Chat's capabilities themselves, past the pipeline's check of the app's grant, which the API test passes with one.
  const asApp = { ...as("ada"), delegation: { client: "app-helper", name: "Helper", grant: "g-helper" } } as ExecutionContext;
  const run = (id: string, input: object, context: ExecutionContext) => world.agents!.capabilities.find((entry) => entry.definition.id === id)!.run(input as never, context);
  for (const [id, input] of [["chat.agent.appoint", {}], ["chat.agent.mode.set", { mode: "managed" }], ["chat.agent.update", { revision: 1, duties: [] }], ["chat.agent.stop", {}]] as const) {
    assert.equal((await refusal(world.call(id, { conversation: space.id, ...input }, asAgent))).code, "forbidden", id);
    const app = await refusal(Promise.resolve(run(id, { conversation: space.id, ...input }, asApp)));
    assert.deepEqual([app.code, /An app acting for a person/.test(app.message)], ["forbidden", true], `${id}: ${app.message}`);
  }
  assert.equal((await run("chat.agent.get", { conversation: space.id }, asApp) as Read).offers, undefined, "an app is offered nothing to appoint");
  assert.ok((await world.read()).agent, "the app stopped nothing");

  // An encrypted space: disabled with the reason, for its manager too.
  const secret = await world.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Secret", people: ["grace"] }, as("ada"));
  await world.repository.putConversation({ ...(await world.repository.conversation("acme", secret.id))!, encrypted: true });
  const may = (await world.call<ConversationView>("chat.conversation.get", { conversation: secret.id }, as("ada"))).may.appointAgent;
  assert.deepEqual([may.allowed, !may.allowed && may.why], [false, "agentEncrypted"]);
  const encrypted = await refusal(world.call("chat.agent.appoint", { conversation: secret.id }, as("ada")));
  assert.equal(encrypted.code, "precondition_failed");
  assert.match(encrypted.message, /encrypted space has no agent/);
  // A group conversation and a direct message have none, and offer none.
  for (const input of [{ kind: "group", people: ["grace", "bob"] }, { kind: "direct", people: ["grace"] }]) {
    const other = await world.call<ConversationView>("chat.conversation.create", input, as("ada"));
    assert.deepEqual([other.may.appointAgent.allowed, !other.may.appointAgent.allowed && other.may.appointAgent.why], [false, "notSpace"]);
    assert.equal((await refusal(world.call("chat.agent.appoint", { conversation: other.id }, as("ada")))).code, "precondition_failed");
    assert.deepEqual(await world.call("chat.agent.get", { conversation: other.id }, as("ada")), {});
  }
  // A manager without an agent, or whose agent is paused, has none to appoint.
  await world.call("chat.member.update", { conversation: space.id, user: "bob", role: "manager" }, as("ada"));
  await world.call("chat.agent.stop", { conversation: space.id }, as("ada"));
  assert.equal((await refusal(world.call("chat.agent.appoint", { conversation: space.id }, as("bob")))).code, "precondition_failed");
});

test("the organization turns agents for spaces off, or no agent can run: appointing says why (AGH-034)", async () => {
  const world = await sales();
  world.runs.state.available.personal = { state: "not_enabled", reason: "The AI feature for space agents is turned off. An administrator turns it on in Admin › Apps › AI models." };
  world.runs.state.available.organization = { state: "not_enabled", reason: "off" };
  assert.equal((await world.view()).may.appointAgent.allowed, true);
  world.runs.state.available.space = { state: "not_enabled", reason: "off" };
  const may = (await world.view()).may.appointAgent;
  assert.deepEqual([may.allowed, !may.allowed && may.why, !may.allowed && may.reason], [false, "agentsOff", "The AI feature for space agents is turned off. An administrator turns it on in Admin › Apps › AI models."]);
  assert.equal((await refusal(world.call("chat.agent.appoint", { conversation: world.space.id }, as("ada")))).code, "not_enabled");
  world.runs.state.available.personal = { state: "ready" };
  world.settingsValues["chat.agents.allowed"] = false;
  assert.match((await refusal(world.call("chat.agent.appoint", { conversation: world.space.id }, as("ada")))).message, /turned agents for spaces off/);
  assert.equal(world.delegations.all().length, 0);
});

test("when its appointer leaves, the agent stops and the managers are told; the next manager's agent has the space's settings and none of the first's (HAT-74)", async () => {
  const world = await sales();
  const { space } = world;
  world.drive.add("f-policy", "ada", "Refund policy", ["grace", "bob", "mei", "hedy"]);
  const { delegation } = await world.call<Answer>("chat.agent.appoint", { conversation: space.id, duties: ["answering"], sources: [{ type: "drive.file", id: "f-policy" }], tone: "Plain" }, as("ada"));
  await world.call("chat.agent.mode.set", { conversation: space.id, mode: "managed" }, as("ada"));
  await world.call("chat.member.update", { conversation: space.id, user: "grace", role: "manager" }, as("ada"));
  // A second manager cannot appoint while the first's agent holds the space (AGH-025, HAT-15).
  assert.equal((await refusal(world.call("chat.agent.appoint", { conversation: space.id }, as("grace")))).code, "conflict");
  // A run of the agent is under way when Ada leaves the organization.
  await world.mention("where is the policy?", "bob");
  await world.deliver();
  const [{ context, run }] = world.runs.wakes;

  world.roles.delete("ada");
  await world.chat.forget("acme", "ada", "membership");
  await world.deliver();
  // The appointment ended by itself, with why; what ran is cancelled and nothing more is posted under it.
  const ended = world.delegations.get(delegation.id)!;
  assert.deepEqual([ended.ended, ended.endedAt !== undefined], ["appointer_left", true]);
  assert.deepEqual(world.runs.cancelled.at(-1), { workspace: "acme", delegation: delegation.id });
  assert.notEqual((await refusal(world.call("chat.message.send", { conversation: space.id, text: "A late answer" }, runOf(context, run)))).code, undefined);
  assert.equal((await world.call<Page>("chat.message.list", { conversation: space.id }, as("grace"))).messages.some((message) => message.text === "A late answer"), false);
  // The space is told, its remaining managers are notified, and programs hear of it.
  assert.equal((await world.view("grace")).agent, undefined);
  assert.deepEqual(await world.read("grace"), { offers: { space: { id: spaceAgentId("acme", space.id), name: "Group Assistant" }, own: { id: "agent-grace", name: "Pico" }, organization: [] } });
  assert.deepEqual((await world.notices("grace")).at(-1), { kind: "agent", change: "stopped", people: ["ada"], agent: { kind: "personal", id: "agent-ada", name: "Mochi", of: "ada" }, reason: "appointer_left" });
  assert.deepEqual(world.of("chat.agent.stopped").map((event) => event.data), [{ conversation: space.id, agent: "agent-ada", reason: "appointer_left" }]);
  assert.deepEqual(world.agentNotices.map((notice) => [notice.recipients, notice.title.id, notice.body?.id, notice.body?.params, notice.key]),
    [[["grace"], "chat.agentStopped.title", "chat.agentStopped.appointerLeft", { agent: "Mochi" }, `chat-agent-stopped:${delegation.id}`]]);

  // Grace appoints: her own agent, with what the space kept, acting only when mentioned until she says otherwise.
  const next = await world.call<Answer>("chat.agent.appoint", { conversation: space.id }, as("grace"));
  assert.deepEqual(next.agent.agent, { kind: "personal", id: "agent-grace", name: "Pico", person: "grace" });
  assert.deepEqual([next.agent.mode, next.agent.duties, next.agent.tone, next.agent.sources.map((source) => source.id), next.agent.appointedBy], ["mentioned", ["answering"], "Plain", ["f-policy"], "grace"]);
  assert.notEqual(next.delegation.id, delegation.id);
  assert.deepEqual((await world.view("bob")).agent?.of, { id: "grace", name: "Grace Hopper" });
  // The old run is another agent's now: it still posts nothing as the space's agent.
  assert.notEqual((await refusal(world.call("chat.message.send", { conversation: space.id, text: "Still here" }, runOf(context, run)))).code, undefined);
});

test("an appointer who is no longer a manager, a deleted space and the keeper's own end each stop the agent once (AGH-004)", async () => {
  const world = await sales();
  const { space } = world;
  await world.call("chat.member.update", { conversation: space.id, user: "grace", role: "manager" }, as("ada"));
  const first = await world.call<Answer>("chat.agent.appoint", { conversation: space.id }, as("ada"));
  // The new owner revokes the original manager assignment.
  await world.call("chat.member.update", { conversation: space.id, user: "grace", role: "owner" }, as("ada"));
  await world.call("chat.member.update", { conversation: space.id, user: "ada", role: "member" }, as("grace"));
  await world.deliver();
  assert.equal(world.delegations.get(first.delegation.id)?.ended, "appointer_left");
  assert.equal((await world.view("grace")).agent, undefined);
  assert.equal((await refusal(world.call("chat.agent.appoint", { conversation: space.id }, as("ada")))).code, "forbidden");

  // The keeper ends an appointment by its own events, as when its person pauses the agent: Chat follows.
  const second = await world.call<Answer>("chat.agent.appoint", { conversation: space.id }, as("grace"));
  world.delegations.finish(second.delegation.id, "agent_paused");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await world.view("grace")).agent, undefined);
  assert.deepEqual(world.of("chat.agent.stopped").map((event) => (event.data as { reason: string }).reason), ["appointer_left", "agent_paused"]);
  assert.deepEqual((await world.notices("bob")).map((notice) => [notice.change, notice.reason]), [["appointed", undefined], ["stopped", "appointer_left"], ["appointed", undefined], ["stopped", "agent_paused"]]);

  // The sweep's net: an appointer who lost the organization without Chat hearing of it is found by asking the place.
  const third = await world.call<Answer>("chat.agent.appoint", { conversation: space.id }, as("grace"));
  world.roles.delete("grace");
  await world.delegations.sweep();
  assert.equal(world.delegations.get(third.delegation.id)?.ended, "appointer_left");
  world.roles.set("grace", "member");

  // A deleted space takes its agent with it.
  const fourth = await world.call<Answer>("chat.agent.appoint", { conversation: space.id }, as("grace"));
  await world.call("chat.conversation.delete", { conversation: space.id }, as("grace"));
  await world.deliver();
  assert.equal(world.delegations.get(fourth.delegation.id)?.ended, "place_ended");
  assert.equal(world.of("chat.agent.stopped").length, 4);
});

test("its appointer, any manager and an administrator stop the agent; a member does not (AGH-004, AGH-204)", async () => {
  const world = await sales({ roles: new Map([["ada", "member"], ["grace", "member"], ["bob", "member"], ["mei", "member"], ["hedy", "guest"], ["lee", "admin"]]) });
  const { space } = world;
  await world.call("chat.member.update", { conversation: space.id, user: "grace", role: "manager" }, as("ada"));
  const first = await world.call<Answer>("chat.agent.appoint", { conversation: space.id }, { ...as("ada"), role: "member" });
  assert.equal((await refusal(world.call("chat.agent.stop", { conversation: space.id }, { ...as("bob"), role: "member" }))).code, "forbidden");
  // Another manager stops it: the appointer is told, since she did not do it herself.
  const stopped = await world.call<{ delegation: AgentDelegation }>("chat.agent.stop", { conversation: space.id }, { ...as("grace"), role: "member" });
  assert.deepEqual([stopped.delegation.id, stopped.delegation.ended, stopped.delegation.endedBy], [first.delegation.id, "stopped", "grace"]);
  assert.deepEqual((await world.notices()).at(-1), { kind: "agent", change: "stopped", by: "grace", people: ["grace", "ada"], agent: { kind: "personal", id: "agent-ada", name: "Mochi", of: "ada" }, reason: "stopped" });
  assert.deepEqual(world.agentNotices.map((notice) => [notice.recipients.sort(), notice.body?.id, notice.actor]), [[["ada", "grace"], "chat.agentStopped.stopped", "grace"]]);
  assert.equal((await refusal(world.call("chat.agent.stop", { conversation: space.id }, { ...as("grace"), role: "member" }))).code, "not_found");
  // An administrator who is not in the space stops an agent there.
  await world.call("chat.agent.appoint", { conversation: space.id }, { ...as("ada"), role: "member" });
  const byAdministrator = await world.call<{ delegation: AgentDelegation }>("chat.agent.stop", { conversation: space.id }, { ...as("lee"), role: "admin" });
  assert.equal(byAdministrator.delegation.endedBy, "lee");
  assert.equal((await world.view()).agent, undefined);
});

test("a source's name is given only to a reader who may open it, and how many cannot only to managers (AGH-201)", async () => {
  const world = await sales();
  const { space } = world;
  world.drive.add("f-open", "ada", "Price list", ["grace", "bob", "mei", "hedy"]);
  world.drive.add("f-some", "ada", "Board minutes", ["grace"]);
  world.drive.add("f-graces", "grace", "Grace's notes");
  const sources = [{ type: "drive.file", id: "f-open" }, { type: "drive.folder", id: "f-some" }];
  const { agent } = await world.call<Answer>("chat.agent.appoint", { conversation: space.id, sources }, as("ada"));
  // The manager: both names, and how many of the five members cannot open each.
  assert.deepEqual(agent.sources, [{ type: "drive.file", id: "f-open", name: "Price list", unreadableBy: 0 }, { type: "drive.folder", id: "f-some", name: "Board minutes", unreadableBy: 3 }]);
  // A member who may open both reads both names, and no count.
  assert.deepEqual((await world.read("grace")).agent?.sources, [{ type: "drive.file", id: "f-open", name: "Price list" }, { type: "drive.folder", id: "f-some", name: "Board minutes" }]);
  // A member and a guest who may not open one see a restricted entry: no name, no count.
  for (const reader of ["bob", "hedy"]) {
    assert.deepEqual((await world.read(reader)).agent?.sources, [{ type: "drive.file", id: "f-open", name: "Price list" }, { type: "drive.folder", id: "f-some", restricted: true }], reader);
  }
  // A manager names only what they can open, of a kind that can be checked for the members.
  assert.equal((await refusal(world.call("chat.agent.update", { conversation: space.id, revision: 1, sources: [...sources, { type: "drive.file", id: "f-graces" }] }, as("ada")))).code, "forbidden");
  assert.equal((await refusal(world.call("chat.agent.update", { conversation: space.id, revision: 1, sources: [{ type: "drive.file", id: "f-nowhere" }] }, as("ada")))).code, "forbidden");
  assert.equal((await refusal(world.call("chat.agent.update", { conversation: space.id, revision: 1, sources: [{ type: "knowledge.source", id: "k1" }] }, as("ada")))).code, "unsupported");
  // Another manager adds a source of her own; the first manager then sees it restricted, with its count, and may keep or drop it.
  await world.call("chat.member.update", { conversation: space.id, user: "grace", role: "manager" }, as("ada"));
  const changed = await world.call<Answer>("chat.agent.update", { conversation: space.id, revision: 1, sources: [...sources, { type: "drive.file", id: "f-graces" }], duties: ["welcoming"] }, as("grace"));
  assert.deepEqual([changed.agent.revision, changed.agent.duties, changed.agent.sources.at(-1)], [2, ["welcoming"], { type: "drive.file", id: "f-graces", name: "Grace's notes", unreadableBy: 4 }]);
  assert.deepEqual((await world.read("ada")).agent?.sources.at(-1), { type: "drive.file", id: "f-graces", restricted: true, unreadableBy: 4 });
  const kept = await world.call<Answer>("chat.agent.update", { conversation: space.id, revision: 2, sources: [{ type: "drive.file", id: "f-graces" }], tone: "  " }, as("ada"));
  assert.deepEqual([kept.agent.sources.length, kept.agent.tone, kept.agent.revision], [1, undefined, 3]);
  assert.deepEqual(world.of("chat.agent.updated").map((event) => (event.data as { revision: number; by: string }).revision), [2, 3]);
  // A change made from an older reading is a conflict.
  assert.equal((await refusal(world.call("chat.agent.update", { conversation: space.id, revision: 2, duties: [] }, as("grace")))).code, "conflict");
});

test("an appointment lasts 90 days unless its appointer renews it, within the organization's rule for grants (AGH-003, AGP-032)", async () => {
  let clock = 1_000_000;
  const world = await sales({ now: () => clock });
  const { space } = world;
  assert.equal((await refusal(world.call("chat.agent.appoint", { conversation: space.id, duration: "until_revoked" }, as("ada")))).code, "forbidden");
  const { delegation } = await world.call<Answer>("chat.agent.appoint", { conversation: space.id, duration: "P7D" }, as("ada"));
  assert.equal(delegation.expiresAt, clock + 7 * 86_400_000);
  await world.call("chat.member.update", { conversation: space.id, user: "grace", role: "manager" }, as("ada"));
  // Another manager changes what the agent does and does not renew what she did not appoint.
  assert.equal((await refusal(world.call("chat.agent.update", { conversation: space.id, revision: 1, duration: "P30D" }, as("grace")))).code, "forbidden");
  clock += 86_400_000;
  // A renewal counts from the day it is made, as Identity's keeper counts it.
  const renewed = await world.call<Answer>("chat.agent.update", { conversation: space.id, revision: 1, duration: "P30D" }, as("ada"));
  assert.deepEqual([renewed.delegation.expiresAt, renewed.agent.expiresAt], [clock + 30 * 86_400_000, clock + 30 * 86_400_000]);
  // It lasts at most the organization's longest grant, counted from the renewal too.
  world.settingsValues["identity.grantMaximum"] = "P30D";
  clock += 10 * 86_400_000;
  const capped = await world.call<Answer>("chat.agent.update", { conversation: space.id, revision: 2, duration: "P90D" }, as("ada"));
  assert.deepEqual([capped.delegation.expiresAt, capped.agent.expiresAt], [clock + 30 * 86_400_000, clock + 30 * 86_400_000]);
  // Until revoked is Identity's to allow: Chat keeps no rule of its own.
  assert.equal((await refusal(world.call("chat.agent.update", { conversation: space.id, revision: 3, duration: "until_revoked" }, as("ada")))).code, "forbidden");
  world.settingsValues["identity.grantUntilRevoked"] = true;
  const open = await world.call<Answer>("chat.agent.update", { conversation: space.id, revision: 3, duration: "until_revoked" }, as("ada"));
  assert.deepEqual([open.delegation.expiresAt, open.agent.expiresAt], [undefined, undefined]);
  // Appointed until revoked, the keeper is asked for no end, not left to its default.
  const asked: unknown[] = [];
  const appointKeeper = world.delegations.port.appoint;
  world.delegations.port.appoint = (context, given) => { asked.push(given.expiresAt); return appointKeeper(context, given); };
  await world.call("chat.agent.stop", { conversation: space.id }, as("ada"));
  const lasting = await world.call<Answer>("chat.agent.appoint", { conversation: space.id, duration: "until_revoked" }, as("ada"));
  assert.deepEqual([asked, lasting.delegation.expiresAt, lasting.agent.expiresAt], [[null], undefined, undefined]);
});

test("a manager who replaces their agent with another is answered, however late the keeper tells of the end, and nothing is left unrecorded (AGH-025)", async () => {
  const given = new Set<string>();
  const serviceAccounts = { async of(id: string) { return id === "svc-helper" ? { id, workspace: "acme", name: "Helper", active: true } : undefined; }, people: async () => [] } as ServiceAccounts;
  // The memory store's transactions take turns, but an end the keeper tells at once settles before the caller's own
  // transaction begins: told later, as another machine hears of it, the caller's transaction finds the old record.
  const world = await sales({ serviceAccounts, given: async (_workspace, conversation, account) => given.has(`${conversation}/${account}`), endsLater: true });
  const { space } = world;
  const first = await world.call<Answer>("chat.agent.appoint", { conversation: space.id }, as("ada"));
  given.add(`${space.id}/svc-helper`);
  const second = await world.call<Answer>("chat.agent.appoint", { conversation: space.id, agent: "svc-helper" }, as("ada"));
  assert.deepEqual([second.agent.agent.id, world.delegations.get(first.delegation.id)?.ended], ["svc-helper", "replaced"]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  // Told once, whether Chat or the keeper's late end settled it.
  assert.deepEqual((await world.notices()).map((notice) => [notice.change, notice.agent.id, notice.reason]),
    [["appointed", "agent-ada", undefined], ["stopped", "agent-ada", "replaced"], ["appointed", "svc-helper", undefined]]);
  assert.deepEqual(world.of("chat.agent.stopped").map((event) => (event.data as { reason: string }).reason), ["replaced"]);
  assert.equal((await world.call<Answer>("chat.agent.mode.set", { conversation: space.id, mode: "managed" }, as("ada"))).agent.mode, "managed");
  assert.deepEqual(world.runs.cancelled.map((entry) => entry.delegation), [first.delegation.id]);

  // Where the space cannot record the new appointment, the keeper does not keep it either.
  const atomically = world.repository.atomically.bind(world.repository);
  world.repository.atomically = (() => Promise.reject(new Error("The store is gone."))) as typeof atomically;
  await assert.rejects(world.call("chat.agent.appoint", { conversation: space.id }, as("ada")), /The store is gone/);
  world.repository.atomically = atomically;
  const standing = world.delegations.all().filter((delegation) => delegation.place.id === space.id && delegation.endedAt === undefined);
  assert.deepEqual(standing.map((delegation) => delegation.agent.id), [], "the helper's was replaced by the keeper, and the one Chat could not record was ended");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await world.read()).agent, undefined, "the helper's end, told late, brings the space in line");
});

test("a failed appointment ends only the delegation it made, never one in force before it (AGH-004)", async () => {
  const world = await sales();
  const { space } = world;
  const first = await world.call<Answer>("chat.agent.appoint", { conversation: space.id }, as("ada"));
  // The space loses its record while the keeper still holds the appointment: appointing again is answered with it.
  await world.repository.atomically("acme", async (store) => {
    const { delegation: _delegation, agent: _agent, appointedBy: _by, appointedAt: _at, expiresAt: _end, ...rest } = (await store.spaceAgent("acme", space.id))!;
    await store.putSpaceAgent({ ...rest, revision: rest.revision + 1, changedAt: 1 });
  });
  const atomically = world.repository.atomically.bind(world.repository);
  world.repository.atomically = (() => Promise.reject(new Error("The store is gone."))) as typeof atomically;
  await assert.rejects(world.call("chat.agent.appoint", { conversation: space.id }, as("ada")), /The store is gone/);
  world.repository.atomically = atomically;
  assert.equal(world.delegations.get(first.delegation.id)?.endedAt, undefined, "the appointment in force before the call stands");
  // Recorded again, it is the space's agent once more.
  assert.equal((await world.call<Answer>("chat.agent.appoint", { conversation: space.id }, as("ada"))).delegation.id, first.delegation.id);
});

test("an end Chat failed to record is tried again, and one it never recorded is recorded at the agent's next use (AGH-004)", async () => {
  const world = await sales();
  const { space } = world;
  const atomically = world.repository.atomically.bind(world.repository);
  const failing = (times: number) => {
    let left = times;
    world.repository.atomically = ((organization, change) => left-- > 0 ? Promise.reject(new Error("The store is busy.")) : atomically(organization, change)) as typeof atomically;
  };
  // Told of an end while the store fails once, Chat records it at its next try.
  const first = await world.call<Answer>("chat.agent.appoint", { conversation: space.id }, as("ada"));
  failing(1);
  world.delegations.finish(first.delegation.id, "expired");
  await new Promise((resolve) => setTimeout(resolve, 60));
  world.repository.atomically = atomically;
  assert.equal((await world.read()).agent, undefined);
  assert.deepEqual((await world.notices()).map((notice) => [notice.change, notice.reason]), [["appointed", undefined], ["stopped", "expired"]]);

  // Every try failing, the space still names the agent; the next act on it records the end the keeper keeps, once.
  const second = await world.call<Answer>("chat.agent.appoint", { conversation: space.id }, as("ada"));
  failing(10);
  world.delegations.finish(second.delegation.id, "agent_paused");
  await new Promise((resolve) => setTimeout(resolve, 60));
  world.repository.atomically = atomically;
  assert.equal((await world.repository.spaceAgent("acme", space.id))?.delegation, second.delegation.id, "every try failed: the record still names it");
  // The space's header reads it and records the end: no agent is shown whose appointment ended.
  assert.equal((await world.view("grace")).agent, undefined);
  assert.equal((await world.read()).agent, undefined);
  assert.equal((await refusal(world.call("chat.agent.mode.set", { conversation: space.id, mode: "managed" }, as("ada")))).code, "not_found");
  assert.deepEqual(world.of("chat.agent.stopped").map((event) => (event.data as { reason: string }).reason), ["expired", "agent_paused"]);
  // With the space in line, its manager appoints anew.
  const third = await world.call<Answer>("chat.agent.appoint", { conversation: space.id }, as("ada"));
  assert.equal(third.agent.agent.id, "agent-ada");
  // An appointment merely not in force yet is no end: nothing is settled, and the space keeps it.
  const kept = world.delegations.get(third.delegation.id)!;
  const startsAt = kept.startsAt;
  kept.startsAt = Date.now() + 3_600_000;
  assert.equal((await refusal(world.call("chat.agent.mode.set", { conversation: space.id, mode: "managed" }, as("ada")))).code, "not_found");
  assert.equal((await world.read()).agent?.agent.id, "agent-ada");
  assert.equal((await world.view("grace")).agent?.id, "agent-ada");
  assert.equal(world.of("chat.agent.stopped").length, 2);
  kept.startsAt = startsAt;
  assert.equal((await world.call<Answer>("chat.agent.mode.set", { conversation: space.id, mode: "managed" }, as("ada"))).agent.mode, "managed");
});

test("a manager who is suspended or leaves the organization stops the agents they appointed in every space (AGH-004)", async () => {
  const world = await sales();
  const { space } = world;
  const other = await world.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Support", people: ["grace"] }, as("ada"));
  const appointed = await Promise.all([space.id, other.id].map((conversation) => world.call<Answer>("chat.agent.appoint", { conversation }, as("ada"))));
  await world.agents!.appointerLeft("acme", "ada", "event-suspended");
  assert.deepEqual(appointed.map(({ delegation }) => world.delegations.get(delegation.id)?.ended), ["appointer_left", "appointer_left"]);
  assert.deepEqual(world.of("chat.agent.stopped").map((event) => (event.data as { conversation: string; reason: string }).reason), ["appointer_left", "appointer_left"]);
  assert.equal((await world.read("grace")).agent, undefined);
  // Asking again ends nothing twice.
  await world.agents!.appointerLeft("acme", "ada");
  assert.equal(world.of("chat.agent.stopped").length, 2);
});

test("a post is the agent's only in the run of its appointment; anything else is not woken or not covered (AGH-001, AGH-013, AGH-027)", async () => {
  const world = await sales();
  const { space } = world;
  const { delegation } = await world.call<Answer>("chat.agent.appoint", { conversation: space.id }, as("ada"));
  const other = await world.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Other", people: ["grace"] }, as("ada"));
  const agentOf = (person: string, id: string, name: string): ExecutionContext => ({ ...as(person), actor: { ...as(person).actor, agent: { id, name } }, channel: "automation" });
  const posted = async (conversation = space.id) => (await world.call<Page>("chat.message.list", { conversation }, as("grace"))).messages.filter((message) => !message.notice).map((message) => [message.sender.kind, message.sender.id, message.text]);

  // Another run of the same agent, for its person in private, has neither mark nor binding: it posts as its person's rules say, never as the space's agent.
  await world.call("chat.message.send", { conversation: space.id, text: "From a mail run" }, agentOf("ada", "agent-ada", "Mochi"));
  assert.deepEqual(await posted(), [["person", "ada", "From a mail run"]]);
  // In an appointment's run, a post no appointment covers is refused, never posted as someone else's:
  // another person's agent under a mark it was never given, a context that names the space's agent for another person, and another space.
  for (const [conversation, context] of [[space.id, agentOf("grace", "agent-grace", "Pico")], [space.id, agentOf("grace", "agent-ada", "Mochi")], [other.id, agentOf("ada", "agent-ada", "Mochi")]] as const) {
    assert.equal((await refusal(world.call("chat.message.send", { conversation, text: "Not covered" }, withAppointment(context, delegation)))).code, "forbidden");
  }
  assert.deepEqual(await posted(), [["person", "ada", "From a mail run"]]);
  assert.deepEqual(await posted(other.id), []);
  // In its own run it is the agent's, and it mentions people only: never everyone, never an app.
  const own = await world.call<ChatMessage>("chat.message.send", { conversation: space.id, text: "Here I am @Bob Kahn", everyone: true,
    mentions: [{ ref: { kind: "person", id: "bob", resource: { workspace: "acme", type: "chat.conversation", id: space.id } }, start: 10, length: 9 }] }, withAppointment(agentOf("ada", "agent-ada", "Mochi"), delegation));
  assert.deepEqual([own.sender.kind, own.sender.id, own.everyone, own.mentions.map((mention) => mention.ref.id)], ["app", "agent-ada", false, ["bob"]]);
  // A stop that lands while the agent's message is on its way posts nothing.
  await world.call("chat.agent.stop", { conversation: space.id }, as("ada"));
  const late = await refusal(world.call("chat.message.send", { conversation: space.id, text: "After the stop" }, withAppointment(agentOf("ada", "agent-ada", "Mochi"), delegation)));
  assert.equal(late.code, "forbidden");
  assert.equal((await posted()).some(([, , text]) => text === "After the stop"), false);

  // What wakes it: only a member's own picked mention of this space's agent, in this space.
  const again = await world.call<Answer>("chat.agent.appoint", { conversation: space.id }, as("ada"));
  const resource = { workspace: "acme", type: "chat.conversation", id: space.id };
  const event = (data: object) => ({ id: "e-forged", type: "chat.mention.created", workspace: "acme", data, subject: space.id, correlationid: "c1" }) as never;
  const message = await world.call<ChatMessage>("chat.message.send", { conversation: space.id, text: "No mention here" }, as("grace"));
  const mention = { kind: "agent", id: "agent-ada", resource, anchor: { kind: "message", id: message.id } };
  // By an agent, an app or the workspace; for a message someone else wrote; for another agent; in a space with no agent.
  for (const data of [
    { mention, author: { kind: "agent", id: "grace" }, readable: false }, { mention, author: { kind: "service", id: "grace" }, readable: false },
    { mention, author: { kind: "person", id: "bob" }, readable: false }, { mention: { ...mention, id: "agent-grace" }, author: { kind: "person", id: "grace" }, readable: false },
    { mention: { ...mention, kind: "person" }, author: { kind: "person", id: "grace" }, readable: false },
    { mention: { ...mention, resource: { ...resource, id: other.id } }, author: { kind: "person", id: "grace" }, readable: false },
    { mention: { ...mention, anchor: { kind: "message", id: "no-such-message" } }, author: { kind: "person", id: "grace" }, readable: false },
  ]) await world.agents!.mentioned(event(data));
  assert.equal(world.runs.wakes.length, 0);
  // Someone who left the space before the event was handed on wakes nothing.
  await world.call("chat.member.remove", { conversation: space.id, user: "grace" }, as("ada"));
  await world.agents!.mentioned(event({ mention, author: { kind: "person", id: "grace" }, readable: false }));
  assert.equal(world.runs.wakes.length, 0);
  assert.equal(world.delegations.get(again.delegation.id)?.endedAt, undefined);
});

test("the organization's agent is appointed only in a space its administrators gave it, and stops when they take the space back (HAT-74)", async () => {
  const given = new Set<string>();
  const serviceAccounts = {
    async of(id: string) { return id === "svc-helper" ? { id, workspace: "acme", name: "Helper", active: true } : id === "svc-off" ? { id, workspace: "acme", name: "Off", active: false } : id === "svc-else" ? { id, workspace: "elsewhere", name: "Else", active: true } : undefined; },
    people: async () => [],
  } as ServiceAccounts;
  const world = await sales({ serviceAccounts, given: async (_workspace, conversation, account) => given.has(`${conversation}/${account}`) });
  const { space } = world;
  // Not given the space, a disabled account, another organization's, and an id that is nobody's: all the same refusal.
  for (const agent of ["svc-helper", "svc-off", "svc-else", "svc-nobody", "agent-grace"]) {
    assert.equal((await refusal(world.call("chat.agent.appoint", { conversation: space.id, agent }, as("ada")))).code, "not_found", agent);
  }
  for (const account of ["svc-helper", "svc-off", "svc-else"]) given.add(`${space.id}/${account}`);
  for (const agent of ["svc-off", "svc-else"]) assert.equal((await refusal(world.call("chat.agent.appoint", { conversation: space.id, agent }, as("ada")))).code, "not_found", agent);
  const { agent, delegation } = await world.call<Answer>("chat.agent.appoint", { conversation: space.id, agent: "svc-helper" }, as("ada"));
  assert.deepEqual([agent.agent, delegation.agent], [{ kind: "organization", id: "svc-helper", name: "Helper" }, { kind: "organization", id: "svc-helper", name: "Helper" }]);
  assert.deepEqual((await world.view("bob")).agent, { kind: "organization", id: "svc-helper", name: "Helper", owner: { kind: "organization" }, mode: "mentioned" });
  // The same manager appoints their own agent instead: the first appointment is replaced, and nobody is notified of that.
  const own = await world.call<Answer>("chat.agent.appoint", { conversation: space.id }, as("ada"));
  assert.equal(world.delegations.get(delegation.id)?.ended, "replaced");
  assert.equal(own.agent.agent.id, "agent-ada");
  assert.equal(world.agentNotices.length, 0);
  // Appointed again, the organization's agent stops when its administrators take the space back.
  const back = await world.call<Answer>("chat.agent.appoint", { conversation: space.id, agent: "svc-helper" }, as("ada"));
  const asked = await world.call<ChatMessage>("chat.message.send", { conversation: space.id, text: "@Helper what changed?",
    mentions: [{ ref: { kind: "agent", id: "svc-helper", resource: { workspace: "acme", type: "chat.conversation", id: space.id } }, start: 0, length: 7 }] }, as("grace"));
  await world.agents!.appointerLeft("acme", "ada");
  assert.equal(world.delegations.get(back.delegation.id)?.ended, undefined);
  assert.equal(await world.agents!.currentReader("acme", space.id, back.delegation.id), true);
  given.delete(`${space.id}/svc-helper`);
  assert.equal(await world.agents!.currentReader("acme", space.id, back.delegation.id), false);
  await world.agents!.withdrawn("acme", space.id, "svc-helper");
  assert.equal(world.delegations.get(back.delegation.id)?.ended, "removed");
  assert.equal((await world.view()).agent, undefined);
  // A mention written while it was the space's agent keeps its name, though the directory does not hold the organization's agent.
  const kept = (await world.call<Page>("chat.message.list", { conversation: space.id }, as("bob"))).messages.find((message) => message.id === asked.id);
  assert.equal(kept?.text, "@Helper what changed?");
});
