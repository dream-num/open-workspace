import type { ExecutionContext } from "@open-workspace/core/context";
import type { FileApprovalStatus, FileApprovalView, FileVersionsAndApprovals } from "@open-workspace/core/drive-approvals";
import { token } from "./module.ts";

/*
 * Cross-module port for Drive file approvals (BP55 Step 1).
 *
 * Exposes read/query/decision operations for file approvals so the Wave 2 approvals hub
 * (`modules/approvals`) can list and decide Drive file approvals without importing `modules/drive`,
 * and lets Wave 2 organization roles (`modules/organization` BP57B) plug in a role-holder resolver.
 */

export interface ApprovalRoleResolver {
  /** Resolves the workspace user ids currently holding `roleId` for `departmentId` (or root default). */
  resolveRoleHolders(workspace: string, roleId: string, departmentId?: string): Promise<{ label?: string; userIds: string[] }>;
}

export interface DriveApprovalsPort {
  /** Lists file approval requests visible to the caller. */
  list(
    context: ExecutionContext,
    filter?: { fileId?: string; status?: FileApprovalStatus; role?: "all" | "requested" | "awaiting" | "decided"; limit?: number },
  ): Promise<FileApprovalView[]>;
  /** Reads a single file approval request visible to the caller. */
  get(context: ExecutionContext, id: string): Promise<FileApprovalView>;
  /** Records an approver's decision on an active step of a file approval request. */
  decide(
    context: ExecutionContext,
    input: { id: string; decision: "approved" | "declined"; comment?: string; stepId?: string; expectedVersion?: number },
  ): Promise<FileApprovalView>;
  /** Cancels a pending file approval request on behalf of the requester or file manager. */
  cancel(context: ExecutionContext, id: string, reason?: string): Promise<FileApprovalView>;
  /** Lists a file's version history and approval stamps visible to the caller (ADR 0117). */
  versions?(context: ExecutionContext, fileId: string): Promise<FileVersionsAndApprovals>;
  /** Registers a resolver for `role` approver targets (used by Wave 2 organization roles, BP57B). */
  registerRoleResolver(resolver: ApprovalRoleResolver): void;
}

export const DRIVE_APPROVALS_PORT = token<DriveApprovalsPort>(
  "drive.approvals-port",
  "Drive file approval queries and decisions for cross-module hubs",
);
