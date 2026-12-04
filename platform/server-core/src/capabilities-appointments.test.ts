import assert from "node:assert/strict";
import { test } from "node:test";
import { appointmentBindingKey, delegationInForce, type AgentDelegation, type ListedRuling } from "@open-workspace/core/agent-delegation";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { delegationRuling, hostActs, HostActError, withAppointment, type DelegationPolicy, type HostAct } from "./agent-delegations.ts";
import type { AgentPolicy } from "./agents.ts";
import { memoryAudit } from "./audit.ts";
import { APPOINTMENT_RULE, askFirst, contextFor, createRegistry, type AppointmentRules, type Capability } from "./capabilities.ts";
import { memoryRequests } from "./requests/memory.ts";
import { createRequests } from "./requests/service.ts";

/*
 * The pipeline's rule for an agent appointed to a place (AX1; AGH-001 to AGH-004; docs/design/agent-host.md, section
 * 5), against a stand-in place and a keeper kept in memory: what an appointment lets through, asks about and refuses in
 * the run its place started, and that every other run is ruled as before there were appointments.
 */

const CALL = "call-monday";
const input = { type: "object" as const, required: ["room"], properties: { room: { type: "string" }, who: { type: "string" } } };
const definition = (id: string, effect: CapabilityDefinition["effect"] = "write"): CapabilityDefinition => ({
  acts: [{ act: "edit", resource: "test.fixture" }],
  id, version: 1, module: "place", kind: "command", description: `Does ${id}.`, input, output: { type: "object", properties: { done: { type: "string" } } },
  channels: ["http", "mcp", "automation"], requires: { scopes: ["write"] }, effect, execution: "inline", idempotent: false,
});

/** The stand-in place's acts: what a call's host does, by the lists AGH-170 and AGH-171 name. */
const offer: Omit<HostAct, "role" | "placeOf" | "when">[] = [
  { capability: "place.voice.say", starts: "free", most: "free", only: true },
  { capability: "place.member.mute", starts: "free", most: "free" },
  { capability: "place.message.post", starts: "free", most: "free" },
  { capability: "place.member.admit", starts: "ask", most: "free", guarded: "The host's admission rule names the person." },
  { capability: "place.member.remove", starts: "ask", most: "free" },
  { capability: "place.recording.keep", starts: "ask", most: "ask" },
  { capability: "place.room.update", starts: "never", most: "never" },
];

interface Stand {
  policy?: AgentPolicy;
  guard?: HostAct["guard"];
  organization?: DelegationPolicy;
  keeper?: false;
}

function stand(options: Stand = {}) {
  let clock = 1_000;
  const done: { id: string; room: unknown }[] = [];
  const audit = memoryAudit();
  const requests = createRequests({ repository: memoryRequests(), now: () => clock });
  const registry = createRegistry({ requests, audit, now: () => clock });
  const run = (id: string): Capability => ({ definition: definition(id, id === "place.message.post" ? "external" : "write"), run: ({ room }) => { done.push({ id, room }); return { done: id }; } });
  registry.register([...offer.map((act) => run(act.capability)), run("place.note.add")]);
  registry.registerAgentPolicy(options.policy ?? { async decide(_context, { effect }) {
    return effect === "external" ? { decision: "ask", rule: { key: "copilot.agentExternalActions", level: "default" }, because: "It reaches outside." } : { decision: "allowed", rule: { key: effect, level: "default" }, because: "" };
  } });
  const acts = hostActs();
  for (const act of offer) {
    acts.register({ ...act, role: "host", when: "When the meeting needs it.", placeOf: ({ room }) => typeof room === "string" ? { type: "rtc.call", id: room } : undefined,
      ...(act.guarded && options.guard ? { guard: options.guard } : {}) });
  }
  acts.register({ capability: "place.message.post", starts: "ask", most: "ask", role: "spaceAgent", when: "When a member asks.", placeOf: ({ room }) => typeof room === "string" ? { type: "chat.conversation", id: room } : undefined });
  const delegations = new Map<string, AgentDelegation>();
  const bindings = new Map<string, string>();
  const keeper: AppointmentRules = {
    offers: (capability) => acts.act(capability).length > 0,
    rule: (context, capability, given, resumes) => delegationRuling({ acts, delegation: async (workspace, id) => { const found = delegations.get(id); return found?.workspace === workspace ? found : undefined; },
      bound: async (workspace, key) => bindings.get(`${workspace}:${key}`), policy: () => options.organization, now: () => clock }, context, capability, given, resumes),
    async bind(delegation, binding) {
      const found = delegations.get(delegation);
      if (!found || !delegationInForce(found, clock)) throw new WorkspaceError("conflict", "The appointment is not in force.");
      bindings.set(`${found.workspace}:${appointmentBindingKey(binding)}`, delegation);
    },
  };
  if (options.keeper !== false) registry.registerAgentDelegations(keeper);
  const appoint = (change: Partial<AgentDelegation> = {}): AgentDelegation => {
    const lists = { free: offer.filter((act) => act.starts === "free").map((act) => act.capability), ask: offer.filter((act) => act.starts === "ask").map((act) => act.capability), never: offer.filter((act) => act.starts === "never").map((act) => act.capability) };
    const made: AgentDelegation = { id: `d${delegations.size + 1}`, workspace: "default", place: { type: "rtc.call", id: CALL }, role: "host", agent: { kind: "personal", id: "agent-ada", name: "Mochi", person: "ada" },
      appointedBy: "ada", ...lists, source: "consent", startsAt: 0, expiresAt: 100_000, revision: 1, ...change };
    delegations.set(made.id, made);
    return made;
  };
  const ada = (channel: ExecutionContext["channel"] = "http") => contextFor({ user: { id: "ada", name: "Ada" }, kind: "person", scopes: ["read", "write"], workspace: { id: "default", name: "Test", role: "member" } }, channel);
  /** A run of Ada's agent that no place started: a chat mention, the daily report, a flow's step. */
  const ordinary = (run = "copilot.run:mention"): ExecutionContext => ({ ...ada("mcp"), correlationId: run, actor: { ...ada().actor, agent: { id: "agent-ada", name: "Mochi" } } });
  /** The run the place started for the delegation. */
  const hosting = (delegation: Pick<AgentDelegation, "id">, run = "copilot.run:hosting") => withAppointment(ordinary(run), delegation);
  const refused = async (work: Promise<unknown>) => {
    try { await work; } catch (error) {
      if (error instanceof WorkspaceError) return error.toBody() as unknown as { code: string; message: string; detail: { resolution?: string; rule?: string; level?: string; request?: { id: string; state: string }; appointment?: { because: string; delegation?: string; ended?: string } } };
      throw error;
    }
    return assert.fail("it was not refused");
  };
  return { registry, requests, audit, acts, delegations, bindings, appoint, ada, ordinary, hosting, refused, done, tick: (ms: number) => { clock += ms; }, now: () => clock,
    end: (delegation: AgentDelegation, ended: AgentDelegation["ended"] = "stopped") => delegations.set(delegation.id, { ...delegation, endedAt: clock, ended }) };
}

test("a run no place started is ruled as before there were appointments, also while an appointment is in force", async () => {
  const { registry, requests, appoint, ordinary, ada, refused, done, audit } = stand();
  appoint();
  // What the agent's own rules allow runs, and what they ask about is asked of its person, by an ordinary request.
  assert.deepEqual(await registry.execute("place.member.mute", { room: CALL }, ordinary()), { done: "place.member.mute" });
  assert.deepEqual(await registry.execute("place.member.remove", { room: CALL }, ordinary()), { done: "place.member.remove" }, "the list's ask is the appointment's run's alone");
  assert.deepEqual(await registry.execute("place.room.update", { room: CALL }, ordinary()), { done: "place.room.update" }, "a person's agent still changes a meeting for them in private");
  const asked = await refused(registry.execute("place.message.post", { room: CALL }, ordinary()));
  assert.deepEqual([asked.code, asked.detail.resolution, asked.detail.request?.state], ["forbidden", "approve_yourself", "waiting"]);
  const request = await requests.get(ada(), asked.detail.request!.id);
  assert.equal(request.rule?.key, "copilot.agentExternalActions", "the agent's own rule asked, not the appointment");
  await requests.decide(ada(), request.id, "approve");
  assert.deepEqual(await registry.execute("place.message.post", { room: CALL }, ordinary()), { done: "place.message.post" });
  assert.equal(done.length, 4);
  // Nothing of it names an appointment.
  assert.equal((await audit.list({ workspace: "default", limit: 50 })).some((record) => record.operation?.appointment), false);
  // A person's own call is not put to the keeper at all.
  assert.deepEqual(await registry.execute("place.room.update", { room: CALL }, ada()), { done: "place.room.update" });
});

test("in its place's run an appointment lets a free act through that a rule would ask about, and the audit names it as the grant (AGH-001, AGH-005)", async () => {
  const { registry, appoint, hosting, audit, done } = stand();
  const delegation = appoint();
  assert.deepEqual(await registry.execute("place.message.post", { room: CALL }, hosting(delegation)), { done: "place.message.post" });
  assert.deepEqual(done, [{ id: "place.message.post", room: CALL }]);
  const [record] = await audit.list({ workspace: "default", grant: delegation.id, limit: 10 });
  assert.deepEqual([record.capability, record.outcome, record.operation?.appointment, record.actor.agent?.id], ["place.message.post", "done", delegation.id, "agent-ada"]);
  // A capability no role is offered is not the appointment's to rule, in its run either.
  assert.deepEqual(await registry.execute("place.note.add", { room: CALL }, hosting(delegation)), { done: "place.note.add" });
  assert.equal((await audit.list({ workspace: "default", capability: "place.note.add", limit: 10 }))[0].operation?.appointment, undefined);
});

test("an appointment adds no access: a rule that forbids still forbids, and nobody is asked to except it (AGH-001, decision 0042)", async () => {
  const forbids: AgentPolicy = { decide: async (_context, { id }) => id === "place.member.mute"
    ? { decision: "forbidden", rule: { key: "copilot.agentAppMeet", level: "organization" }, because: "Your organization does not let agents act in meetings.", exception: {} }
    : { decision: "allowed", rule: { key: "write", level: "default" }, because: "" } };
  const { registry, appoint, hosting, refused, done } = stand({ policy: forbids });
  const told = await refused(registry.execute("place.member.mute", { room: CALL }, hosting(appoint())));
  assert.deepEqual([told.code, told.detail.resolution, told.detail.rule, told.detail.level, told.detail.request], ["forbidden", "forbidden_by_policy", "copilot.agentAppMeet", "organization", undefined]);
  assert.equal(done.length, 0);
});

test("an appointment's run does no act of its role once the appointment ended, for another place, off its lists or as another agent (AGH-003, AGH-103, HAT-02, HAT-28)", async () => {
  const { registry, appoint, hosting, ordinary, refused, done, end, tick } = stand();
  const delegation = appoint();
  const run = hosting(delegation);
  assert.deepEqual(await registry.execute("place.member.mute", { room: CALL }, run), { done: "place.member.mute" });
  // Another call of the same meeting is another place: the appointment says nothing there, so its run does nothing there.
  const elsewhere = await refused(registry.execute("place.member.mute", { room: "call-tuesday" }, run));
  assert.deepEqual([elsewhere.code, elsewhere.detail.resolution, elsewhere.detail.rule, elsewhere.detail.appointment], ["forbidden", "forbidden_by_policy", APPOINTMENT_RULE.key, { because: "unappointed" }]);
  // Another agent that somehow carries the mark is not the delegation's agent.
  const other: ExecutionContext = withAppointment({ ...ordinary(), actor: { id: "bob", name: "Bob", kind: "person", agent: { id: "agent-bob", name: "Pip" } } }, delegation);
  assert.equal((await refused(registry.execute("place.member.mute", { room: CALL }, other))).detail.appointment?.because, "unappointed");
  // An offered act its appointer left off every list is not done.
  const narrow = appoint({ place: { type: "rtc.call", id: "call-narrow" }, free: [], ask: [], never: [] });
  assert.equal((await refused(registry.execute("place.member.mute", { room: "call-narrow" }, hosting(narrow)))).detail.appointment?.because, "unappointed");
  // The call ends: a late act is refused, with that reason.
  end(delegation, "place_ended");
  const late = await refused(registry.execute("place.member.mute", { room: CALL }, run));
  assert.deepEqual([late.code, late.detail.appointment], ["forbidden", { because: "unappointed", ended: "place_ended" }]);
  assert.match(late.message, /has ended: its call or space ended/);
  // One whose time ran out before anything ended it is refused as expired.
  const short = appoint({ place: { type: "rtc.call", id: "call-short" }, expiresAt: 2_000 });
  assert.deepEqual(await registry.execute("place.member.mute", { room: "call-short" }, hosting(short)), { done: "place.member.mute" });
  tick(1_000);
  assert.deepEqual((await refused(registry.execute("place.member.mute", { room: "call-short" }, hosting(short)))).detail.appointment, { because: "unappointed", ended: "expired" });
  assert.equal(done.length, 2);
});

test("an act that is a role's alone is refused in every run but its appointment's (AGH-103)", async () => {
  const { registry, appoint, hosting, ordinary, ada, refused, done } = stand();
  const delegation = appoint();
  assert.equal((await refused(registry.execute("place.voice.say", { room: CALL }, ordinary()))).detail.appointment?.because, "unappointed", "the same agent in a mention's run");
  const app: ExecutionContext = { ...ada("mcp"), delegation: { client: "app-1", name: "Assistant", grant: "g1" } };
  assert.equal((await refused(registry.execute("place.voice.say", { room: CALL }, app))).detail.appointment?.because, "unappointed", "an app acting for the person");
  const service: ExecutionContext = { ...ada("mcp"), actor: { id: "svc-1", name: "Reports", kind: "service" } };
  assert.equal((await refused(registry.execute("place.voice.say", { room: CALL }, service))).detail.appointment?.because, "unappointed", "a service account");
  assert.equal(done.length, 0);
  assert.deepEqual(await registry.execute("place.voice.say", { room: CALL }, hosting(delegation)), { done: "place.voice.say" });
});

test("what is on the never list is refused in the appointment's run, whatever the agent's own rules allow (AGH-013)", async () => {
  const { registry, appoint, hosting, refused, audit, done } = stand();
  const delegation = appoint();
  const told = await refused(registry.execute("place.room.update", { room: CALL }, hosting(delegation)));
  assert.deepEqual([told.code, told.detail.resolution, told.detail.rule, told.detail.level, told.detail.appointment], ["forbidden", "forbidden_by_policy", APPOINTMENT_RULE.key, APPOINTMENT_RULE.level, { because: "list", delegation: delegation.id }]);
  assert.equal(done.length, 0);
  const [record] = await audit.list({ workspace: "default", capability: "place.room.update", limit: 1 });
  assert.deepEqual([record.outcome, record.operation?.appointment, record.operation?.rule], ["forbidden", delegation.id, { ...APPOINTMENT_RULE, decision: "forbidden" }]);
});

test("a guarded act asks at the least without its guard, and its guard's answer takes the list's place within the act's most (AGH-171, AGH-172)", async () => {
  // No guard registered yet: on the free list it still asks.
  const unguarded = stand();
  const onFree = unguarded.appoint({ free: ["place.member.admit"], ask: [] });
  assert.equal((await unguarded.refused(unguarded.registry.execute("place.member.admit", { room: CALL, who: "chen" }, unguarded.hosting(onFree)))).detail.request?.state, "waiting");
  // A guard that sees the input: free for whom the rule names, asked for anyone else, never for a guest, and asked when it fails.
  const answers: Record<string, ListedRuling | undefined> = { chen: "free", dana: "ask", gus: "never", eve: undefined };
  const guarded = stand({ guard: async ({ who }) => { if (who === "broken") throw new Error("the rule cannot be read"); return answers[String(who)]; } });
  const delegation = guarded.appoint();
  const admit = (who: string, run = guarded.hosting(delegation)) => guarded.registry.execute("place.member.admit", { room: CALL, who }, run);
  assert.deepEqual(await admit("chen"), { done: "place.member.admit" }, "the list says ask, the guard lets the named person in");
  assert.equal((await guarded.refused(admit("dana"))).detail.request?.state, "waiting");
  assert.equal((await guarded.refused(admit("gus"))).detail.appointment?.because, "guard");
  assert.equal((await guarded.refused(admit("eve"))).detail.request?.state, "waiting", "a guard with no answer asks");
  assert.equal((await guarded.refused(admit("broken"))).detail.request?.state, "waiting", "a guard that fails asks");
  // Never is the appointer's one way to tighten a guarded act: the guard is not asked.
  const tight = guarded.appoint({ place: { type: "rtc.call", id: "call-tight" }, ask: [], never: ["place.member.admit"] });
  assert.equal((await guarded.refused(guarded.registry.execute("place.member.admit", { room: "call-tight", who: "chen" }, guarded.hosting(tight)))).detail.appointment?.because, "list");
  assert.equal(guarded.done.length, 1);
  // A guard is registered with the act that says what it checks, and an act is offered to a role once.
  assert.throws(() => guarded.acts.register({ capability: "place.note.add", starts: "ask", most: "free", role: "host", when: "Never.", placeOf: () => undefined, guard: async () => "free" }), HostActError);
  assert.throws(() => guarded.acts.register({ capability: "place.member.mute", starts: "free", most: "free", role: "host", when: "Again.", placeOf: () => undefined }), /offered twice/);
});

test("every answer is held to the act's most and to the organization's policy as it is at that call (AGH-030, HAT-16)", async () => {
  let rules: Record<string, ListedRuling> = {};
  const organization: DelegationPolicy = { most: async (_workspace, appointer, role, capability) => rules[capability] && appointer === "ada" && role === "host"
    ? { ruling: rules[capability], rule: { key: "copilot.hostAct.remove", level: "organization" } } : undefined };
  const { registry, appoint, hosting, refused, requests, ada, done } = stand({ organization });
  // The host set removing to allowed, and the lists were somehow given an act above its most.
  const delegation = appoint({ free: ["place.member.remove", "place.recording.keep", "place.member.mute"], ask: [] });
  const run = hosting(delegation);
  assert.deepEqual(await registry.execute("place.member.remove", { room: CALL, who: "chen" }, run), { done: "place.member.remove" });
  assert.equal((await refused(registry.execute("place.recording.keep", { room: CALL }, run))).detail.request?.state, "waiting", "at most asked, whatever list it is on");
  // An administrator tightens removing during the appointment: the next call obeys, naming the rule and who set it.
  rules = { "place.member.remove": "never" };
  const never = await refused(registry.execute("place.member.remove", { room: CALL, who: "dana" }, run));
  assert.deepEqual([never.code, never.detail.rule, never.detail.level, never.detail.appointment?.because], ["forbidden", "copilot.hostAct.remove", "organization", "list"]);
  rules = { "place.member.remove": "ask" };
  const asked = await refused(registry.execute("place.member.remove", { room: CALL, who: "dana" }, run));
  assert.equal(asked.detail.request?.state, "waiting");
  assert.deepEqual((await requests.get(ada(), asked.detail.request!.id)).rule, { key: "copilot.hostAct.remove", level: "organization" });
  // A policy laxer than the appointer's own list widens nothing.
  rules = { "place.member.mute": "free" };
  const strict = appoint({ place: { type: "rtc.call", id: "call-strict" }, free: [], ask: ["place.member.mute"] });
  assert.equal((await refused(registry.execute("place.member.mute", { room: "call-strict" }, hosting(strict)))).detail.request?.state, "waiting");
  assert.equal(done.length, 1);
});

test("an asked act is a request of the appointment's own, decided by its appointer, bound to it and run once (AGH-171, AGP-031)", async () => {
  const { registry, requests, appoint, hosting, ordinary, ada, refused, bindings, audit, done } = stand();
  const delegation = appoint();
  const run = hosting(delegation);
  const asked = await refused(registry.execute("place.member.remove", { room: CALL, who: "chen" }, run));
  assert.deepEqual([asked.code, asked.detail.resolution, asked.detail.request?.state], ["forbidden", "approve_yourself", "waiting"]);
  const id = asked.detail.request!.id;
  const request = await requests.get(ada(), id);
  assert.deepEqual([request.rule, request.deciders, request.mayDecide], [{ ...APPOINTMENT_RULE }, [{ kind: "person", id: "ada" }], true]);
  assert.equal(bindings.get(`default:${appointmentBindingKey({ request: id })}`), delegation.id, "the request is bound to its appointment");
  // The same act asked again while it waits is the same request; the agent's own asking of it would be another.
  assert.equal((await refused(registry.execute("place.member.remove", { room: CALL, who: "chen" }, run))).detail.request?.id, id);
  // An agent decides nothing, its own appointment's asking least of all.
  assert.equal((await refused(requests.decide(run, id, "approve"))).code, "forbidden");
  await requests.decide(ada(), id, "approve");
  assert.deepEqual(await registry.execute("place.member.remove", { room: CALL, who: "chen" }, run), { done: "place.member.remove" });
  assert.equal(done.length, 1);
  const [record] = await audit.list({ workspace: "default", capability: "place.member.remove", outcome: "done", limit: 1 });
  assert.deepEqual([record.operation?.appointment, record.operation?.confirmedBy], [delegation.id, id]);
  // One yes is one act: the same call again asks again.
  const again = await refused(registry.execute("place.member.remove", { room: CALL, who: "chen" }, run));
  assert.equal(again.detail.request?.state, "waiting");
  assert.notEqual(again.detail.request?.id, id);
  // The appointment's yes answers nothing in another run of the same agent, whose own rules decide there.
  await requests.decide(ada(), again.detail.request!.id, "approve");
  const mine = await refused(registry.execute("place.message.post", { room: CALL }, ordinary()));
  assert.equal((await requests.get(ada(), mine.detail.request!.id)).rule?.key, "copilot.agentExternalActions");
});

test("an approved act is read against its appointment again before it runs: ended or forbidden meanwhile, an old yes lets nothing through (AGH-004)", async () => {
  const { registry, requests, appoint, hosting, ada, refused, delegations, end, done } = stand();
  const delegation = appoint();
  const run = hosting(delegation);
  const remove = (who: string) => registry.execute("place.member.remove", { room: CALL, who }, run);
  const first = (await refused(remove("chen"))).detail.request!.id;
  const second = (await refused(remove("dana"))).detail.request!.id;
  await requests.decide(ada(), first, "approve");
  await requests.decide(ada(), second, "approve");
  // The appointer moves removing to never after saying yes: the yes no longer counts.
  delegations.set(delegation.id, { ...delegation, ask: delegation.ask.filter((id) => id !== "place.member.remove"), never: [...delegation.never, "place.member.remove"], revision: 2 });
  assert.equal((await refused(remove("chen"))).detail.appointment?.because, "list");
  delegations.set(delegation.id, delegation);
  // The appointment is stopped while the other yes waits to be used.
  end(delegation, "stopped");
  const late = await refused(remove("dana"));
  assert.deepEqual([late.code, late.detail.appointment], ["forbidden", { because: "unappointed", ended: "stopped" }]);
  assert.equal(done.length, 0);
});

test("an approved act run again from storage is its appointment's by the binding of its request, and of no other run (AGH-227)", async () => {
  const { registry, requests, appoint, hosting, ordinary, ada, refused, end, done } = stand();
  const delegation = appoint({ role: "spaceAgent", place: { type: "chat.conversation", id: "space-1" }, free: [], ask: ["place.message.post"], never: [] });
  requests.registerManagers({ type: "chat.conversation", managedBy: async (context) => ["ada", "bob"].includes(context.actor.id) ? ["space-1"] : [], people: async () => ["ada", "bob"] });
  const asked = await refused(registry.execute("place.message.post", { room: "space-1" }, hosting(delegation)));
  const id = asked.detail.request!.id;
  // A space agent's asking is any one manager's to decide, not its appointer's alone.
  const bob = contextFor({ user: { id: "bob", name: "Bob" }, kind: "person", scopes: ["read", "write"], workspace: { id: "default", name: "Test", role: "member" } }, "http");
  assert.deepEqual((await requests.get(bob, id)).deciders, [{ kind: "managers", type: "chat.conversation", id: "space-1" }]);
  await requests.decide(bob, id, "approve");
  // Days later the place's module runs the approved act again: no mark, no run of that id, only the request it resumes.
  const restored = () => askFirst(ordinary("copilot.run:restored"), "A manager approved this.", undefined, undefined, id);
  assert.deepEqual(await registry.execute("place.message.post", { room: "space-1" }, restored()), { done: "place.message.post" });
  assert.equal(done.length, 1);
  // The same from storage after the appointment ended is refused, with the reason.
  const next = (await refused(registry.execute("place.message.post", { room: "space-1", who: "all" }, hosting(delegation)))).detail.request!.id;
  await requests.decide(ada(), next, "approve");
  end(delegation, "stopped");
  const late = await refused(registry.execute("place.message.post", { room: "space-1", who: "all" }, askFirst(ordinary("copilot.run:restored"), "A manager approved this.", undefined, undefined, next)));
  assert.deepEqual(late.detail.appointment, { because: "unappointed", ended: "stopped" });
  assert.equal(done.length, 1);
});

test("a run's chain is no appointment's: what the run causes downstream gets the ordinary rules, and a restored run is marked again by its engine (the review's B2)", async () => {
  const { registry, appoint, ordinary, refused, bindings, done, end } = stand();
  const delegation = appoint();
  bindings.set(`default:${appointmentBindingKey({ run: "engine-run-1" })}`, delegation.id);
  // An event, a queued task and a flow's step the run caused carry its correlationId, and are ruled as any run of the agent.
  const chain = "copilot.run:hosting";
  const downstream: ExecutionContext[] = [
    { ...ordinary(chain), channel: "automation", causationId: "event-1" },
    { ...ordinary(chain), taskId: "task-1" },
    { ...ordinary(chain), channel: "automation", flowStep: { file: "flow-1" } },
  ];
  for (const context of downstream) {
    const told = await refused(registry.execute("place.message.post", { room: CALL }, context));
    assert.equal(told.detail?.request?.state, "waiting", `asked by the agent's own rule, not let through: ${JSON.stringify(told)}`);
    assert.deepEqual(await registry.execute("place.room.update", { room: CALL }, context), { done: "place.room.update" }, "never on the list is the appointment's run's alone");
  }
  // The engine restores its run by its own id and marks it again: then it is the appointment's.
  const restored = withAppointment(ordinary("copilot.run:restored"), { id: bindings.get(`default:${appointmentBindingKey({ run: "engine-run-1" })}`)! });
  assert.deepEqual(await registry.execute("place.message.post", { room: CALL }, restored), { done: "place.message.post" });
  assert.equal((await refused(registry.execute("place.room.update", { room: CALL }, restored))).detail.appointment?.because, "list");
  // After the end, downstream work is still ruled as before, not refused for an appointment it never had.
  end(delegation);
  assert.deepEqual(await registry.execute("place.member.mute", { room: CALL }, downstream[2]), { done: "place.member.mute" });
  assert.equal((await refused(registry.execute("place.member.mute", { room: CALL }, restored))).detail.appointment?.ended, "stopped");
  assert.equal(done.filter((each) => each.id === "place.room.update").length, 3);
});

test("a mark nobody reads is refused, and an input that is not the capability's reaches no keeper", async () => {
  const without = stand({ keeper: false });
  const told = await without.refused(without.registry.execute("place.note.add", { room: CALL }, without.hosting({ id: "d1" })));
  assert.deepEqual([told.code, told.detail.appointment], ["forbidden", { because: "unappointed" }]);
  const { registry, appoint, hosting, refused, done } = stand();
  assert.equal((await refused(registry.execute("place.member.mute", { room: 7 }, hosting(appoint())))).code, "invalid_input");
  assert.equal(done.length, 0);
});

test("a trusted terminal never skips an asking made under an appointment, even a forced ask on a free act", async () => {
  const { registry, appoint, hosting, refused, now, done } = stand();
  registry.registerGrantStore({
    items: async () => [{ id: "item-1", grant: "g1", grantedBy: "ada", acts: ["edit"], resource: { kind: "test.fixture" }, confirm: false, source: "consent", createdAt: 0 }],
    consume: async () => {},
    bindTask: async () => {},
  });
  const delegation = appoint();
  const trusted: ExecutionContext = { ...hosting(delegation), delegation: { client: "cli", name: "CLI", grant: "g1", trustedUntil: now() + 60_000 } };
  const asked = await refused(registry.execute("place.member.mute", { room: CALL }, askFirst(trusted, "Confirm this call act.")));
  assert.deepEqual([asked.code, asked.detail.request?.state], ["forbidden", "waiting"]);
  assert.equal(done.length, 0);
});
