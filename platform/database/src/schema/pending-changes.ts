import type { PendingChangePriority, PendingChangeStatus, PromptInjectionFlagStatus } from "@open-workspace/core/pending-changes";
import type { DirectSecretaryEditRecord, PendingChangeRecord, PromptInjectionFlagRecord } from "@open-workspace/server-core/pending-changes";
import type { Migration } from "./migration.ts";

/*
 * BP60: Part N Unified Pending Changes revising AP5 (migrations 645–648, strictly additive).
 * Every table carries transitive ON DELETE CASCADE from `workspaces(id)`.
 */

const migration645 = (big: string) => `
  CREATE TABLE pending_changes (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    worktree_id TEXT,
    request_id TEXT,
    target_kind TEXT NOT NULL,
    target_id TEXT NOT NULL,
    target_label TEXT,
    summary TEXT NOT NULL,
    priority TEXT NOT NULL CHECK (priority IN ('P0', 'P1', 'P2', 'P3')),
    computed_facts_json TEXT NOT NULL,
    provenance_json TEXT NOT NULL,
    requires_detail_review INTEGER NOT NULL DEFAULT 0,
    require_detail_reasons_json TEXT NOT NULL,
    detail_opened_at ${big},
    comparison_opened_at ${big},
    can_undo INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL CHECK (status IN ('pending', 'changes_requested', 'confirmed', 'discarded', 'expired')),
    shown_snapshot_json TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    decision_label_json TEXT,
    storage_bytes ${big} NOT NULL DEFAULT 0,
    last_synced_at ${big},
    reminded_at ${big},
    discarded_at ${big},
    confirmed_at ${big},
    undone_at ${big},
    undo_payload_json TEXT,
    changes_requested_note TEXT,
    changes_requested_count INTEGER NOT NULL DEFAULT 0,
    edited_before_confirm INTEGER NOT NULL DEFAULT 0,
    conflict_message TEXT,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX pending_changes_owner_status ON pending_changes (workspace_id, owner_user_id, status, updated_at DESC);
  CREATE INDEX pending_changes_worktree ON pending_changes (workspace_id, worktree_id);
  CREATE INDEX pending_changes_request ON pending_changes (workspace_id, request_id);
  CREATE INDEX pending_changes_target ON pending_changes (workspace_id, target_kind, target_id);
`;

const migration646 = (big: string) => `
  CREATE TABLE prompt_injection_flags (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    source_kind TEXT NOT NULL,
    source_id TEXT NOT NULL,
    outside_org INTEGER NOT NULL DEFAULT 1,
    matched_rules_json TEXT NOT NULL,
    excerpt_redacted TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('flagged', 'cleared')),
    flagged_at ${big} NOT NULL,
    cleared_by TEXT,
    cleared_at ${big},
    clear_reason TEXT,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX prompt_injection_flags_source ON prompt_injection_flags (workspace_id, source_kind, source_id);
  CREATE INDEX prompt_injection_flags_status ON prompt_injection_flags (workspace_id, status, flagged_at DESC);
`;

const migration647 = (big: string) => `
  CREATE TABLE office_direct_secretary_edits (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    file_kind TEXT NOT NULL,
    file_name TEXT,
    user_id TEXT NOT NULL,
    agent_id TEXT,
    agent_name TEXT,
    capability TEXT NOT NULL,
    before_revision ${big} NOT NULL,
    after_revision ${big} NOT NULL,
    before_snapshot_json TEXT NOT NULL,
    undone_at ${big},
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX office_direct_secretary_edits_user ON office_direct_secretary_edits (workspace_id, user_id, created_at DESC);
  CREATE INDEX office_direct_secretary_edits_file ON office_direct_secretary_edits (workspace_id, file_id, created_at DESC);
`;

const migration648 = () => `
  ALTER TABLE prompt_injection_flags ADD COLUMN content_hash TEXT NOT NULL DEFAULT '';
`;

export const pendingChangesMigrations: Migration[] = [
  { id: 645, name: "copilot: unified pending changes metadata (BP60 Part N)", sqlite: migration645("INTEGER"), postgres: migration645("BIGINT") },
  { id: 646, name: "copilot: prompt-injection flags for untrusted content sources (BP60 Part N)", sqlite: migration646("INTEGER"), postgres: migration646("BIGINT") },
  { id: 647, name: "office: direct secretary edits with one-step undo snapshots (BP60 Part N)", sqlite: migration647("INTEGER"), postgres: migration647("BIGINT") },
  { id: 648, name: "copilot: content hash digest on prompt-injection flags (BP60 Part N)", sqlite: migration648(), postgres: migration648() },
];

export const pendingChangesTables = [
  "pending_changes",
  "prompt_injection_flags",
  "office_direct_secretary_edits",
] as const;

export interface PendingChangeRow {
  workspace_id: string;
  id: string;
  owner_user_id: string;
  worktree_id: string | null;
  request_id: string | null;
  target_kind: string;
  target_id: string;
  target_label: string | null;
  summary: string;
  priority: string;
  computed_facts_json: string;
  provenance_json: string;
  requires_detail_review: number | string;
  require_detail_reasons_json: string;
  detail_opened_at: number | string | null;
  comparison_opened_at: number | string | null;
  can_undo: number | string;
  status: string;
  shown_snapshot_json: string;
  fingerprint: string;
  decision_label_json: string | null;
  storage_bytes: number | string;
  last_synced_at: number | string | null;
  reminded_at: number | string | null;
  discarded_at: number | string | null;
  confirmed_at: number | string | null;
  undone_at: number | string | null;
  undo_payload_json: string | null;
  changes_requested_note: string | null;
  changes_requested_count: number | string;
  edited_before_confirm: number | string;
  conflict_message: string | null;
  known_at: number | string | null;
  created_at: number | string;
  updated_at: number | string;
}

export const pendingChangeColumns = [
  "workspace_id", "id", "owner_user_id", "worktree_id", "request_id", "target_kind", "target_id", "target_label",
  "summary", "priority", "computed_facts_json", "provenance_json", "requires_detail_review", "require_detail_reasons_json",
  "detail_opened_at", "comparison_opened_at", "can_undo", "status", "shown_snapshot_json", "fingerprint",
  "decision_label_json", "storage_bytes", "last_synced_at", "reminded_at", "discarded_at", "confirmed_at", "undone_at",
  "undo_payload_json", "changes_requested_note", "changes_requested_count", "edited_before_confirm", "conflict_message",
  "known_at", "created_at", "updated_at",
] as const;

export const pendingChangeValues = (r: PendingChangeRecord): unknown[] => [
  r.workspaceId, r.id, r.ownerUserId, r.worktreeId ?? null, r.requestId ?? null, r.targetKind, r.targetId, r.targetLabel ?? null,
  r.summary, r.priority, r.computedFactsJson, r.provenanceJson, r.requiresDetailReview ? 1 : 0, r.requireDetailReasonsJson,
  r.detailOpenedAt ?? null, r.comparisonOpenedAt ?? null, r.canUndo ? 1 : 0, r.status, r.shownSnapshotJson, r.fingerprint,
  r.decisionLabelJson ?? null, r.storageBytes, r.lastSyncedAt ?? null, r.remindedAt ?? null, r.discardedAt ?? null, r.confirmedAt ?? null, r.undoneAt ?? null,
  r.undoPayloadJson ?? null, r.changesRequestedNote ?? null, r.changesRequestedCount, r.editedBeforeConfirm ? 1 : 0, r.conflictMessage ?? null,
  r.knownAt ?? null, r.createdAt, r.updatedAt,
];

export const pendingChangeFromRow = (row: PendingChangeRow): PendingChangeRecord => ({
  workspaceId: row.workspace_id,
  id: row.id,
  ownerUserId: row.owner_user_id,
  ...(row.worktree_id !== null ? { worktreeId: row.worktree_id } : {}),
  ...(row.request_id !== null ? { requestId: row.request_id } : {}),
  targetKind: row.target_kind,
  targetId: row.target_id,
  ...(row.target_label !== null ? { targetLabel: row.target_label } : {}),
  summary: row.summary,
  priority: row.priority as PendingChangePriority,
  computedFactsJson: row.computed_facts_json,
  provenanceJson: row.provenance_json,
  requiresDetailReview: Number(row.requires_detail_review) === 1,
  requireDetailReasonsJson: row.require_detail_reasons_json,
  ...(row.detail_opened_at !== null ? { detailOpenedAt: Number(row.detail_opened_at) } : {}),
  ...(row.comparison_opened_at !== null ? { comparisonOpenedAt: Number(row.comparison_opened_at) } : {}),
  canUndo: Number(row.can_undo) === 1,
  status: row.status as PendingChangeStatus,
  shownSnapshotJson: row.shown_snapshot_json,
  fingerprint: row.fingerprint,
  ...(row.decision_label_json !== null ? { decisionLabelJson: row.decision_label_json } : {}),
  storageBytes: Number(row.storage_bytes),
  ...(row.last_synced_at !== null ? { lastSyncedAt: Number(row.last_synced_at) } : {}),
  ...(row.reminded_at !== null ? { remindedAt: Number(row.reminded_at) } : {}),
  ...(row.discarded_at !== null ? { discardedAt: Number(row.discarded_at) } : {}),
  ...(row.confirmed_at !== null ? { confirmedAt: Number(row.confirmed_at) } : {}),
  ...(row.undone_at !== null ? { undoneAt: Number(row.undone_at) } : {}),
  ...(row.undo_payload_json !== null ? { undoPayloadJson: row.undo_payload_json } : {}),
  ...(row.changes_requested_note !== null ? { changesRequestedNote: row.changes_requested_note } : {}),
  changesRequestedCount: Number(row.changes_requested_count),
  editedBeforeConfirm: Number(row.edited_before_confirm) === 1,
  ...(row.conflict_message !== null ? { conflictMessage: row.conflict_message } : {}),
  ...(row.known_at !== null && row.known_at !== undefined ? { knownAt: Number(row.known_at) } : {}),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
});

export interface PromptInjectionFlagRow {
  workspace_id: string;
  id: string;
  source_kind: string;
  source_id: string;
  outside_org: number | string;
  matched_rules_json: string;
  excerpt_redacted: string;
  content_hash: string;
  status: string;
  flagged_at: number | string;
  cleared_by: string | null;
  cleared_at: number | string | null;
  clear_reason: string | null;
}

export const promptInjectionFlagColumns = [
  "workspace_id", "id", "source_kind", "source_id", "outside_org", "matched_rules_json",
  "excerpt_redacted", "content_hash", "status", "flagged_at", "cleared_by", "cleared_at", "clear_reason",
] as const;

export const promptInjectionFlagValues = (r: PromptInjectionFlagRecord): unknown[] => [
  r.workspaceId, r.id, r.sourceKind, r.sourceId, r.outsideOrg ? 1 : 0, r.matchedRulesJson,
  r.excerptRedacted, r.contentHash ?? "", r.status, r.flaggedAt, r.clearedBy ?? null, r.clearedAt ?? null, r.clearReason ?? null,
];

export const promptInjectionFlagFromRow = (row: PromptInjectionFlagRow): PromptInjectionFlagRecord => ({
  workspaceId: row.workspace_id,
  id: row.id,
  sourceKind: row.source_kind,
  sourceId: row.source_id,
  outsideOrg: Number(row.outside_org) === 1,
  matchedRulesJson: row.matched_rules_json,
  excerptRedacted: row.excerpt_redacted,
  ...(row.content_hash ? { contentHash: row.content_hash } : {}),
  status: row.status as PromptInjectionFlagStatus,
  flaggedAt: Number(row.flagged_at),
  ...(row.cleared_by !== null ? { clearedBy: row.cleared_by } : {}),
  ...(row.cleared_at !== null ? { clearedAt: Number(row.cleared_at) } : {}),
  ...(row.clear_reason !== null ? { clearReason: row.clear_reason } : {}),
});

export interface DirectSecretaryEditRow {
  workspace_id: string;
  id: string;
  file_id: string;
  file_kind: string;
  file_name: string | null;
  user_id: string;
  agent_id: string | null;
  agent_name: string | null;
  capability: string;
  before_revision: number | string;
  after_revision: number | string;
  before_snapshot_json: string;
  undone_at: number | string | null;
  created_at: number | string;
}

export const directSecretaryEditColumns = [
  "workspace_id", "id", "file_id", "file_kind", "file_name", "user_id",
  "agent_id", "agent_name", "capability", "before_revision", "after_revision",
  "before_snapshot_json", "undone_at", "created_at",
] as const;

export const directSecretaryEditValues = (r: DirectSecretaryEditRecord): unknown[] => [
  r.workspaceId, r.id, r.fileId, r.fileKind, r.fileName ?? null, r.userId,
  r.agentId ?? null, r.agentName ?? null, r.capability, r.beforeRevision, r.afterRevision,
  r.beforeSnapshotJson, r.undoneAt ?? null, r.createdAt,
];

export const directSecretaryEditFromRow = (row: DirectSecretaryEditRow): DirectSecretaryEditRecord => ({
  workspaceId: row.workspace_id,
  id: row.id,
  fileId: row.file_id,
  fileKind: row.file_kind,
  ...(row.file_name !== null ? { fileName: row.file_name } : {}),
  userId: row.user_id,
  ...(row.agent_id !== null ? { agentId: row.agent_id } : {}),
  ...(row.agent_name !== null ? { agentName: row.agent_name } : {}),
  capability: row.capability,
  beforeRevision: Number(row.before_revision),
  afterRevision: Number(row.after_revision),
  beforeSnapshotJson: row.before_snapshot_json,
  ...(row.undone_at !== null ? { undoneAt: Number(row.undone_at) } : {}),
  createdAt: Number(row.created_at),
});
