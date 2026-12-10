import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { memoryOutsideHealthTelemetry } from "@open-workspace/server-core/outside-health-telemetry";
import { createOutsideAgentTelemetryService } from "./outside-agent-telemetry.ts";
import { createOutsideHealthService } from "./outside-health.ts";

const memberCtx = (id: string, extra: Partial<ExecutionContext> = {}): ExecutionContext => ({
  workspace: "default",
  role: "member",
  actor: { id, name: id, kind: "person" },
  scopes: ["read", "write"],
  channel: "http",
  requestId: `req-${id}`,
  ...extra,
});

const adminCtx: ExecutionContext = {
  workspace: "default",
  role: "admin",
  actor: { id: "hedy", name: "Hedy", kind: "person" },
  scopes: ["read", "write"],
  channel: "http",
  requestId: "req-admin",
};

test("Finding 1: read-only ops.aiops.view holder can read telemetry summary but cannot write telemetry", async () => {
  const service = createOutsideAgentTelemetryService({
    adminPrivileges: () => ({
      isUnrestrictedAdmin: async () => false,
      scopeForPrivileges: async (_ctx: ExecutionContext, privs: string[]) =>
        privs.includes("ops.aiops.view") ? { mode: "organization" } : undefined,
    } as never),
  });
  const ctx = memberCtx("ops-viewer");
  const summary = await service.summarizeTelemetry(ctx, {});
  assert.equal(summary.totalCalls, 0);
  await assert.rejects(
    () => service.recordTelemetry(ctx, { agentId: "forged-agent", operationName: "op" }),
    (err: unknown) => (err as { code?: string })?.code === "forbidden",
  );
});

test("Finding 7 & 8: atomic flow gate skips holding when closed, deduplicates wake on close, and filters inactive stewards", async () => {
  const repo = memoryOutsideHealthTelemetry();
  const woken: string[] = [];
  const service = createOutsideHealthService({
    repository: repo,
    events: { publish: async () => undefined } as never,
    runner: () => ({
      async wake(_ws: string, runId: string) {
        woken.push(runId);
      },
    }),
    memberships: {
      groupsOf: async () => [],
      listMembersForReview: async () => [
        { userId: "bob", name: "Bob Active", state: "active" } as never,
        { userId: "departed", name: "Departed User", state: "suspended" } as never,
      ],
    },
    testing: true,
  });

  // Finding 8: inactive steward "departed" is filtered out of resolved stewards.
  const cfg = await service.configureSteward(adminCtx, {
    connectionId: "conn-1",
    stewardUserIds: ["bob", "departed"],
    failureThreshold: 1,
    openDurationMs: 60_000,
  });
  assert.deepEqual(cfg.stewards, [{ userId: "bob", name: "Bob Active" }]);

  // Finding 7: closed breaker allows without inserting a held run.
  const closedGate = await service.checkBeforeFlowCall("default", "conn-1", "Conn 1", "run-closed");
  assert.deepEqual(closedGate, { allow: true, isProbe: false });
  assert.equal((await repo.listHeldRuns("default", { connectionId: "conn-1", onlyActive: true })).length, 0);

  // Open breaker -> hold run -> verify duplicate wake deduplication when closing!
  await service.recordObservation(adminCtx, { connectionId: "conn-1", ok: false, error: "503" });
  const openGate = await service.checkBeforeFlowCall("default", "conn-1", "Conn 1", "run-1");
  assert.equal(openGate.allow, false);
  // Second hold for same runId deduplicates cleanly.
  const openGateDup = await service.checkBeforeFlowCall("default", "conn-1", "Conn 1", "run-1");
  assert.equal(openGateDup.allow, false);

  const reset = await service.resetBreaker(adminCtx, { connectionId: "conn-1", reason: "recovered" });
  assert.equal(reset.resumedRunsCount, 1);
  assert.deepEqual(woken, ["run-1"]);
});
