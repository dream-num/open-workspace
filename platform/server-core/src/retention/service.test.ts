import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { AuditRecord, AuditRepository } from "../audit.ts";
import type { Events } from "../events/bus.ts";
import { memoryRetentionRepository } from "./repository.ts";
import { createRetentionService } from "./service.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

function ctxFor(workspace: string, actorId = "u-ada"): ExecutionContext {
  return {
    workspace,
    actor: { id: actorId, name: actorId, kind: "person" },
    role: "admin",
    scopes: ["read", "write"],
    channel: "http",
    requestId: "req-1",
  };
}

function harness(initialTime = 100 * DAY_MS) {
  let currentTime = initialTime;
  const published: { workspace: string; type: string; data: unknown; subject?: string }[] = [];
  const audited: AuditRecord[] = [];
  const events = {
    async publish(ctx: ExecutionContext, type: string, data: unknown, options?: { subject?: string }) {
      published.push({ workspace: ctx.workspace, type, data, subject: options?.subject });
      return {} as never;
    },
  } as unknown as Events;
  const audit = {
    async add(record: AuditRecord) {
      audited.push(record);
    },
  } as unknown as AuditRepository;
  const repository = memoryRetentionRepository();
  const service = createRetentionService({ repository, events, audit, now: () => currentTime });
  return {
    service, published, audited,
    setTime(ms: number) { currentTime = ms; },
  };
}

test("RET-003: active legal holds always override retention rules and releasing lifts the block", async () => {
  const { service, published } = harness(100 * DAY_MS);
  const ctx = ctxFor("org-a");

  // Configure a 30-day expire rule for Chat.
  const rule = await service.saveRule(ctx, {
    app: "chat", name: "Chat 30-day expiry", retentionDays: 30, action: "expire", enabled: true,
  });
  assert.equal(published[0].type, "admin.retention.rule.changed");

  // 10-day-old message is blocked by the expire rule.
  const tooYoung = await service.canDeleteByPolicy(ctx, {
    app: "chat", resourceId: "msg-1", containerId: "space-1", userIds: ["u-grace"], createdAt: 90 * DAY_MS,
  });
  assert.equal(tooYoung.allowed, false);
  assert.equal(tooYoung.blockedBy, "rule");
  assert.equal(tooYoung.ruleId, rule.id);

  // 45-day-old message is allowed by the expire rule.
  const expired = await service.canDeleteByPolicy(ctx, {
    app: "chat", resourceId: "msg-2", containerId: "space-1", userIds: ["u-grace"], createdAt: 55 * DAY_MS,
  });
  assert.equal(expired.allowed, true);
  assert.equal(expired.blockedBy, null);
  assert.equal(expired.ruleId, rule.id);

  // Place a legal hold covering Grace on Chat — hold MUST win over the 30-day expire rule!
  const hold = await service.createHold(ctx, {
    name: "Case 2026-01", app: "chat", targetUsers: ["u-grace"], reason: "Litigation discovery",
  });
  assert.equal(published.at(-1)?.type, "admin.retention.hold.changed");

  const blockedByHold = await service.canDeleteByPolicy(ctx, {
    app: "chat", resourceId: "msg-2", containerId: "space-1", userIds: ["u-grace"], createdAt: 55 * DAY_MS,
  });
  assert.equal(blockedByHold.allowed, false);
  assert.equal(blockedByHold.blockedBy, "hold");
  assert.equal(blockedByHold.holdId, hold.id);
  assert.match(blockedByHold.reason ?? "", /Litigation discovery/);

  // A different user in the same org is NOT blocked by Grace's user-scoped hold.
  const otherUser = await service.canDeleteByPolicy(ctx, {
    app: "chat", resourceId: "msg-3", containerId: "space-1", userIds: ["u-linus"], createdAt: 55 * DAY_MS,
  });
  assert.equal(otherUser.allowed, true);

  // Releasing the hold lifts the block for Grace's expired message.
  const released = await service.releaseHold(ctx, hold.id, "Case closed");
  assert.equal(released.state, "released");
  assert.equal(released.releaseReason, "Case closed");

  const allowedAgain = await service.canDeleteByPolicy(ctx, {
    app: "chat", resourceId: "msg-2", containerId: "space-1", userIds: ["u-grace"], createdAt: 55 * DAY_MS,
  });
  assert.equal(allowedAgain.allowed, true);
  assert.equal(allowedAgain.blockedBy, null);
});

test("RET-003: keep rules beat expire rules, indefinite keep blocks always, and orgs stay isolated", async () => {
  const { service } = harness(200 * DAY_MS);
  const ctxA = ctxFor("org-a");
  const ctxB = ctxFor("org-b");

  await service.saveRule(ctxA, { app: "mail", name: "Mail 30d expire", retentionDays: 30, action: "expire" });
  const keepRule = await service.saveRule(ctxA, { app: "all", name: "Org 90d keep", retentionDays: 90, action: "keep" });

  // 45-day-old mail is blocked by the 90-day keep rule even though the 30-day expire rule elapsed.
  const kept = await service.canDeleteByPolicy(ctxA, {
    app: "mail", resourceId: "mail-1", createdAt: 155 * DAY_MS,
  });
  assert.equal(kept.allowed, false);
  assert.equal(kept.blockedBy, "rule");
  assert.equal(kept.ruleId, keepRule.id);

  // Without createdAt, a finite keep rule fails closed.
  const unknownAge = await service.canDeleteByPolicy(ctxA, { app: "mail", resourceId: "mail-1" });
  assert.equal(unknownAge.allowed, false);
  assert.equal(unknownAge.blockedBy, "rule");

  // 120-day-old mail passes both the 90d keep and 30d expire rules.
  const pastKeep = await service.canDeleteByPolicy(ctxA, {
    app: "mail", resourceId: "mail-1", createdAt: 80 * DAY_MS,
  });
  assert.equal(pastKeep.allowed, true);

  // Indefinite keep (retentionDays: 0) always blocks.
  const forever = await service.saveRule(ctxA, { app: "drive", name: "Drive indefinite keep", retentionDays: 0, action: "keep" });
  const blockedForever = await service.canDeleteByPolicy(ctxA, {
    app: "drive", resourceId: "file-1", createdAt: 1,
  });
  assert.equal(blockedForever.allowed, false);
  assert.equal(blockedForever.ruleId, forever.id);

  // Org B is completely unaffected by Org A's rules and holds.
  await service.createHold(ctxA, { name: "Org A all hold", app: "all", reason: "Org A matter" });
  const orgBDecision = await service.canDeleteByPolicy(ctxB, {
    app: "drive", resourceId: "file-1", createdAt: 1,
  });
  assert.equal(orgBDecision.allowed, true);
});

test("RET-004: recordPolicyDeletion emits admin.retention.deleted event and writes an audit record", async () => {
  const { service, published, audited } = harness(5000);
  const ctx = ctxFor("org-a");

  await service.recordPolicyDeletion(ctx, {
    app: "chat", resourceType: "chat.message", resourceId: "msg-42",
    ruleId: "rule-chat", reason: "Expired after 30 days", count: 3,
  });

  assert.equal(published.length, 1);
  assert.deepEqual(published[0], {
    workspace: "org-a",
    type: "admin.retention.deleted",
    subject: "msg-42",
    data: {
      app: "chat",
      resourceType: "chat.message",
      resourceId: "msg-42",
      ruleId: "rule-chat",
      reason: "Expired after 30 days",
      count: 3,
    },
  });

  assert.equal(audited.length, 1);
  assert.equal(audited[0].workspace, "org-a");
  assert.equal(audited[0].capability, "admin.retention.deleted");
  assert.equal(audited[0].outcome, "done");
  assert.deepEqual(audited[0].operation, {
    service: "chat",
    resource: { workspace: "org-a", type: "chat.message", id: "msg-42" },
    retention: { app: "chat", ruleId: "rule-chat", count: 3, reason: "Expired after 30 days" },
  });
});

test("validation refuses invalid expire retentionDays, blank hold reason, or unknown ids", async () => {
  const { service } = harness(5000);
  const ctx = ctxFor("org-a");

  await assert.rejects(() => service.saveRule(ctx, {
    app: "chat", name: "Zero expire", retentionDays: 0, action: "expire",
  }), /at least 1 day/);
  await assert.rejects(() => service.createHold(ctx, {
    name: "Blank reason", app: "all", reason: "   ",
  }), /requires a reason/);
  await assert.rejects(() => service.deleteRule(ctx, "missing"), /no retention rule/);
  await assert.rejects(() => service.releaseHold(ctx, "missing"), /no legal hold/);
});
