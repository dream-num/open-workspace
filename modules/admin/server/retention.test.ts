import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { createRetentionService, memoryRetentionRepository } from "@open-workspace/server-core/retention";
import { retentionServiceCapabilities } from "./retention.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

function ctx(workspace: string, role: NonNullable<ExecutionContext["role"]>, scopes: ExecutionContext["scopes"] = ["read", "write"]): ExecutionContext {
  return {
    workspace,
    actor: { id: `u-${role}`, name: role, kind: "person" },
    role,
    scopes,
    channel: "http",
    requestId: "req-1",
  };
}

test("admin retention capabilities enforce admin authorization, expectedWorkspace checks and hold override", async () => {
  const now = 100 * DAY_MS;
  const service = createRetentionService({ repository: memoryRetentionRepository(), now: () => now });
  const capabilities = new Map(retentionServiceCapabilities(service).map((cap) => [cap.definition.id, cap]));
  const call = <T>(id: string, input: unknown, context: ExecutionContext) => capabilities.get(id)!.run(input as never, context) as Promise<T>;

  const adminCtx = ctx("org-a", "admin");
  const memberCtx = ctx("org-a", "member");

  // Non-admins are refused on every retention capability.
  for (const id of capabilities.keys()) {
    await assert.rejects(() => call(id, { id: "x", app: "chat", resourceId: "m1", name: "n", reason: "r", retentionDays: 30, action: "expire" }, memberCtx), /Only the organization's administrators/);
  }

  // Mismatched expectedWorkspace is refused with conflict.
  await assert.rejects(() => call("admin.retention.rule.save", {
    app: "chat", name: "Chat 30d", retentionDays: 30, action: "expire", expectedWorkspace: "org-other",
  }, adminCtx), /active organization changed/);

  // Create rule, create hold, verify hold overrides rule, release hold, verify allowed again.
  const rule = await call<{ id: string }>("admin.retention.rule.save", {
    app: "chat", name: "Chat 30d", retentionDays: 30, action: "expire",
  }, adminCtx);
  const rules = await call<{ id: string }[]>("admin.retention.rule.list", {}, adminCtx);
  assert.deepEqual(rules.map((r) => r.id), [rule.id]);

  const hold = await call<{ id: string; state: string }>("admin.retention.hold.create", {
    name: "Audit Hold", app: "chat", reason: "Preserve evidence",
  }, adminCtx);
  assert.equal(hold.state, "active");

  const blocked = await call<{ allowed: boolean; blockedBy: string | null; holdId?: string }>("admin.retention.check", {
    app: "chat", resourceId: "msg-1", createdAt: 50 * DAY_MS,
  }, adminCtx);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.blockedBy, "hold");
  assert.equal(blocked.holdId, hold.id);

  const released = await call<{ id: string; state: string }>("admin.retention.hold.release", {
    id: hold.id, reason: "Audit finished",
  }, adminCtx);
  assert.equal(released.state, "released");

  const allowed = await call<{ allowed: boolean; blockedBy: string | null; ruleId?: string }>("admin.retention.check", {
    app: "chat", resourceId: "msg-1", createdAt: 50 * DAY_MS,
  }, adminCtx);
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.blockedBy, null);
  assert.equal(allowed.ruleId, rule.id);

  const deleted = await call<{ deleted: string }>("admin.retention.rule.delete", { id: rule.id }, adminCtx);
  assert.equal(deleted.deleted, rule.id);
});
