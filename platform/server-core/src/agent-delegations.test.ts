import assert from "node:assert/strict";
import { test } from "node:test";
import { appointmentBindingKey, appointmentOf, delegationRules, roleActRuling, type AgentDelegation } from "@open-workspace/core/agent-delegation";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { appointmentMark, carryAppointment, delegationRuling, hostActs, withAppointment } from "./agent-delegations.ts";
import { memoryAudit } from "./audit.ts";
import { askFirst, createRegistry, type AppointmentRules } from "./capabilities.ts";
import { memoryRequests } from "./requests/memory.ts";
import { createRequests } from "./requests/service.ts";

const run: ExecutionContext = {
  workspace: "acme", actor: { id: "ada", name: "Ada", kind: "person", agent: { id: "agent-ada", name: "Mochi" } }, scopes: ["read", "write"], channel: "mcp", requestId: "r1",
};
const hosting: AgentDelegation = {
  id: "d1", workspace: "acme", place: { type: "rtc.call", id: "call-1" }, role: "host", agent: { kind: "personal", id: "agent-ada", name: "Mochi", person: "ada" },
  appointedBy: "ada", free: ["rtc.participant.restrict"], ask: ["rtc.participant.remove"], never: [], source: "consent", startsAt: 0, expiresAt: 10_000, revision: 1,
};

test("the run a place starts for a delegation carries its mark, and no other run does (AGH-001)", () => {
  assert.equal(appointmentMark(run), undefined);
  const hostingRun = withAppointment(run, { id: "d1" });
  assert.equal(appointmentMark(hostingRun), "d1");
  assert.equal(appointmentMark(run), undefined, "the context it was made from is not changed");
  assert.equal(appointmentMark({ ...hostingRun }), "d1", "a step of the same run keeps it");
  assert.equal(hostingRun.delegation, undefined, "an appointment's mark is not an app's grant");
});

test("a mark is not data: it survives no copy by value, so no input, queue or log carries it", () => {
  const hostingRun = withAppointment(run, { id: "d1" });
  assert.equal(appointmentMark(JSON.parse(JSON.stringify(hostingRun)) as ExecutionContext), undefined);
  assert.equal(appointmentMark(Object.fromEntries(Object.entries(hostingRun)) as unknown as ExecutionContext), undefined);
  assert.equal(JSON.stringify(hostingRun).includes("d1"), false);
  assert.equal(appointmentMark({ ...run, appointed: "d1" } as ExecutionContext), undefined, "a field of that name is no mark");
});

test("a run engine that builds each call's context field by field carries the mark onto that run's calls alone", () => {
  const hostingRun = withAppointment(run, { id: "d1" });
  // As Copilot's runs do: the fields are named one by one, so the symbol is not copied.
  const built = (from: ExecutionContext): ExecutionContext => ({ workspace: from.workspace, actor: from.actor, scopes: from.scopes, channel: "mcp", requestId: "r2", correlationId: "copilot.run:r" });
  assert.equal(appointmentMark(built(hostingRun)), undefined, "the mark is lost without the helper");
  const call = carryAppointment(hostingRun, built(hostingRun));
  assert.equal(appointmentMark(call), "d1");
  assert.equal(call.requestId, "r2", "the call stays the call");
  assert.equal(appointmentMark(carryAppointment(run, built(run))), undefined, "a mail run or a chat mention has no mark to carry");
});

test("a restored run has no mark and is the appointment's by its binding, read again as in force (AGH-227)", () => {
  const bindings = new Map([[appointmentBindingKey({ run: "copilot.run:r" }), "d1"], [appointmentBindingKey({ request: "q9" }), "d1"]]);
  const bound = (key: string) => bindings.get(key);
  const restored: ExecutionContext = JSON.parse(JSON.stringify(withAppointment({ ...run, correlationId: "copilot.run:r" }, hosting))) as ExecutionContext;
  assert.equal(appointmentMark(restored), undefined);
  const under = (context: ExecutionContext, request?: string) => appointmentOf({ mark: appointmentMark(context), run: context.correlationId, request }, bound);
  assert.equal(under(restored), "d1");
  const ruled = (context: ExecutionContext, capability: string, now: number, request?: string) =>
    delegationRules(hosting, { capability, place: hosting.place, agent: context.actor.agent!.id, marked: under(context, request), now });
  assert.equal(ruled(restored, "rtc.participant.restrict", 5_000), "free");
  // An approved proposal runs days later, in a context with neither mark nor run: its request is bound.
  const later: ExecutionContext = { ...run, requestId: "r9" };
  assert.equal(ruled(later, "rtc.participant.remove", 5_000, "q9"), "ask", "the list still says ask; the approval answers it");
  assert.equal(ruled(later, "rtc.participant.remove", 5_000), "outside", "the same agent with no binding is another run");
  assert.equal(ruled(later, "rtc.participant.remove", 10_000, "q9"), "outside", "a binding does not outlive its delegation");
  // Outside, an appointment's run is refused and an ordinary run is left to the ordinary rules.
  assert.equal(roleActRuling({ most: "free" }, { listed: "outside", appointed: under(later, "q9") !== undefined }), "never");
  assert.equal(roleActRuling({ most: "free" }, { listed: "outside", appointed: under(later) !== undefined }), undefined);
});

test("an attending agent delegation strictly refuses any non-read capability outside its role acts (AGH-192, HAT-66)", async () => {
  const acts = hostActs();
  acts.register({
    capability: "meet.agent.say", role: "attendee", starts: "free", most: "free", only: true,
    placeOf: (input) => typeof input.call === "string" ? { type: "rtc.call", id: input.call } : undefined,
    when: "Speak prepared update on floor.",
  });
  const attending: AgentDelegation = {
    id: "d-att", workspace: "acme", place: { type: "rtc.call", id: "call-1" }, role: "attendee",
    agent: { kind: "personal", id: "agent-carol", name: "Pico", person: "carol" },
    appointedBy: "carol", free: ["meet.agent.say"], ask: [], never: [], source: "consent", startsAt: 0, expiresAt: 10_000, revision: 1,
  };
  const attCtx = withAppointment({
    workspace: "acme", actor: { id: "carol", name: "Carol", kind: "person", agent: { id: "agent-carol", name: "Pico" } },
    scopes: ["read", "write"], channel: "page", requestId: "r-att",
  }, attending);
  const reads = { acts, delegation: async (_ws: string, id: string) => id === attending.id ? attending : undefined, bound: async () => undefined, now: () => 5_000 };
  const vote = await delegationRuling(reads, attCtx, { id: "meet.poll.vote", effect: "write" }, { call: "call-1", option: 0 });
  assert.equal(vote?.ruling, "never");
  assert.equal(vote?.because, "unappointed");
  const commit = await delegationRuling(reads, attCtx, { id: "todos.item.confirm", effect: "write" }, { item: "t1" });
  assert.equal(commit?.ruling, "never");
  const read = await delegationRuling(reads, attCtx, { id: "meet.agent.get", effect: "none" }, { call: "call-1" });
  assert.equal(read, undefined, "read-only queries remain allowed");
  const say = await delegationRuling(reads, attCtx, { id: "meet.agent.say", effect: "write" }, { call: "call-1", text: "Update" });
  assert.equal(say?.ruling, "free");
});

test("capability pipeline refuses attending-agent writes even with input: undefined or a resumed request binding (B2, AGH-192)", async () => {
  const clock = 5_000;
  const acts = hostActs();
  acts.register({
    capability: "meet.agent.say", role: "attendee", starts: "free", most: "free", only: true,
    placeOf: (input) => typeof input.call === "string" ? { type: "rtc.call", id: input.call } : undefined,
    when: "Speak prepared update on floor.",
  });
  const attending: AgentDelegation = {
    id: "d-att-pipe", workspace: "acme", place: { type: "rtc.call", id: "call-1" }, role: "attendee",
    agent: { kind: "personal", id: "agent-carol", name: "Pico", person: "carol" },
    appointedBy: "carol", free: ["meet.agent.say"], ask: [], never: [], source: "consent", startsAt: 0, expiresAt: 10_000, revision: 1,
  };
  const bindings = new Map<string, string>([
    [`acme:${appointmentBindingKey({ request: "req-att-1" })}`, attending.id],
  ]);
  const registry = createRegistry({ requests: createRequests({ repository: memoryRequests(), now: () => clock }), audit: memoryAudit(), now: () => clock });
  let ran = false;
  const zeroArgWrite: CapabilityDefinition = {
    id: "meet.poll.vote", version: 1, module: "meet", kind: "command", effect: "write", execution: "inline", idempotent: false,
    description: "Casts a vote with no required input fields.",
    acts: [{ act: "edit", resource: "test.fixture" }],
    channels: ["http", "mcp", "automation"], requires: { scopes: ["write"] },
    input: { type: "object", additionalProperties: false, properties: {} },
    output: { type: "object", properties: { ok: { type: "boolean" } } },
  };
  registry.register([{ definition: zeroArgWrite, run: () => { ran = true; return { ok: true }; } }]);
  registry.registerAgentPolicy({ async decide() { return { decision: "allowed", rule: { key: "write", level: "default" }, because: "" }; } });
  const keeper: AppointmentRules = {
    offers: (cap) => acts.act(cap).length > 0,
    rule: (context, def, given, resumes) => delegationRuling({
      acts,
      delegation: async (ws, id) => ws === "acme" && id === attending.id ? attending : undefined,
      bound: async (ws, key) => bindings.get(`${ws}:${key}`),
      now: () => clock,
    }, context, def, given, resumes),
    async bind() {},
  };
  registry.registerAgentDelegations(keeper);

  const baseAgentCtx: ExecutionContext = {
    workspace: "acme", actor: { id: "carol", name: "Carol", kind: "person", agent: { id: "agent-carol", name: "Pico" } },
    scopes: ["read", "write"], channel: "mcp", requestId: "r-undef",
  };
  // 1. Marked attending delegation with `input: undefined` MUST still be refused by the pipeline.
  await assert.rejects(
    () => registry.execute("meet.poll.vote", undefined, withAppointment(baseAgentCtx, attending)),
    (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
  );
  // 2. Unmarked context with a `resumed` request binding to an attending delegation MUST also be refused.
  const resumedCtx = askFirst({ ...baseAgentCtx, requestId: "r-resumed" }, "resumed approval", undefined, undefined, "req-att-1");
  assert.equal(appointmentMark(resumedCtx), undefined);
  await assert.rejects(
    () => registry.execute("meet.poll.vote", {}, resumedCtx),
    (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
  );
  await assert.rejects(
    () => registry.execute("meet.poll.vote", undefined, resumedCtx),
    (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
  );
  assert.equal(ran, false, "refused write handler must never execute");
});
