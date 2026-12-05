import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import {
  RETENTION_RESOURCE,
  retentionCapabilities as definitions,
  type LegalHoldState, type RetentionAction, type RetentionApp, type RetentionCheckInput,
} from "@open-workspace/core/retention";
import { noteAudit } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { RetentionPort } from "@open-workspace/server-core/retention";

/*
 * Admin capabilities over RETENTION_PORT (BP21; RET-001 to RET-005).
 * Every capability requires organization administrator privileges (or deployment `admin` scope) and stays strictly
 * scoped to `context.workspace`. Modules never import admin; they inject RETENTION_PORT from server-core directly.
 */

function requireAdmin(context: ExecutionContext): void {
  if (administers(context.role) || context.scopes.includes("admin")) return;
  throw new WorkspaceError("forbidden", "Only the organization's administrators may manage or check retention policies and legal holds.");
}

function checkExpectedWorkspace(context: ExecutionContext, expectedWorkspace?: string): void {
  if (expectedWorkspace !== undefined && expectedWorkspace !== context.workspace) {
    throw new WorkspaceError("conflict", "The active organization changed. Reload the page before changing retention policies.");
  }
}

export function retentionServiceCapabilities(retention?: RetentionPort): Capability[] {
  if (!retention) return [];

  return [
    {
      definition: definitions.ruleList,
      async run(input: { app?: RetentionApp; enabled?: boolean }, context) {
        requireAdmin(context);
        return retention.listRules(context, input);
      },
    },
    {
      definition: definitions.ruleSave,
      async run(input: {
        id?: string; app: RetentionApp; name: string; retentionDays: number; action: RetentionAction;
        enabled?: boolean; scope?: string; expectedWorkspace?: string;
      }, context) {
        requireAdmin(context);
        checkExpectedWorkspace(context, input.expectedWorkspace);
        const saved = await retention.saveRule(context, input);
        noteAudit(context, {
          service: "admin",
          resource: { workspace: context.workspace, type: RETENTION_RESOURCE, id: saved.id },
          ruleExecution: {
            engine: "retention_rule",
            ruleId: saved.id,
            ruleName: saved.name,
            trigger: "admin.policy_update",
            targetType: saved.app,
            targetId: saved.scope ?? saved.app,
            action: saved.action,
            outcome: saved.enabled ? "enabled" : "disabled",
          },
        });
        return saved;
      },
    },
    {
      definition: definitions.ruleDelete,
      async run(input: { id: string; expectedWorkspace?: string }, context) {
        requireAdmin(context);
        checkExpectedWorkspace(context, input.expectedWorkspace);
        const deleted = await retention.deleteRule(context, input.id);
        noteAudit(context, {
          service: "admin",
          resource: { workspace: context.workspace, type: RETENTION_RESOURCE, id: input.id },
          ruleExecution: {
            engine: "retention_rule",
            ruleId: input.id,
            trigger: "admin.policy_update",
            action: "delete_rule",
            outcome: "done",
          },
        });
        return deleted;
      },
    },
    {
      definition: definitions.holdList,
      async run(input: { app?: RetentionApp; state?: LegalHoldState }, context) {
        requireAdmin(context);
        return retention.listHolds(context, input);
      },
    },
    {
      definition: definitions.holdCreate,
      async run(input: {
        name: string; app: RetentionApp; targetUsers?: string[]; targetResources?: string[]; reason: string; expectedWorkspace?: string;
      }, context) {
        requireAdmin(context);
        checkExpectedWorkspace(context, input.expectedWorkspace);
        const hold = await retention.createHold(context, input);
        noteAudit(context, {
          service: "admin",
          resource: { workspace: context.workspace, type: RETENTION_RESOURCE, id: hold.id },
          ruleExecution: {
            engine: "retention_rule",
            ruleId: hold.id,
            ruleName: hold.name,
            trigger: "admin.legal_hold",
            targetType: hold.app,
            targetId: hold.targetResources?.[0] ?? hold.targetUsers?.[0] ?? hold.app,
            action: "create_hold",
            outcome: "active",
          },
        });
        return hold;
      },
    },
    {
      definition: definitions.holdRelease,
      async run(input: { id: string; reason?: string; expectedWorkspace?: string }, context) {
        requireAdmin(context);
        checkExpectedWorkspace(context, input.expectedWorkspace);
        const released = await retention.releaseHold(context, input.id, input.reason);
        noteAudit(context, {
          service: "admin",
          resource: { workspace: context.workspace, type: RETENTION_RESOURCE, id: released.id },
          ruleExecution: {
            engine: "retention_rule",
            ruleId: released.id,
            ruleName: released.name,
            trigger: "admin.legal_hold",
            targetType: released.app,
            action: "release_hold",
            outcome: "released",
          },
        });
        return released;
      },
    },
    {
      definition: definitions.check,
      async run(input, context) {
        requireAdmin(context);
        const checkInput = input as unknown as RetentionCheckInput;
        const decision = await retention.canDeleteByPolicy(context, checkInput);
        noteAudit(context, {
          service: "admin",
          resource: { workspace: context.workspace, type: checkInput.app, id: checkInput.resourceId },
          ruleExecution: {
            engine: "retention_rule",
            ruleId: decision.holdId ?? decision.ruleId ?? "none",
            trigger: "retention.policy_check",
            targetType: checkInput.app,
            targetId: checkInput.resourceId,
            action: decision.blockedBy === "hold" ? "block_by_hold" : decision.blockedBy === "rule" ? "block_by_rule" : "allow",
            outcome: decision.allowed ? "allowed" : "blocked",
          },
        });
        return decision;
      },
    },
  ];
}
