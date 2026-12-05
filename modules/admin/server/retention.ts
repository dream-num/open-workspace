import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import {
  retentionCapabilities as definitions,
  type LegalHoldState, type RetentionAction, type RetentionApp, type RetentionCheckInput,
} from "@open-workspace/core/retention";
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
        return retention.saveRule(context, input);
      },
    },
    {
      definition: definitions.ruleDelete,
      async run(input: { id: string; expectedWorkspace?: string }, context) {
        requireAdmin(context);
        checkExpectedWorkspace(context, input.expectedWorkspace);
        return retention.deleteRule(context, input.id);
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
        return retention.createHold(context, input);
      },
    },
    {
      definition: definitions.holdRelease,
      async run(input: { id: string; reason?: string; expectedWorkspace?: string }, context) {
        requireAdmin(context);
        checkExpectedWorkspace(context, input.expectedWorkspace);
        return retention.releaseHold(context, input.id, input.reason);
      },
    },
    {
      definition: definitions.check,
      async run(input, context) {
        requireAdmin(context);
        return retention.canDeleteByPolicy(context, input as unknown as RetentionCheckInput);
      },
    },
  ];
}
