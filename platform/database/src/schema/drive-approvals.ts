import type {
  FileApprovalHistoryKind,
  FileApprovalMemberDecision,
  FileApprovalMode,
  FileApprovalStatus,
  FileApprovalStepDecision,
  FileApprovalTargetKind,
  FileLockReason,
} from "@open-workspace/core/drive-approvals";
import type {
  StoredFileApproval,
  StoredFileApprovalHistory,
  StoredFileApprovalStep,
  StoredFileLock,
  StoredFileVersion,
} from "@open-workspace/drive-server/repository";
import type { Migration } from "./migration.ts";

/*
 * BP55 Step 1 — Drive file approvals (Part B.1, migration 600):
 * - drive_file_versions: immutable version history records bound to content revisions and hashes
 * - drive_file_locks: per-file lock state (pending_approval, approved, manual) + last audited unlock metadata
 * - drive_file_approvals: file approval requests bound to exact file versions with reset tracking
 * - drive_file_approval_steps: ordered/parallel approver targets, resolved users, decisions & AP3 links
 * - drive_file_approval_history: immutable audit trail of requests, decisions, resets, locks and unlocks
 *
 * Every table declares `REFERENCES workspaces (id) ON DELETE CASCADE` directly (in addition to
 * `files` / `drive_file_approvals` foreign keys) so workspace deletion cascades transitively.
 */

const tables = (big: "INTEGER" | "BIGINT") => `
  CREATE TABLE drive_file_versions (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    version_number INTEGER NOT NULL,
    content_revision ${big} NOT NULL,
    content_hash TEXT,
    size ${big},
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    note TEXT,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, file_id, version_number),
    FOREIGN KEY (workspace_id, file_id) REFERENCES files (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX drive_file_versions_file ON drive_file_versions (workspace_id, file_id, version_number);

  CREATE TABLE drive_file_locks (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    file_id TEXT NOT NULL,
    locked INTEGER NOT NULL CHECK (locked IN (0, 1)),
    locked_by TEXT,
    locked_at ${big},
    lock_reason TEXT CHECK (lock_reason IN ('pending_approval', 'approved', 'manual')),
    locked_for_approval_id TEXT,
    note TEXT,
    unlocked_by TEXT,
    unlocked_at ${big},
    unlock_reason TEXT,
    PRIMARY KEY (workspace_id, file_id),
    FOREIGN KEY (workspace_id, file_id) REFERENCES files (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX drive_file_locks_locked ON drive_file_locks (workspace_id, locked);

  CREATE TABLE drive_file_approvals (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'declined', 'cancelled')),
    mode TEXT NOT NULL CHECK (mode IN ('parallel', 'sequential')),
    version_number INTEGER NOT NULL,
    version_id TEXT NOT NULL,
    content_revision ${big} NOT NULL,
    content_hash TEXT,
    requested_by TEXT NOT NULL,
    message TEXT,
    due_at ${big},
    lock_on_request INTEGER NOT NULL DEFAULT 0 CHECK (lock_on_request IN (0, 1)),
    request_id TEXT,
    reset_count INTEGER NOT NULL DEFAULT 0,
    approval_summary TEXT,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    completed_at ${big},
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, file_id) REFERENCES files (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX drive_file_approvals_file ON drive_file_approvals (workspace_id, file_id, created_at);
  CREATE INDEX drive_file_approvals_status ON drive_file_approvals (workspace_id, status, updated_at);
  CREATE INDEX drive_file_approvals_request ON drive_file_approvals (workspace_id, request_id);

  CREATE TABLE drive_file_approval_steps (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    approval_id TEXT NOT NULL,
    step_order INTEGER NOT NULL,
    target_kind TEXT NOT NULL CHECK (target_kind IN ('user', 'group', 'manager', 'department_head', 'role', 'external')),
    target_id TEXT,
    target_label TEXT,
    require_all INTEGER NOT NULL DEFAULT 0 CHECK (require_all IN (0, 1)),
    resolved_users_json TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('pending', 'approved', 'declined', 'reset', 'cancelled')),
    comment TEXT,
    decided_by TEXT,
    decided_at ${big},
    request_id TEXT,
    member_decisions_json TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, approval_id, step_order),
    FOREIGN KEY (workspace_id, approval_id) REFERENCES drive_file_approvals (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX drive_file_approval_steps_approval ON drive_file_approval_steps (workspace_id, approval_id, step_order);
  CREATE INDEX drive_file_approval_steps_request ON drive_file_approval_steps (workspace_id, request_id);

  CREATE TABLE drive_file_approval_history (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    approval_id TEXT,
    file_id TEXT NOT NULL,
    version_number INTEGER NOT NULL,
    event_kind TEXT NOT NULL CHECK (event_kind IN ('requested', 'approved_step', 'declined_step', 'reset_on_edit', 'completed', 'cancelled', 'locked', 'unlocked')),
    actor_id TEXT NOT NULL,
    detail_json TEXT,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, file_id) REFERENCES files (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX drive_file_approval_history_file ON drive_file_approval_history (workspace_id, file_id, created_at);
  CREATE INDEX drive_file_approval_history_approval ON drive_file_approval_history (workspace_id, approval_id, created_at);
`;

export const driveApprovalsMigration: Migration = {
  id: 600,
  name: "drive file approvals, versions, locks and immutable history (BP55 step 1)",
  sqlite: tables("INTEGER"),
  postgres: tables("BIGINT"),
};

export const driveApprovalsTables = [
  "drive_file_versions",
  "drive_file_locks",
  "drive_file_approvals",
  "drive_file_approval_steps",
  "drive_file_approval_history",
] as const;

/* ---- Row mappers ---- */

export interface FileVersionRow {
  workspace_id: string;
  id: string;
  file_id: string;
  version_number: number | string;
  content_revision: number | string;
  content_hash: string | null;
  size: number | string | null;
  created_by: string;
  created_at: number | string;
  note: string | null;
}

export const fileVersionColumns = [
  "workspace_id", "id", "file_id", "version_number", "content_revision",
  "content_hash", "size", "created_by", "created_at", "note",
] as const;

export const fileVersionValues = (workspace: string, v: StoredFileVersion) => [
  workspace, v.id, v.fileId, v.versionNumber, v.contentRevision,
  v.contentHash ?? null, v.size ?? null, v.createdBy, v.createdAt, v.note ?? null,
];

export const fileVersionFromRow = (row: FileVersionRow): StoredFileVersion => ({
  id: row.id,
  fileId: row.file_id,
  versionNumber: Number(row.version_number),
  contentRevision: Number(row.content_revision),
  ...(row.content_hash !== null ? { contentHash: row.content_hash } : {}),
  ...(row.size !== null ? { size: Number(row.size) } : {}),
  createdBy: row.created_by,
  createdAt: Number(row.created_at),
  ...(row.note !== null ? { note: row.note } : {}),
});

export interface FileLockRow {
  workspace_id: string;
  file_id: string;
  locked: number | string;
  locked_by: string | null;
  locked_at: number | string | null;
  lock_reason: string | null;
  locked_for_approval_id: string | null;
  note: string | null;
  unlocked_by: string | null;
  unlocked_at: number | string | null;
  unlock_reason: string | null;
}

export const fileLockColumns = [
  "workspace_id", "file_id", "locked", "locked_by", "locked_at", "lock_reason",
  "locked_for_approval_id", "note", "unlocked_by", "unlocked_at", "unlock_reason",
] as const;

export const fileLockValues = (workspace: string, lock: StoredFileLock) => [
  workspace, lock.fileId, lock.locked ? 1 : 0,
  lock.lockedBy ?? null, lock.lockedAt ?? null, lock.lockReason ?? null,
  lock.lockedForApprovalId ?? null, lock.note ?? null,
  lock.unlockedBy ?? null, lock.unlockedAt ?? null, lock.unlockReason ?? null,
];

export const fileLockFromRow = (row: FileLockRow): StoredFileLock => ({
  fileId: row.file_id,
  locked: Number(row.locked) === 1,
  ...(row.locked_by !== null ? { lockedBy: row.locked_by } : {}),
  ...(row.locked_at !== null ? { lockedAt: Number(row.locked_at) } : {}),
  ...(row.lock_reason !== null ? { lockReason: row.lock_reason as FileLockReason } : {}),
  ...(row.locked_for_approval_id !== null ? { lockedForApprovalId: row.locked_for_approval_id } : {}),
  ...(row.note !== null ? { note: row.note } : {}),
  ...(row.unlocked_by !== null ? { unlockedBy: row.unlocked_by } : {}),
  ...(row.unlocked_at !== null ? { unlockedAt: Number(row.unlocked_at) } : {}),
  ...(row.unlock_reason !== null ? { unlockReason: row.unlock_reason } : {}),
});

export interface FileApprovalRow {
  workspace_id: string;
  id: string;
  file_id: string;
  status: string;
  mode: string;
  version_number: number | string;
  version_id: string;
  content_revision: number | string;
  content_hash: string | null;
  requested_by: string;
  message: string | null;
  due_at: number | string | null;
  lock_on_request: number | string;
  request_id: string | null;
  reset_count: number | string;
  approval_summary: string | null;
  created_at: number | string;
  updated_at: number | string;
  completed_at: number | string | null;
}

export const fileApprovalColumns = [
  "workspace_id", "id", "file_id", "status", "mode", "version_number", "version_id",
  "content_revision", "content_hash", "requested_by", "message", "due_at", "lock_on_request",
  "request_id", "reset_count", "approval_summary", "created_at", "updated_at", "completed_at",
] as const;

export const fileApprovalValues = (workspace: string, a: StoredFileApproval) => [
  workspace, a.id, a.fileId, a.status, a.mode, a.versionNumber, a.versionId,
  a.contentRevision, a.contentHash ?? null, a.requestedBy, a.message ?? null, a.dueAt ?? null,
  a.lockOnRequest ? 1 : 0, a.requestId ?? null, a.resetCount, a.approvalSummary ?? null,
  a.createdAt, a.updatedAt, a.completedAt ?? null,
];

export const fileApprovalFromRow = (row: FileApprovalRow): StoredFileApproval => ({
  id: row.id,
  fileId: row.file_id,
  status: row.status as FileApprovalStatus,
  mode: row.mode as FileApprovalMode,
  versionNumber: Number(row.version_number),
  versionId: row.version_id,
  contentRevision: Number(row.content_revision),
  ...(row.content_hash !== null ? { contentHash: row.content_hash } : {}),
  requestedBy: row.requested_by,
  ...(row.message !== null ? { message: row.message } : {}),
  ...(row.due_at !== null ? { dueAt: Number(row.due_at) } : {}),
  lockOnRequest: Number(row.lock_on_request) === 1,
  ...(row.request_id !== null ? { requestId: row.request_id } : {}),
  resetCount: Number(row.reset_count),
  ...(row.approval_summary !== null ? { approvalSummary: row.approval_summary } : {}),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
  ...(row.completed_at !== null ? { completedAt: Number(row.completed_at) } : {}),
});

export interface FileApprovalStepRow {
  workspace_id: string;
  id: string;
  approval_id: string;
  step_order: number | string;
  target_kind: string;
  target_id: string | null;
  target_label: string | null;
  require_all: number | string;
  resolved_users_json: string;
  decision: string;
  comment: string | null;
  decided_by: string | null;
  decided_at: number | string | null;
  request_id: string | null;
  member_decisions_json: string;
}

export const fileApprovalStepColumns = [
  "workspace_id", "id", "approval_id", "step_order", "target_kind", "target_id", "target_label",
  "require_all", "resolved_users_json", "decision", "comment", "decided_by", "decided_at",
  "request_id", "member_decisions_json",
] as const;

export const fileApprovalStepValues = (workspace: string, s: StoredFileApprovalStep) => [
  workspace, s.id, s.approvalId, s.stepOrder, s.targetKind, s.targetId ?? null, s.targetLabel ?? null,
  s.requireAll ? 1 : 0, JSON.stringify(s.resolvedUserIds), s.decision, s.comment ?? null,
  s.decidedBy ?? null, s.decidedAt ?? null, s.requestId ?? null, JSON.stringify(s.memberDecisions ?? []),
];

export const fileApprovalStepFromRow = (row: FileApprovalStepRow): StoredFileApprovalStep => ({
  id: row.id,
  approvalId: row.approval_id,
  stepOrder: Number(row.step_order),
  targetKind: row.target_kind as FileApprovalTargetKind,
  ...(row.target_id !== null ? { targetId: row.target_id } : {}),
  ...(row.target_label !== null ? { targetLabel: row.target_label } : {}),
  requireAll: Number(row.require_all) === 1,
  resolvedUserIds: JSON.parse(row.resolved_users_json) as string[],
  decision: row.decision as FileApprovalStepDecision,
  ...(row.comment !== null ? { comment: row.comment } : {}),
  ...(row.decided_by !== null ? { decidedBy: row.decided_by } : {}),
  ...(row.decided_at !== null ? { decidedAt: Number(row.decided_at) } : {}),
  ...(row.request_id !== null ? { requestId: row.request_id } : {}),
  memberDecisions: JSON.parse(row.member_decisions_json || "[]") as FileApprovalMemberDecision[],
});

export interface FileApprovalHistoryRow {
  workspace_id: string;
  id: string;
  approval_id: string | null;
  file_id: string;
  version_number: number | string;
  event_kind: string;
  actor_id: string;
  detail_json: string | null;
  created_at: number | string;
}

export const fileApprovalHistoryColumns = [
  "workspace_id", "id", "approval_id", "file_id", "version_number",
  "event_kind", "actor_id", "detail_json", "created_at",
] as const;

export const fileApprovalHistoryValues = (workspace: string, h: StoredFileApprovalHistory) => [
  workspace, h.id, h.approvalId ?? null, h.fileId, h.versionNumber,
  h.eventKind, h.actorId, h.detail ? JSON.stringify(h.detail) : null, h.createdAt,
];

export const fileApprovalHistoryFromRow = (row: FileApprovalHistoryRow): StoredFileApprovalHistory => ({
  id: row.id,
  ...(row.approval_id !== null ? { approvalId: row.approval_id } : {}),
  fileId: row.file_id,
  versionNumber: Number(row.version_number),
  eventKind: row.event_kind as FileApprovalHistoryKind,
  actorId: row.actor_id,
  ...(row.detail_json !== null ? { detail: JSON.parse(row.detail_json) as Record<string, unknown> } : {}),
  createdAt: Number(row.created_at),
});
