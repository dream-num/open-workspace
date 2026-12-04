import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentDelegation } from "@open-workspace/core/agent-delegation";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import { withAppointment, type AgentDelegations } from "@open-workspace/server-core/agent-delegations";
import { memoryChat } from "./memory.ts";
import { spacePlaceMemoryPolicy } from "./place-memory.ts";

/*
 * Access & retention policy unit tests for Chat space place memory (AX3; AGH-015, CHAT-004, CHAT-064, CHAT-071).
 */

const now = 1_700_000_000_000;
const person = (id: string, role: ExecutionContext["role"] = "member"): ExecutionContext => ({
  workspace: "ws1", role, actor: { id, name: id, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: `r-${id}`,
});

test("spacePlaceMemoryPolicy enforces membership, non-member guest hiding, DM/encrypted refusal, and appointed agent rules", async () => {
  const repository = memoryChat();
  await repository.putConversation({
    workspace: "ws1", id: "space-1", kind: "space", name: "Sales", allowsGuests: true, discoverable: false, encrypted: false,
    settings: { membersMayAdd: false, everyone: "managers" }, createdBy: "ada", createdAt: now, changedAt: now, lastPosition: 0, lastActivityAt: now, version: 1,
  });
  await repository.putConversation({
    workspace: "ws1", id: "dm-1", kind: "direct", name: "DM", allowsGuests: false, discoverable: false, encrypted: false,
    settings: { membersMayAdd: false, everyone: "members" }, createdBy: "ada", createdAt: now, changedAt: now, lastPosition: 0, lastActivityAt: now, version: 1,
  });
  for (const [conversation, user, role] of [
    ["space-1", "ada", "manager"], ["space-1", "bob", "member"], ["space-1", "gus", "member"], ["dm-1", "ada", "manager"],
  ] as const) {
    await repository.putMember({
      workspace: "ws1", conversation, user, role, state: "active", addedBy: "ada", addedAt: now, changedAt: now, firstPosition: 0,
      history: { mode: "all" }, notify: "all", starred: false, muted: false,
    });
  }
  await repository.putSpaceAgent({
    workspace: "ws1", conversation: "space-1", delegation: "del-space", mode: "mentioned", duties: ["answering"], sources: [],
    agent: { kind: "personal", id: "agent-ada", name: "Mochi", person: "ada" }, appointedBy: "ada", appointedAt: now, revision: 1, changedAt: now,
  });

  const activeDelegation: AgentDelegation = {
    id: "del-space", workspace: "ws1", place: { type: "chat.conversation", id: "space-1" }, role: "spaceAgent",
    agent: { kind: "personal", id: "agent-ada", name: "Mochi", person: "ada" }, appointedBy: "ada",
    free: [], ask: [], never: [], source: "consent", startsAt: now - 1000, expiresAt: now + 60_000, revision: 1,
  };
  const delegations = { get: async (_ws: string, id: string) => id === "del-space" ? activeDelegation : undefined } as unknown as AgentDelegations;
  const roles = new Map<string, WorkspaceRole>([["ada", "member"], ["bob", "member"], ["gus", "guest"], ["eve", "member"]]);
  const policy = spacePlaceMemoryPolicy({
    chat: { rolesOf: async () => roles },
    repository,
    settings: { retention: async () => ({ directDays: 0, spaceDays: 30 }) },
    delegations: () => delegations,
    now: () => now,
  });

  // Manager manages; regular member & admitted guest read only; non-member Eve gets notFound; DM refused.
  assert.deepEqual(await policy.authorize(person("ada"), "space-1"), { read: true, add: true, manage: true });
  assert.equal((await policy.authorize(person("bob"), "space-1")).read, true);
  assert.equal((await policy.authorize(person("bob"), "space-1")).add, false);
  assert.equal((await policy.authorize(person("gus", "guest"), "space-1")).read, true);
  assert.equal((await policy.authorize(person("gus", "guest"), "space-1")).manage, false);
  const eveAccess = await policy.authorize(person("eve"), "space-1");
  assert.equal(eveAccess.read, false);
  assert.equal(eveAccess.notFound, true);
  const dmAccess = await policy.authorize(person("ada"), "dm-1");
  assert.equal(dmAccess.read, false);
  assert.equal(dmAccess.add, false);

  // Appointed agent: allowed with mark on space-1, refused without mark or on other space.
  const agentBase: ExecutionContext = {
    workspace: "ws1", role: "member",
    actor: { id: "ada", name: "Ada", kind: "person", agent: { id: "agent-ada", name: "Mochi · Ada's agent" } },
    scopes: ["read", "write"], channel: "automation", requestId: "r-agent",
  };
  assert.equal((await policy.authorize(agentBase, "space-1")).read, false);
  const marked = withAppointment(agentBase, { id: "del-space" });
  const agentAccess = await policy.authorize(marked, "space-1");
  assert.equal(agentAccess.read, true);
  assert.equal(agentAccess.add, true);
  assert.equal(agentAccess.manage, false);
  assert.deepEqual(agentAccess.appointment, { delegationId: "del-space", agentId: "agent-ada" });
  assert.equal((await policy.authorize(marked, "dm-1")).read, false);

  // Retention matches Chat's spaceDays setting (CHAT-071).
  assert.equal(await policy.retentionMs?.("ws1", "space-1"), 30 * 24 * 60 * 60 * 1000);
});
