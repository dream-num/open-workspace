import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import {
  adminStorageCapabilities as definitions,
  type SetStorageLimitsInput,
} from "@open-workspace/core/storage-quota";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { StorageQuotaPort } from "@open-workspace/server-core/storage-quota";

/*
 * Admin capabilities over STORAGE_QUOTA_PORT (BP26; STG-001 to STG-005).
 * Every capability enforces organization administrator authorization (403 for non-admins) and strict
 * organization scoping via context.workspace.
 */

function requireAdmin(context: ExecutionContext): void {
  if (administers(context.role) || context.scopes.includes("admin")) return;
  throw new WorkspaceError("forbidden", "Only the organization's administrators may inspect or configure pooled storage and quotas.");
}

function checkExpectedWorkspace(context: ExecutionContext, expectedWorkspace?: string): void {
  if (expectedWorkspace !== undefined && expectedWorkspace !== context.workspace) {
    throw new WorkspaceError("conflict", "The active organization changed. Reload the page before changing storage limits.");
  }
}

export function storageAdminCapabilities(storageQuota?: StorageQuotaPort): Capability[] {
  if (!storageQuota) return [];

  return [
    {
      definition: definitions.overview,
      async run(_input: Record<string, never>, context) {
        requireAdmin(context);
        return storageQuota.overview(context);
      },
    },
    {
      definition: definitions.limitsGet,
      async run(_input: Record<string, never>, context) {
        requireAdmin(context);
        return storageQuota.getLimits(context.workspace);
      },
    },
    {
      definition: definitions.limitsSet,
      async run(input: SetStorageLimitsInput, context) {
        requireAdmin(context);
        checkExpectedWorkspace(context, input.expectedWorkspace);
        return storageQuota.setLimits(context, input);
      },
    },
    {
      definition: definitions.usersList,
      async run(input: { limit?: number; query?: string }, context) {
        requireAdmin(context);
        return storageQuota.listUsers(context, input);
      },
    },
    {
      definition: definitions.drivesList,
      async run(input: { limit?: number; query?: string }, context) {
        requireAdmin(context);
        return storageQuota.listDrives(context, input);
      },
    },
  ];
}
