import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentDelegation } from "@open-workspace/core/agent-delegation";
import type { ExecutionContext } from "@open-workspace/core/context";
import { appointmentMark, withAppointment } from "@open-workspace/server-core/agent-delegations";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { SpaceAgentWake } from "@open-workspace/server-core/space-agents";
import { spaceAgentRuns } from "./space-agent-runs.ts";

/* The run of a space's agent as Copilot does it for Chat (CA2): one call, the public answer, under the appointment's mark alone. */

const delegation = { id: "d1", workspace: "acme", place: { type: "chat.conversation", id: "c1" }, role: "spaceAgent", agent: { kind: "personal", id: "agent-ada", name: "Mochi", person: "ada" },
  appointedBy: "ada", free: ["chat.agent.answer"], ask: [], never: [], source: "consent", startsAt: 0, revision: 1 } as AgentDelegation;
const wake = (reason: SpaceAgentWake["reason"]): SpaceAgentWake => ({ delegation, space: { conversation: "c1", mode: "managed", duties: ["answering"], sources: [] }, reason, message: "m1", thread: "m1", author: "grace" });
const context: ExecutionContext = { workspace: "acme", role: "member", actor: { id: "ada", name: "Ada", kind: "person", agent: { id: "agent-ada", name: "Mochi · Ada's agent" } }, scopes: ["read", "write"], channel: "automation", requestId: "r1" };

test("a wake makes one call, the public answer, carrying the appointment's mark into the run's own chain (AGH-001)", async () => {
  const calls: { id: string; input: unknown; context: ExecutionContext }[] = [];
  const registry = { async execute(id: string, input: unknown, call: ExecutionContext) { calls.push({ id, input, context: call }); return {}; } } as unknown as CapabilityRegistry;
  const ready = { state: "ready" as const };
  const runs = spaceAgentRuns({ registry, models: { available: async (use) => use === "knowledge.answer" ? ready : { state: "not_enabled" } } });
  assert.deepEqual(await runs.available("acme", "personal"), ready);
  const bound: string[] = [];
  await runs.wake(withAppointment(context, delegation), wake("mentioned"), async (run) => { bound.push(run); });
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.deepEqual([call.id, call.input], ["chat.agent.answer", { conversation: "c1", message: "m1" }]);
  assert.equal(appointmentMark(call.context), "d1");
  assert.equal(call.context.correlationId, bound[0], "the bound run is the call's chain");
  assert.notEqual(call.context.requestId, context.requestId);
  // A context without the mark gives a call without it: the pipeline then knows it as no appointment's.
  await runs.wake(context, wake("mentioned"), async () => {});
  assert.equal(appointmentMark(calls[1].context), undefined);
});

test("ending the appointment cancels its runs, and turning managed mode off only the unprompted ones (AGH-004, AGH-202)", async () => {
  const signals: AbortSignal[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const registry = { async execute(_id: string, _input: unknown, _call: ExecutionContext, signal: AbortSignal) { signals.push(signal); await held; return {}; } } as unknown as CapabilityRegistry;
  const runs = spaceAgentRuns({ registry, models: { available: async () => ({ state: "ready" }) } });
  const managed = runs.wake(withAppointment(context, delegation), wake("managed"), async () => {});
  const mentioned = runs.wake(withAppointment(context, delegation), wake("mentioned"), async () => {});
  await new Promise((resolve) => setImmediate(resolve));
  await runs.cancel!("acme", "d1", "managed");
  assert.deepEqual(signals.map((signal) => signal.aborted), [true, false]);
  await runs.cancel!("acme", "d1");
  assert.deepEqual(signals.map((signal) => signal.aborted), [true, true]);
  release();
  await Promise.all([managed, mentioned]);
});
