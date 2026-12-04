import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentDelegation } from "@open-workspace/core/agent-delegation";
import type { ExecutionContext } from "@open-workspace/core/context";
import { withAppointment, type AgentDelegations } from "@open-workspace/server-core/agent-delegations";
import type { CallAgents } from "@open-workspace/server-core/call-agents";
import type { Calls } from "@open-workspace/server-core/calls";
import { memoryMeet } from "./memory.ts";
import { meetPlaceMemoryPolicy } from "./place-memory.ts";

/*
 * Access policy unit tests for meeting series place memory (AX3; AGH-015, AGH-016).
 */

const now = 1_700_000_000_000;
const person = (id: string, role: ExecutionContext["role"] = "member"): ExecutionContext => ({
  workspace: "ws1", role, actor: { id, name: id, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: `r-${id}`,
});

test("meetPlaceMemoryPolicy enforces host/cohost/invitee/outsider and appointed unheld vs held agent rules", async () => {
  const repository = memoryMeet();
  await repository.putMeeting({
    id: "series-1", workspace: "ws1", code: "aaa-bbbb-ccc", title: "Weekly Sync",
    host: "ada", cohosts: ["grace"], invitees: ["bob"], timeZone: "UTC", access: "trusted", guests: false,
    createdBy: "ada", createdAt: now, revision: 1, recurrence: "FREQ=WEEKLY",
  });
  await repository.putAgentAppointment({
    workspace: "ws1", meeting: "series-1", host: "ada", state: "appointed", call: "call-1", delegation: "del-1",
    series: true, settings: {}, revision: 1, updatedAt: now,
  });

  const activeDelegation: AgentDelegation = {
    id: "del-1", workspace: "ws1", place: { type: "rtc.call", id: "call-1" }, role: "host",
    agent: { kind: "personal", id: "agent-ada", name: "Mochi", person: "ada" }, appointedBy: "ada",
    free: [], ask: [], never: [], source: "consent", startsAt: now - 1000, expiresAt: now + 60_000, revision: 1,
  };
  let held = false;
  let agentPresent = true;
  let callRunning: { id: string; state: "live" | "ended" } | undefined = { id: "call-1", state: "live" };
  const delegations = { get: async (_ws: string, id: string) => id === "del-1" ? activeDelegation : undefined } as unknown as AgentDelegations;
  const callAgents = { get: async () => (agentPresent ? { held, state: held ? "held" : "listening" } : undefined) } as unknown as CallAgents;
  const calls = { running: async () => callRunning, participant: async () => undefined } as unknown as Calls;

  const policy = meetPlaceMemoryPolicy({ repository, calls, delegations: () => delegations, callAgents: () => callAgents, now: () => now });

  // Host & co-host manage; invitee reads only; outsider gets notFound.
  assert.deepEqual(await policy.authorize(person("ada"), "series-1"), { read: true, add: true, manage: true });
  assert.deepEqual(await policy.authorize(person("grace"), "series-1"), { read: true, add: true, manage: true });
  const bobAccess = await policy.authorize(person("bob"), "series-1");
  assert.equal(bobAccess.read, true);
  assert.equal(bobAccess.add, false);
  assert.equal(bobAccess.manage, false);
  const eveAccess = await policy.authorize(person("eve"), "series-1");
  assert.equal(eveAccess.read, false);
  assert.equal(eveAccess.notFound, true);

  // Appointed hosting agent with valid appointmentMark & !held: read + add, NO manage.
  const agentBase: ExecutionContext = {
    workspace: "ws1", role: "member",
    actor: { id: "ada", name: "Ada", kind: "person", agent: { id: "agent-ada", name: "Mochi · Ada's agent" } },
    scopes: ["read", "write"], channel: "automation", requestId: "r-agent",
  };
  // Without appointmentMark -> refused!
  assert.equal((await policy.authorize(agentBase, "series-1")).read, false);
  assert.equal((await policy.authorize(agentBase, "series-1")).add, false);

  const marked = withAppointment(agentBase, { id: "del-1" });
  const allowed = await policy.authorize(marked, "series-1");
  assert.equal(allowed.read, true);
  assert.equal(allowed.add, true);
  assert.equal(allowed.manage, false);
  assert.deepEqual(allowed.appointment, { delegationId: "del-1", agentId: "agent-ada" });

  // OAuth-delegated host (not in person) reads only, cannot add or manage.
  const oauthHost: ExecutionContext = { ...person("ada"), delegation: { client: "app-1", name: "OAuth App", grant: "grant-1" } };
  const oauthAccess = await policy.authorize(oauthHost, "series-1");
  assert.equal(oauthAccess.read, true);
  assert.equal(oauthAccess.add, false);
  assert.equal(oauthAccess.manage, false);

  // Held agent -> refused!
  held = true;
  const heldAccess = await policy.authorize(marked, "series-1");
  assert.equal(heldAccess.read, false);
  assert.equal(heldAccess.add, false);
  assert.match(heldAccess.reason ?? "", /held/i);

  // Agent left the call (`!place`) -> fail closed!
  held = false;
  agentPresent = false;
  assert.equal((await policy.authorize(marked, "series-1")).read, false);
  agentPresent = true;

  // Call ended / no longer running -> fail closed!
  callRunning = undefined;
  assert.equal((await policy.authorize(marked, "series-1")).read, false);
  callRunning = { id: "call-1", state: "live" };

  // Mismatched appointer (`actor.id !== delegation.appointedBy`) -> refused!
  activeDelegation.appointedBy = "grace";
  assert.equal((await policy.authorize(marked, "series-1")).read, false);
});
