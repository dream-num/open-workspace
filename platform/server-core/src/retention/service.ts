import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  RETENTION_ID, RETENTION_MAX_DAYS, normalizeRetentionScope, normalizeTargetList, retentionEvents,
  type LegalHold, type RetentionAction, type RetentionApp, type RetentionCheckInput, type RetentionDecision,
  type RetentionDeletionInput, type RetentionRule,
} from "@open-workspace/core/retention";
import type { AuditRepository } from "../audit.ts";
import type { Events } from "../events/bus.ts";
import { token } from "../module.ts";
import type { LegalHoldFilter, RetentionRepository, RetentionRuleFilter } from "./repository.ts";

/*
 * Platform retention port & service (BP21; RET-001 to RET-005).
 *
 * Modules inject RETENTION_PORT from platform/server-core without importing admin or any other module:
 *   - `canDeleteByPolicy(ctx, input)` checks active legal holds FIRST (holds ALWAYS win over retention rules),
 *     then active `keep` rules (fail-closed if age cannot be proven past the keep window), then active `expire`
 *     rules (blocks if resource age < retentionDays, allows once age >= retentionDays).
 *   - `recordPolicyDeletion(ctx, input)` emits the declared `admin.retention.deleted` event and writes an
 *     audit record naming the app, resource id, rule id and count without ever storing content.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export interface SaveRetentionRuleInput {
  id?: string;
  app: RetentionApp;
  name: string;
  retentionDays: number;
  action: RetentionAction;
  enabled?: boolean;
  scope?: string;
}

export interface CreateLegalHoldInput {
  name: string;
  app: RetentionApp;
  targetUsers?: readonly string[];
  targetResources?: readonly string[];
  reason: string;
}

export interface RetentionPort {
  /** Evaluates whether policy-driven deletion is allowed for a resource in `ctx.workspace`. Holds always win. */
  canDeleteByPolicy(ctx: ExecutionContext, input: RetentionCheckInput): Promise<RetentionDecision>;
  /** Records a policy-driven deletion by emitting `admin.retention.deleted` and writing an audit log entry. */
  recordPolicyDeletion(ctx: ExecutionContext, input: RetentionDeletionInput): Promise<void>;
  listRules(ctx: ExecutionContext, filter?: RetentionRuleFilter): Promise<RetentionRule[]>;
  getRule(ctx: ExecutionContext, id: string): Promise<RetentionRule | undefined>;
  saveRule(ctx: ExecutionContext, input: SaveRetentionRuleInput): Promise<RetentionRule>;
  deleteRule(ctx: ExecutionContext, id: string): Promise<{ deleted: string }>;
  listHolds(ctx: ExecutionContext, filter?: LegalHoldFilter): Promise<LegalHold[]>;
  getHold(ctx: ExecutionContext, id: string): Promise<LegalHold | undefined>;
  createHold(ctx: ExecutionContext, input: CreateLegalHoldInput): Promise<LegalHold>;
  releaseHold(ctx: ExecutionContext, id: string, reason?: string): Promise<LegalHold>;
}

export const RETENTION_PORT = token<RetentionPort>(
  "workspace.retention",
  "organization retention rules, legal holds and policy deletion checks",
);

export interface RetentionServiceOptions {
  repository: RetentionRepository;
  events?: Events;
  audit?: AuditRepository;
  now?: () => number;
}

function holdMatches(hold: LegalHold, input: RetentionCheckInput): boolean {
  if (hold.app !== "all" && hold.app !== input.app) return false;
  const hasUsers = Boolean(hold.targetUsers && hold.targetUsers.length > 0);
  const hasResources = Boolean(hold.targetResources && hold.targetResources.length > 0);
  if (!hasUsers && !hasResources) return true;
  const userMatch = hasUsers && Boolean(input.userIds?.some((userId) => hold.targetUsers!.includes(userId)));
  const resourceMatch = hasResources && (
    hold.targetResources!.includes(input.resourceId)
    || (input.containerId !== undefined && hold.targetResources!.includes(input.containerId))
  );
  // Fail-closed when both user and resource targets are listed on a hold: matching either protects the item.
  return userMatch || resourceMatch;
}

function ruleMatches(rule: RetentionRule, input: RetentionCheckInput): boolean {
  if (!rule.enabled) return false;
  if (rule.app !== "all" && rule.app !== input.app) return false;
  if (!rule.scope) return true;
  return rule.scope === input.scope || rule.scope === input.containerId || rule.scope === input.resourceId;
}

export function createRetentionService(options: RetentionServiceOptions): RetentionPort {
  const { repository, events, audit } = options;
  const now = options.now ?? Date.now;

  return {
    async canDeleteByPolicy(ctx, input) {
      const resourceId = input.resourceId.trim();
      if (!resourceId) {
        throw new WorkspaceError("invalid_input", "A resource id is required to check retention policy.");
      }
      const asOf = input.asOf ?? now();
      if (typeof asOf !== "number" || !Number.isFinite(asOf) || asOf < 0) {
        throw new WorkspaceError("invalid_input", "Evaluation timestamp asOf must be a finite non-negative number.");
      }
      if (input.createdAt !== undefined && (typeof input.createdAt !== "number" || !Number.isFinite(input.createdAt) || input.createdAt < 0)) {
        throw new WorkspaceError("invalid_input", "Resource timestamp createdAt must be a finite non-negative number.");
      }
      const containerId = normalizeRetentionScope(input.containerId);
      const scope = normalizeRetentionScope(input.scope);
      const userIds = normalizeTargetList(input.userIds);
      const normalizedInput: RetentionCheckInput = {
        app: input.app,
        resourceId,
        ...(containerId !== undefined ? { containerId } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(userIds !== undefined ? { userIds } : {}),
        ...(input.createdAt !== undefined ? { createdAt: input.createdAt } : {}),
        asOf,
      };

      // 1. Active legal holds are checked first and ALWAYS override every retention rule (RET-003).
      const activeHolds = await repository.listHolds(ctx.workspace, { state: "active" });
      const matchingHolds = activeHolds
        .filter((hold) => holdMatches(hold, normalizedInput))
        .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
      if (matchingHolds.length > 0) {
        const hold = matchingHolds[0];
        return {
          allowed: false,
          blockedBy: "hold",
          holdId: hold.id,
          reason: `Blocked by active legal hold "${hold.name}": ${hold.reason}`,
        };
      }

      // 2. Active retention rules are checked next.
      const enabledRules = await repository.listRules(ctx.workspace, { enabled: true });
      const matchingRules = enabledRules.filter((rule) => ruleMatches(rule, normalizedInput));
      const ageMs = normalizedInput.createdAt !== undefined ? Math.max(0, asOf - normalizedInput.createdAt) : undefined;

      // 2a. `keep` rules always protect items against policy deletion until their minimum retention period elapses.
      const keepRules = matchingRules
        .filter((rule) => rule.action === "keep")
        .sort((left, right) => {
          const leftDays = left.retentionDays === 0 ? Number.POSITIVE_INFINITY : left.retentionDays;
          const rightDays = right.retentionDays === 0 ? Number.POSITIVE_INFINITY : right.retentionDays;
          return rightDays - leftDays || left.id.localeCompare(right.id);
        });
      for (const rule of keepRules) {
        if (rule.retentionDays === 0) {
          return {
            allowed: false,
            blockedBy: "rule",
            ruleId: rule.id,
            reason: `Blocked by retention rule "${rule.name}": keep indefinitely.`,
          };
        }
        if (ageMs === undefined) {
          return {
            allowed: false,
            blockedBy: "rule",
            ruleId: rule.id,
            reason: `Blocked by retention rule "${rule.name}": cannot verify resource age against ${rule.retentionDays}-day keep period.`,
          };
        }
        if (ageMs < rule.retentionDays * DAY_MS) {
          return {
            allowed: false,
            blockedBy: "rule",
            ruleId: rule.id,
            reason: `Blocked by retention rule "${rule.name}": must keep for ${rule.retentionDays} days.`,
          };
        }
      }

      // 2b. `expire` rules: app-specific rules take precedence over `all`, and scoped rules over unscoped.
      const expireRules = matchingRules.filter((rule) => rule.action === "expire");
      if (expireRules.length > 0) {
        const appSpecific = expireRules.filter((rule) => rule.app === normalizedInput.app);
        const byApp = appSpecific.length > 0 ? appSpecific : expireRules;
        const scoped = byApp.filter((rule) => Boolean(rule.scope));
        const candidates = (scoped.length > 0 ? scoped : byApp)
          .sort((left, right) => right.retentionDays - left.retentionDays || left.id.localeCompare(right.id));
        const governing = candidates[0];
        if (ageMs === undefined) {
          return {
            allowed: false,
            blockedBy: "rule",
            ruleId: governing.id,
            reason: `Blocked by retention rule "${governing.name}": cannot verify resource age against ${governing.retentionDays}-day expiry period.`,
          };
        }
        if (ageMs < governing.retentionDays * DAY_MS) {
          return {
            allowed: false,
            blockedBy: "rule",
            ruleId: governing.id,
            reason: `Blocked by retention rule "${governing.name}": resource has not reached ${governing.retentionDays}-day retention period.`,
          };
        }
        return {
          allowed: true,
          blockedBy: null,
          ruleId: governing.id,
          reason: `Allowed by retention rule "${governing.name}" (${governing.retentionDays} days).`,
        };
      }

      return {
        allowed: true,
        blockedBy: null,
        reason: "No active legal hold or retention rule blocks policy deletion.",
      };
    },

    async recordPolicyDeletion(ctx, input) {
      const resourceId = input.resourceId.trim();
      const resourceType = input.resourceType.trim();
      if (!resourceId || !resourceType) {
        throw new WorkspaceError("invalid_input", "Policy deletion records require both resourceType and resourceId.");
      }
      const count = input.count ?? 1;
      if (!Number.isInteger(count) || count < 1) {
        throw new WorkspaceError("invalid_input", "Policy deletion count must be a positive whole number.");
      }
      const reason = input.reason?.trim() || undefined;
      await events?.publish(ctx, retentionEvents.deleted.type, {
        app: input.app,
        resourceType,
        resourceId,
        ...(input.ruleId ? { ruleId: input.ruleId } : {}),
        ...(reason ? { reason } : {}),
        count,
      }, { subject: resourceId });
      await audit?.add({
        id: randomUUID(),
        workspace: ctx.workspace,
        at: now(),
        actor: ctx.actor,
        channel: ctx.channel,
        capability: retentionEvents.deleted.type,
        outcome: "done",
        requestId: ctx.requestId,
        ...(ctx.correlationId ? { correlationId: ctx.correlationId } : {}),
        ...(ctx.operationId ? { operationId: ctx.operationId } : {}),
        ...(ctx.delegation ? { delegation: ctx.delegation } : {}),
        operation: {
          service: input.app,
          resource: { workspace: ctx.workspace, type: resourceType, id: resourceId },
          retention: {
            app: input.app,
            ...(input.ruleId ? { ruleId: input.ruleId } : {}),
            count,
            ...(reason ? { reason } : {}),
          },
          ruleExecution: {
            engine: "retention_rule",
            ruleId: input.ruleId ?? "policy",
            trigger: "retention.policy_delete",
            targetType: resourceType,
            targetId: resourceId,
            action: "delete",
            outcome: "applied",
          },
        },
      });
    },

    async listRules(ctx, filter) {
      return repository.listRules(ctx.workspace, filter);
    },

    async getRule(ctx, id) {
      return repository.getRule(ctx.workspace, id);
    },

    async saveRule(ctx, input) {
      const name = input.name.trim();
      if (!name) throw new WorkspaceError("invalid_input", "A retention rule needs a name.");
      const id = input.id !== undefined ? input.id.trim() : randomUUID();
      if (!RETENTION_ID.test(id)) {
        throw new WorkspaceError("invalid_input", "Retention rule id may contain only letters, digits, hyphens and underscores.");
      }
      if (!Number.isInteger(input.retentionDays) || input.retentionDays < 0 || input.retentionDays > RETENTION_MAX_DAYS) {
        throw new WorkspaceError("invalid_input", `Retention days must be a whole number between 0 and ${RETENTION_MAX_DAYS}.`);
      }
      if (input.action === "expire" && input.retentionDays < 1) {
        throw new WorkspaceError("invalid_input", "An expiry retention rule requires at least 1 day.");
      }
      const timestamp = now();
      const scope = normalizeRetentionScope(input.scope);
      const { rule, created } = await repository.saveRule({
        id,
        workspace: ctx.workspace,
        app: input.app,
        name,
        retentionDays: input.retentionDays,
        action: input.action,
        enabled: input.enabled ?? true,
        ...(scope ? { scope } : {}),
        createdBy: ctx.actor.id,
        createdAt: timestamp,
        updatedBy: ctx.actor.id,
        updatedAt: timestamp,
      });
      await events?.publish(ctx, retentionEvents.ruleChanged.type, {
        id: rule.id,
        app: rule.app,
        action: rule.action,
        retentionDays: rule.retentionDays,
        enabled: rule.enabled,
        change: created ? "created" : "updated",
      }, { subject: rule.id });
      return rule;
    },

    async deleteRule(ctx, id) {
      const deleted = await repository.deleteRule(ctx.workspace, id);
      if (!deleted) throw new WorkspaceError("not_found", "There is no retention rule with that id.");
      await events?.publish(ctx, retentionEvents.ruleChanged.type, {
        id: deleted.id,
        app: deleted.app,
        action: deleted.action,
        retentionDays: deleted.retentionDays,
        enabled: deleted.enabled,
        change: "deleted",
      }, { subject: deleted.id });
      return { deleted: deleted.id };
    },

    async listHolds(ctx, filter) {
      return repository.listHolds(ctx.workspace, filter);
    },

    async getHold(ctx, id) {
      return repository.getHold(ctx.workspace, id);
    },

    async createHold(ctx, input) {
      const name = input.name.trim();
      const reason = input.reason.trim();
      if (!name) throw new WorkspaceError("invalid_input", "A legal hold needs a name.");
      if (!reason) throw new WorkspaceError("invalid_input", "A legal hold requires a reason.");
      const targetUsers = normalizeTargetList(input.targetUsers);
      const targetResources = normalizeTargetList(input.targetResources);
      const hold = await repository.createHold({
        id: randomUUID(),
        workspace: ctx.workspace,
        name,
        app: input.app,
        ...(targetUsers ? { targetUsers } : {}),
        ...(targetResources ? { targetResources } : {}),
        reason,
        state: "active",
        createdBy: ctx.actor.id,
        createdAt: now(),
      });
      await events?.publish(ctx, retentionEvents.holdChanged.type, {
        id: hold.id,
        app: hold.app,
        name: hold.name,
        state: hold.state,
        change: "created",
      }, { subject: hold.id });
      return hold;
    },

    async releaseHold(ctx, id, reason) {
      const existing = await repository.getHold(ctx.workspace, id);
      if (!existing) throw new WorkspaceError("not_found", "There is no legal hold with that id.");
      if (existing.state === "released") return existing;
      const releaseReason = reason?.trim() || undefined;
      const released = await repository.releaseHold(ctx.workspace, id, {
        releasedBy: ctx.actor.id,
        releasedAt: now(),
        ...(releaseReason ? { releaseReason } : {}),
      });
      if (!released) throw new WorkspaceError("not_found", "There is no legal hold with that id.");
      await events?.publish(ctx, retentionEvents.holdChanged.type, {
        id: released.id,
        app: released.app,
        name: released.name,
        state: released.state,
        change: "released",
      }, { subject: released.id });
      return released;
    },
  };
}
