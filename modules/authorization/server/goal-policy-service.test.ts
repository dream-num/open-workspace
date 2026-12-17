import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { memoryProjectInitiationPolicyRepository } from "./goal-policy-repository.ts";
import { createProjectInitiationPolicyService } from "./goal-policy-service.ts";

function ctx(
  userId: string,
  role: "owner" | "admin" | "member" | "guest" = "member",
): ExecutionContext {
  return {
    workspace: "ws-1",
    role,
    actor: { kind: "person", id: userId, name: userId },
    scopes: ["read", "write"],
    channel: "http",
    requestId: "req-1",
  };
}

describe("ProjectInitiationPolicyService (ADR 0117)", () => {
  it("allows every active member by default (mode = everyone) and refuses guests", async () => {
    const published: unknown[] = [];
    const events = { publish: async (_ctx: unknown, type: string, data: unknown) => { published.push({ type, data }); } } as unknown as Events;
    const { port: service } = createProjectInitiationPolicyService({
      repository: memoryProjectInitiationPolicyRepository(),
      events,
      now: () => 1_700_000_000_000,
    });

    const memberCheck = await service.canInitiateGoal(ctx("ada", "member"));
    assert.equal(memberCheck.allowed, true);
    assert.equal(memberCheck.mode, "everyone");

    const guestCheck = await service.canInitiateGoal(ctx("guest-1", "guest"));
    assert.equal(guestCheck.allowed, false);
    assert.equal(published.length, 0);
  });

  it("enforces scoped initiation by groups, departments (including descendants), and individual users", async () => {
    const published: Array<{ type: string }> = [];
    const events = { publish: async (_ctx: unknown, type: string) => { published.push({ type }); } } as unknown as Events;
    const memberships = {
      groupsOf: async (_ws: string, uid: string) => (uid === "bob" ? ["grp-leads"] : []),
      departmentChain: async (_ws: string, target: { user?: string }) =>
        target.user === "carol" ? ["dept-sales", "dept-emea"] : [],
      groupExists: async (_ws: string, id: string) => id === "grp-leads",
      departmentExists: async (_ws: string, id: string) => id === "dept-sales",
      membership: async (_ws: string, uid: string) =>
        ["ada", "bob", "carol", "dave", "admin"].includes(uid)
          ? { userId: uid, role: uid === "admin" ? "admin" : "member", state: "active" }
          : undefined,
    } as unknown as Memberships;

    const { port: service } = createProjectInitiationPolicyService({
      repository: memoryProjectInitiationPolicyRepository(),
      memberships,
      events,
      now: () => 1_700_000_000_000,
    });

    // Regular member cannot change policy.
    await assert.rejects(
      () => service.setPolicy(ctx("ada", "member"), { mode: "scoped", userIds: ["ada"] }),
      (err: unknown) => err instanceof WorkspaceError && err.code === "forbidden",
    );

    // Admin configures scoped policy: group grp-leads OR dept dept-sales OR user ada.
    const saved = await service.setPolicy(ctx("admin", "admin"), {
      mode: "scoped",
      groupIds: ["grp-leads"],
      departmentIds: ["dept-sales"],
      userIds: ["ada"],
    });
    assert.equal(saved.mode, "scoped");
    assert.deepEqual(saved.groupIds, ["grp-leads"]);
    assert.deepEqual(saved.departmentIds, ["dept-sales"]);
    assert.deepEqual(saved.userIds, ["ada"]);
    assert.equal(saved.version, 1);
    assert.equal(published.length, 1);
    assert.equal(published[0]?.type, "authorization.project.policy.updated");

    // ada (direct user), bob (group member), carol (in child department of dept-sales) are allowed.
    assert.equal((await service.canInitiateGoal(ctx("ada"))).allowed, true);
    assert.equal((await service.canInitiateGoal(ctx("bob"))).allowed, true);
    assert.equal((await service.canInitiateGoal(ctx("carol"))).allowed, true);

    // dave is NOT in any allowed group, department, or user list -> denied.
    const dave = await service.canInitiateGoal(ctx("dave"));
    assert.equal(dave.allowed, false);
    assert.equal(dave.mode, "scoped");

    // Optimistic version check rejects stale update.
    await assert.rejects(
      () => service.setPolicy(ctx("admin", "admin"), { mode: "everyone", expectedVersion: 99 }),
      (err: unknown) => err instanceof WorkspaceError && err.code === "conflict",
    );
  });
});
