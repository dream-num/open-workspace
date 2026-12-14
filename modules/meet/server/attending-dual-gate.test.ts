import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentDelegation } from "@open-workspace/core/agent-delegation";
import type { CallView } from "@open-workspace/core/call";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import type { AgentDelegations } from "@open-workspace/server-core/agent-delegations";
import type { AgentAccounts } from "@open-workspace/server-core/agents";
import type { CallAgents } from "@open-workspace/server-core/call-agents";
import type { Calls } from "@open-workspace/server-core/calls";
import type { ModelService } from "@open-workspace/server-core/models";
import { meetAgent } from "./agent.ts";
import { memoryMeet } from "./memory.ts";

/*
 * Strict dual-gate verification for Reminder & Incoming-Call secretary attendance (ADR 0117):
 * BOTH Admin policy (`hosting && attending !== false`) AND a configured AI model must be
 * active before `meet.attendee.agent.availability` reports `available: true` or
 * `meet.call.answer.agent` accepts the call on behalf of the person.
 */

const asPerson = (id: string, role: ExecutionContext["role"] = "member"): ExecutionContext => ({
  workspace: "default",
  role,
  actor: { id, name: id, kind: "person" },
  scopes: ["read", "write"],
  channel: "page",
  requestId: "req-1",
});

function setupHarness(config: { hosting: boolean; attending: boolean; modelConfigured: boolean; hasAgent?: boolean }) {
  const repository = memoryMeet();
  let dismissedCalls: Array<{ call: string; accept: boolean }> = [];
  let joinedCalls: Array<{ call: string; agentId: string; role?: string }> = [];
  let appointedCount = 0;

  const activeCall: CallView = {
    id: "call-incoming-1",
    state: "active",
    createdAt: Date.now(),
    participants: [],
    listening: [],
  } as unknown as CallView;

  const calls = {
    async get(_ctx: ExecutionContext, callId: string) {
      return callId === activeCall.id ? activeCall : undefined;
    },
    async ringing() {
      return [{ call: activeCall.id, from: "bob", fromName: "Bob", at: Date.now() }];
    },
    async originOf() {
      return undefined;
    },
    async answer(_ctx: ExecutionContext, callId: string, accept: boolean) {
      dismissedCalls.push({ call: callId, accept });
      return undefined;
    },
  } as unknown as Calls;

  const agents = {
    async ready() {
      return { ready: true };
    },
    async join(_ctx: ExecutionContext, callId: string, _delegation: AgentDelegation, details: { id: string; role?: string }) {
      joinedCalls.push({ call: callId, agentId: details.id, role: details.role });
      return { id: `part-${details.id}`, user: { id: details.id, name: "Ava" }, role: "member", admission: "admitted" };
    },
    async listening() {
      return undefined;
    },
  } as unknown as CallAgents;

  const delegations = {
    async inForce() {
      return [];
    },
    async appoint(_ctx: ExecutionContext, input: Record<string, unknown>) {
      appointedCount += 1;
      return {
        id: `del-${appointedCount}`,
        workspace: "default",
        place: input.place,
        role: input.role,
        appointedBy: input.appointedBy,
        agent: input.agent,
        free: [],
        ask: [],
        never: [],
        state: "active",
        createdAt: Date.now(),
      } as unknown as AgentDelegation;
    },
    async end() {
      return undefined;
    },
  } as unknown as AgentDelegations;

  const accounts = {
    async forPerson(_ws: string, person: string) {
      if (config.hasAgent === false) return undefined;
      return {
        id: `agent-${person}`,
        name: "Ava",
        label: `Ava · ${person}'s agent`,
        person,
        active: true,
      };
    },
  } as unknown as AgentAccounts;

  const models = {
    async configured() {
      return config.modelConfigured;
    },
  } as unknown as ModelService;

  const service = meetAgent({
    repository,
    calls,
    agents: () => agents,
    delegations: () => delegations,
    accounts: () => accounts,
    models: () => models,
    policy: async () => ({ hosting: config.hosting, attending: config.attending, minutes: 60, hearing: true }),
    log() {},
  });

  const availabilityCap = service.capabilities.find((c) => c.definition.id === "meet.attendee.agent.availability")!;
  const answerCap = service.capabilities.find((c) => c.definition.id === "meet.call.answer.agent")!;

  return { service, availabilityCap, answerCap, dismissedCalls, joinedCalls };
}

test("strict dual gate: refuses when admin disables attending even if model is configured", async () => {
  const { availabilityCap, answerCap } = setupHarness({ hosting: true, attending: false, modelConfigured: true });
  const ada = asPerson("ada");

  const status = await availabilityCap.run({}, ada) as { available: boolean; adminEnabled: boolean; modelConfigured: boolean };
  assert.equal(status.available, false);
  assert.equal(status.adminEnabled, false);
  assert.equal(status.modelConfigured, true);

  await assert.rejects(
    async () => answerCap.run({ call: "call-incoming-1" }, ada),
    (err: unknown) => isWorkspaceError(err) && err.code === "forbidden",
  );
});

test("strict dual gate: refuses with not_configured when admin enables attending but no AI model is configured", async () => {
  const { availabilityCap, answerCap } = setupHarness({ hosting: true, attending: true, modelConfigured: false });
  const ada = asPerson("ada");

  const status = await availabilityCap.run({}, ada) as { available: boolean; adminEnabled: boolean; modelConfigured: boolean };
  assert.equal(status.available, false);
  assert.equal(status.adminEnabled, true);
  assert.equal(status.modelConfigured, false);

  await assert.rejects(
    async () => answerCap.run({ call: "call-incoming-1" }, ada),
    (err: unknown) => isWorkspaceError(err) && err.code === "not_configured",
  );
});

test("strict dual gate: allows when BOTH admin policy AND AI model are configured, joining agent and dismissing ring without disrupting active calls", async () => {
  const { availabilityCap, answerCap, dismissedCalls, joinedCalls } = setupHarness({ hosting: true, attending: true, modelConfigured: true });
  const ada = asPerson("ada");

  const status = await availabilityCap.run({}, ada) as { available: boolean; adminEnabled: boolean; modelConfigured: boolean; agentName?: string };
  assert.equal(status.available, true);
  assert.equal(status.adminEnabled, true);
  assert.equal(status.modelConfigured, true);
  assert.equal(status.agentName, "Ava");

  const result = await answerCap.run({ call: "call-incoming-1", update: "Currently in another call; please capture action items." }, ada) as {
    call: string;
    agentName: string;
    dismissedRing: boolean;
    delegation: { role: string };
  };
  assert.equal(result.call, "call-incoming-1");
  assert.equal(result.agentName, "Ava");
  assert.equal(result.dismissedRing, true);
  assert.equal(result.delegation.role, "attendee");
  assert.equal(joinedCalls.length, 1);
  assert.equal(joinedCalls[0]?.role, "attending");
  // Personal incoming ring dismissed via accept=false so any existing call stays uninterrupted.
  assert.deepEqual(dismissedCalls, [{ call: "call-incoming-1", accept: false }]);
});
