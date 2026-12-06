import type { EventDefinition } from "./event.ts";
import { FILE_RESOURCE_TYPE } from "./files.ts";

/*
 * Drive file approvals (BP55 Step 1, Part B.1): version-bound approval workflows on any Drive file
 * (doc, smartdoc, sheet, slide, base, board, pdf, image, or Office upload), supporting parallel and
 * sequential approver steps, automatic reset on edit, automatic locking on approval, audited unlock
 * by editors, and immutable approval history attached to each approved version.
 */

export const FILE_APPROVAL_MODES = ["parallel", "sequential"] as const;
export type FileApprovalMode = (typeof FILE_APPROVAL_MODES)[number];

export const FILE_APPROVAL_STATUSES = ["pending", "approved", "declined", "cancelled"] as const;
export type FileApprovalStatus = (typeof FILE_APPROVAL_STATUSES)[number];

export const FILE_APPROVAL_STEP_DECISIONS = ["pending", "approved", "declined", "reset", "cancelled"] as const;
export type FileApprovalStepDecision = (typeof FILE_APPROVAL_STEP_DECISIONS)[number];

export const FILE_APPROVAL_TARGET_KINDS = ["user", "group", "manager", "department_head", "role", "external"] as const;
export type FileApprovalTargetKind = (typeof FILE_APPROVAL_TARGET_KINDS)[number];

export const FILE_LOCK_REASONS = ["pending_approval", "approved", "manual"] as const;
export type FileLockReason = (typeof FILE_LOCK_REASONS)[number];

export const FILE_APPROVAL_HISTORY_KINDS = [
  "requested",
  "approved_step",
  "declined_step",
  "reset_on_edit",
  "completed",
  "cancelled",
  "locked",
  "unlocked",
] as const;
export type FileApprovalHistoryKind = (typeof FILE_APPROVAL_HISTORY_KINDS)[number];

/** Approver target descriptor when creating a file approval request. */
export type FileApprovalTarget =
  | { kind: "user"; userId: string }
  | { kind: "group"; groupId: string; requireAll?: boolean }
  | { kind: "manager"; level?: number }
  | { kind: "department_head"; departmentId?: string; requireAll?: boolean }
  | { kind: "role"; roleId: string; departmentId?: string; requireAll?: boolean }
  | { kind: "external"; email: string; name?: string };

/** Lightweight lock summary attached to a Drive FileView when a file is currently locked. */
export interface FileLockSummary {
  locked: boolean;
  lockReason?: FileLockReason;
  lockedBy?: string;
  lockedByName?: string;
  lockedAt?: number;
  lockedForApprovalId?: string;
  note?: string;
}

/** Full lock state of a Drive file including the most recent audited unlock metadata. */
export interface FileLockState extends FileLockSummary {
  fileId: string;
  unlockedBy?: string;
  unlockedByName?: string;
  unlockedAt?: number;
  unlockReason?: string;
}

/** One individual member's decision within a multi-user step (e.g. group with requireAll). */
export interface FileApprovalMemberDecision {
  userId: string;
  name?: string;
  decision: "approved" | "declined";
  comment?: string;
  decidedAt: number;
}

/** One resolved approver step in a file approval request. */
export interface FileApprovalStepView {
  id: string;
  approvalId: string;
  stepOrder: number;
  targetKind: FileApprovalTargetKind;
  targetId?: string;
  targetLabel?: string;
  requireAll: boolean;
  resolvedUserIds: string[];
  resolvedUsers?: { id: string; name: string; email?: string }[];
  decision: FileApprovalStepDecision;
  comment?: string;
  decidedBy?: string;
  decidedByName?: string;
  decidedAt?: number;
  requestId?: string;
  memberDecisions?: FileApprovalMemberDecision[];
}

/** One file approval request with its steps and bound version metadata. */
export interface FileApprovalView {
  id: string;
  workspace: string;
  fileId: string;
  fileName?: string;
  fileKind?: string;
  status: FileApprovalStatus;
  mode: FileApprovalMode;
  versionNumber: number;
  versionId: string;
  contentRevision: number;
  contentHash?: string;
  requestedBy: string;
  requestedByName?: string;
  message?: string;
  dueAt?: number;
  lockOnRequest: boolean;
  requestId?: string;
  link?: string;
  resetCount: number;
  approvalSummary?: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  steps: FileApprovalStepView[];
  /** Whether the current caller may decide an active step right now. */
  canDecide?: boolean;
  /** Step ids the current caller may decide right now. */
  actionableStepIds?: string[];
  /** Whether the current caller may cancel this request. */
  canCancel?: boolean;
}

/** Immutable approval stamp attached to a specific file version in file details and version history. */
export interface FileVersionApprovalStamp {
  approvalId: string;
  versionNumber: number;
  status: FileApprovalStatus;
  mode: FileApprovalMode;
  approverIds: string[];
  approverNames: string[];
  approvedAt: number;
  requestedBy: string;
  requestedByName?: string;
  message?: string;
  summary: string;
}

/** One recorded version of a Drive file with any permanent approval stamps bound to that version. */
export interface FileVersionEntry {
  id: string;
  fileId: string;
  versionNumber: number;
  contentRevision: number;
  contentHash?: string;
  size?: number;
  createdBy: string;
  createdByName?: string;
  createdAt: number;
  note?: string;
  approvals: FileVersionApprovalStamp[];
}

/** Immutable audit trail entry for file approvals and locks. */
export interface FileApprovalHistoryEntry {
  id: string;
  approvalId?: string;
  fileId: string;
  versionNumber: number;
  eventKind: FileApprovalHistoryKind;
  actorId: string;
  actorName?: string;
  detail?: Record<string, unknown>;
  createdAt: number;
}

/** Full version history, lock state, active/completed approvals and history for one Drive file. */
export interface FileVersionsAndApprovals {
  fileId: string;
  fileName: string;
  fileKind: string;
  currentVersion: number;
  lock: FileLockState;
  versions: FileVersionEntry[];
  approvals: FileApprovalView[];
  history: FileApprovalHistoryEntry[];
}

/** Effective file approval policy for the caller's organization, department and groups. */
export interface DriveApprovalPolicy {
  requestAllowed: boolean;
  allowExternalApprovers: boolean;
  requestReason?: string;
  externalReason?: string;
}

/** Formats the immutable per-version stamp: "Approved by <names> on <YYYY-MM-DD>, version <N>". */
export function formatApprovalSummary(approverNames: readonly string[], approvedAt: number, versionNumber: number): string {
  const names = approverNames.map((name) => name.trim()).filter(Boolean);
  const who = names.length ? names.join(", ") : "Approver";
  const date = new Date(approvedAt).toISOString().slice(0, 10);
  return `Approved by ${who} on ${date}, version ${versionNumber}`;
}

/** Human-readable refusal message when an edit/mutation hits a locked file. */
export function fileLockRefusalMessage(lock: Pick<FileLockSummary, "lockReason">): string {
  if (lock.lockReason === "approved") {
    return "This file is locked after approval. An editor must unlock it before making changes.";
  }
  if (lock.lockReason === "pending_approval") {
    return "This file is locked for approval. Wait for approval or unlock it before making changes.";
  }
  return "This file is locked. An editor must unlock it before making changes.";
}

/** Six declared outbox events for Drive file approvals and locking (BP55 Step 1, Part C.5). */
export const driveApprovalEvents = {
  requested: {
    type: "drive.approval.requested",
    version: 1,
    resource: FILE_RESOURCE_TYPE,
    description: "A file approval request was created on a Drive file for a specific version, naming the mode, version number, requester and resolved approvers.",
    data: {
      type: "object",
      required: ["approvalId", "fileId", "fileKind", "mode", "versionNumber", "requestedBy", "lockOnRequest", "approverIds"],
      properties: {
        approvalId: { type: "string", description: "Unique identifier of the file approval request." },
        fileId: { type: "string", description: "Drive file identifier." },
        fileKind: { type: "string", description: "Drive file kind (doc, sheet, slide, base, pdf, upload, etc.)." },
        mode: { enum: [...FILE_APPROVAL_MODES], description: "Approval ordering mode: parallel or sequential." },
        versionNumber: { type: "integer", description: "File version number bound when the request started." },
        requestedBy: { type: "string", description: "User id of the person who requested approval." },
        lockOnRequest: { type: "boolean", description: "Whether the file was locked immediately while under review." },
        approverIds: { type: "array", items: { type: "string" }, description: "Resolved user ids or external identifiers assigned as approvers." },
      },
    },
  },
  decided: {
    type: "drive.approval.decided",
    version: 1,
    resource: FILE_RESOURCE_TYPE,
    description: "An assigned approver approved or declined a step on a Drive file approval request.",
    data: {
      type: "object",
      required: ["approvalId", "fileId", "stepId", "stepOrder", "versionNumber", "decision", "decidedBy"],
      properties: {
        approvalId: { type: "string", description: "Identifier of the file approval request." },
        fileId: { type: "string", description: "Drive file identifier." },
        stepId: { type: "string", description: "Identifier of the decided approval step." },
        stepOrder: { type: "integer", description: "Zero-based order of the decided step." },
        versionNumber: { type: "integer", description: "File version number that was decided." },
        decision: { enum: ["approved", "declined"], description: "Approver decision on this step." },
        decidedBy: { type: "string", description: "User id of the approver who made the decision." },
        comment: { type: "string", description: "Optional reviewer comment." },
      },
    },
  },
  completed: {
    type: "drive.approval.completed",
    version: 1,
    resource: FILE_RESOURCE_TYPE,
    description: "A Drive file approval request reached a final status (approved, declined or cancelled), recording the approved version and lock outcome.",
    data: {
      type: "object",
      required: ["approvalId", "fileId", "versionNumber", "status", "approverIds", "locked"],
      properties: {
        approvalId: { type: "string", description: "Identifier of the completed file approval request." },
        fileId: { type: "string", description: "Drive file identifier." },
        versionNumber: { type: "integer", description: "File version number covered by this approval." },
        status: { enum: ["approved", "declined", "cancelled"], description: "Final status of the approval request." },
        approverIds: { type: "array", items: { type: "string" }, description: "User ids of approvers who approved this version." },
        summary: { type: "string", description: "Permanent approval stamp attached to the approved version when approved." },
        locked: { type: "boolean", description: "Whether the file is locked as a result of approval completion." },
      },
    },
  },
  reset: {
    type: "drive.approval.reset",
    version: 1,
    resource: FILE_RESOURCE_TYPE,
    description: "An edit during an active Drive file approval reset all prior approvals on that request and bound it to the new file version.",
    data: {
      type: "object",
      required: ["approvalId", "fileId", "previousVersionNumber", "versionNumber", "resetCount", "resetBy", "previouslyApprovedBy"],
      properties: {
        approvalId: { type: "string", description: "Identifier of the reset file approval request." },
        fileId: { type: "string", description: "Drive file identifier." },
        previousVersionNumber: { type: "integer", description: "Version number before the edit." },
        versionNumber: { type: "integer", description: "New file version number bound after reset." },
        resetCount: { type: "integer", description: "Cumulative number of resets on this request." },
        resetBy: { type: "string", description: "User id whose edit triggered the reset." },
        previouslyApprovedBy: { type: "array", items: { type: "string" }, description: "User ids whose approvals were reset by the edit." },
      },
    },
  },
  fileLocked: {
    type: "drive.file.locked",
    version: 1,
    resource: FILE_RESOURCE_TYPE,
    description: "A Drive file was locked against edits, renames, moves and deletions due to an approval request, completed approval, or explicit lock.",
    data: {
      type: "object",
      required: ["fileId", "lockedBy", "reason", "approvalId"],
      properties: {
        fileId: { type: "string", description: "Drive file identifier." },
        lockedBy: { type: "string", description: "User id who locked the file or completed the approval." },
        reason: { enum: [...FILE_LOCK_REASONS], description: "Why the file was locked: pending_approval, approved, or manual." },
        approvalId: { type: ["string", "null"], description: "Associated file approval id, or null for a manual lock." },
      },
    },
  },
  fileUnlocked: {
    type: "drive.file.unlocked",
    version: 1,
    resource: FILE_RESOURCE_TYPE,
    description: "An editor unlocked a locked Drive file with an audited record, allowing subsequent edits that create a new version.",
    data: {
      type: "object",
      required: ["fileId", "unlockedBy", "reason", "previousApprovalId"],
      properties: {
        fileId: { type: "string", description: "Drive file identifier." },
        unlockedBy: { type: "string", description: "User id of the editor who unlocked the file." },
        reason: { type: ["string", "null"], description: "Optional unlock reason recorded in the audit log." },
        previousApprovalId: { type: ["string", "null"], description: "Approval id that previously held the lock, if any." },
      },
    },
  },
} as const satisfies Record<string, EventDefinition>;
