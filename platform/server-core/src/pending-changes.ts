import type { ExecutionContext } from "@open-workspace/core/context";
import type {
  DirectSecretaryEditView,
  PendingChangeComputedFacts,
  PendingChangeDecisionLabel,
  PendingChangePriority,
  PendingChangeProvenance,
  PendingChangeShownSnapshot,
  PendingChangeStatus,
  PendingChangeView,
  PromptInjectionFlagStatus,
  PromptInjectionFlagView,
  WorktreeStorageSummary,
} from "@open-workspace/core/pending-changes";
import { token } from "./module.ts";

/*
 * Cross-module repository and port tokens for BP60 (Part N: Pending Changes revising AP5).
 *
 * Keeps `modules/office`, `modules/copilot`, and `platform/database` strictly decoupled with zero
 * module-to-module imports (scripts/boundaries.mjs).
 */

export interface PendingChangeRecord {
  id: string;
  workspaceId: string;
  ownerUserId: string;
  worktreeId?: string;
  requestId?: string;
  targetKind: string;
  targetId: string;
  targetLabel?: string;
  summary: string;
  priority: PendingChangePriority;
  computedFactsJson: string;
  provenanceJson: string;
  requiresDetailReview: boolean;
  requireDetailReasonsJson: string;
  detailOpenedAt?: number;
  comparisonOpenedAt?: number;
  canUndo: boolean;
  status: PendingChangeStatus;
  shownSnapshotJson: string;
  fingerprint: string;
  decisionLabelJson?: string;
  storageBytes: number;
  lastSyncedAt?: number;
  remindedAt?: number;
  discardedAt?: number;
  confirmedAt?: number;
  undoneAt?: number;
  undoPayloadJson?: string;
  changesRequestedNote?: string;
  changesRequestedCount: number;
  editedBeforeConfirm: boolean;
  conflictMessage?: string;
  knownAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface PromptInjectionFlagRecord {
  id: string;
  workspaceId: string;
  sourceKind: string;
  sourceId: string;
  outsideOrg: boolean;
  matchedRulesJson: string;
  excerptRedacted: string;
  contentHash?: string;
  status: PromptInjectionFlagStatus;
  flaggedAt: number;
  clearedBy?: string;
  clearedAt?: number;
  clearReason?: string;
}

export interface DirectSecretaryEditRecord {
  id: string;
  workspaceId: string;
  fileId: string;
  fileKind: string;
  fileName?: string;
  userId: string;
  agentId?: string;
  agentName?: string;
  capability: string;
  beforeRevision: number;
  afterRevision: number;
  beforeSnapshotJson: string;
  undoneAt?: number;
  createdAt: number;
}

export interface PendingChangeListFilter {
  ownerUserId?: string;
  statuses?: readonly PendingChangeStatus[];
  targetKind?: string;
  targetId?: string;
  limit?: number;
}

export interface PendingChangesRepository {
  getPendingChange(workspaceId: string, id: string): Promise<PendingChangeRecord | undefined>;
  getPendingChangeByWorktree(workspaceId: string, worktreeId: string): Promise<PendingChangeRecord | undefined>;
  getPendingChangeByRequest(workspaceId: string, requestId: string): Promise<PendingChangeRecord | undefined>;
  listPendingChanges(workspaceId: string, filter?: PendingChangeListFilter): Promise<PendingChangeRecord[]>;
  savePendingChange(record: PendingChangeRecord): Promise<void>;

  getInjectionFlag(workspaceId: string, id: string): Promise<PromptInjectionFlagRecord | undefined>;
  getInjectionFlagBySource(workspaceId: string, sourceKind: string, sourceId: string): Promise<PromptInjectionFlagRecord | undefined>;
  listInjectionFlags(workspaceId: string, status?: PromptInjectionFlagStatus): Promise<PromptInjectionFlagRecord[]>;
  saveInjectionFlag(record: PromptInjectionFlagRecord): Promise<void>;

  getDirectSecretaryEdit(workspaceId: string, id: string): Promise<DirectSecretaryEditRecord | undefined>;
  listDirectSecretaryEdits(workspaceId: string, userId: string, options?: { fileId?: string; limit?: number }): Promise<DirectSecretaryEditRecord[]>;
  saveDirectSecretaryEdit(record: DirectSecretaryEditRecord): Promise<void>;
  markDirectSecretaryEditUndone(workspaceId: string, id: string, undoneAt: number): Promise<boolean>;
  atomically<T>(change: (store: PendingChangesRepository) => Promise<T>): Promise<T>;
}

export const PENDING_CHANGES_REPOSITORY = token<PendingChangesRepository>(
  "workspace.pending-changes.repository",
  "persistent store for unified pending changes, prompt-injection flags, and direct secretary edits",
);

/** Provided by `modules/office`, consumed by `modules/copilot` on-use to merge, reopen, discard, preview, or undo document changes. */
export interface PendingChangeWorktreePort {
  mergeWorktree(
    context: ExecutionContext,
    worktreeId: string,
    options?: { expectedRevision?: number },
  ): Promise<{
    status: "merged" | "conflict";
    revision?: number;
    fileId: string;
    fileKind: string;
    fileName?: string;
    beforeSnapshot?: unknown;
    afterSnapshot?: unknown;
    message?: string;
    siblingConflicts?: string[];
  }>;
  requestChangesWorktree(context: ExecutionContext, worktreeId: string, note: string): Promise<void>;
  discardWorktree(context: ExecutionContext, worktreeId: string): Promise<void>;
  previewWorktree(
    context: ExecutionContext,
    worktreeId: string,
    includeContent?: boolean,
  ): Promise<{
    status: "fits" | "conflict" | "merged";
    revision: number;
    fileId: string;
    fileKind: string;
    fileName?: string;
    message?: string;
    beforeSnapshot?: unknown;
    afterSnapshot?: unknown;
    storageBytes: number;
  }>;
  applyDraftEdit(
    context: ExecutionContext,
    worktreeId: string,
    editedSnapshot: unknown,
  ): Promise<{
    fileId: string;
    fileKind: string;
    storageBytes: number;
    facts: PendingChangeComputedFacts;
    beforeSnapshot: unknown;
    afterSnapshot: unknown;
  }>;
  restoreFileSnapshot(
    context: ExecutionContext,
    fileId: string,
    snapshot: unknown,
    reason: string,
    options?: { expectedCurrentRevision?: number },
  ): Promise<{ revision: number }>;
  worktreeStorageSummary(workspaceId: string): Promise<WorktreeStorageSummary>;
  siblingWorktreeInfo(workspaceId: string, fileId: string, excludeWorktreeId: string): Promise<{ count: number; hasConflict: boolean }>;
}

export const PENDING_CHANGE_WORKTREE_PORT = token<PendingChangeWorktreePort>(
  "office.pending-change-worktrees",
  "bridges unified pending changes with Office worktree merge, reopen, discard, diff, undo and storage accounting",
  "on-use",
);

export interface UpsertWorktreePendingChangeInput {
  worktreeId: string;
  ownerUserId: string;
  fileId: string;
  fileKind: string;
  fileName: string;
  summary: string;
  priority?: PendingChangePriority;
  beforeSnapshot: unknown;
  afterSnapshot: unknown;
  storageBytes: number;
  provenance: PendingChangeProvenance;
  modelId?: string;
  provider?: string;
  editedBeforeConfirm?: boolean;
  conflictMessage?: string;
}

/** Provided by `modules/copilot`, consumed by `modules/office` on-use to synchronize worktrees and direct edits into unified Pending Changes. */
export interface PendingChangesPort {
  upsertWorktreeChange(context: ExecutionContext, input: UpsertWorktreePendingChangeInput): Promise<PendingChangeView>;
  markWorktreeEditedByPerson(workspaceId: string, worktreeId: string): Promise<void>;
  syncWorktreeStatus(
    workspaceId: string,
    worktreeId: string,
    patch: {
      status?: PendingChangeStatus;
      storageBytes?: number;
      lastSyncedAt?: number;
      remindedAt?: number;
      discardedAt?: number;
      confirmedAt?: number;
      conflictMessage?: string | null;
      decisionLabel?: PendingChangeDecisionLabel;
    },
  ): Promise<void>;
  /** Refuses direct `office.worktree.merge` with 409 Conflict when the linked pending change requires opening details first. */
  assertWorktreeMergeAllowed?(context: ExecutionContext, worktreeId: string): Promise<void>;
  /** Records decision label, shown-snapshot audit metadata, undo payload, event, and learning signal for a direct `office.worktree.merge`. */
  recordDirectWorktreeMerge?(
    context: ExecutionContext,
    input: {
      worktreeId: string;
      revision: number;
      fileId: string;
      fileKind: string;
      beforeSnapshot?: unknown;
      afterSnapshot?: unknown;
    },
  ): Promise<void>;
  /** Marks a stale worktree's linked pending change expired with low-weight label, audit metadata, and discarded/expired event. */
  recordWorktreeExpired?(context: ExecutionContext, worktreeId: string, at: number): Promise<void>;
  /** Records negative/high decision label, shown-snapshot audit metadata, event, and learning signal for a direct `office.worktree.discard`. */
  recordDirectWorktreeDiscard?(context: ExecutionContext, worktreeId: string, reason?: string): Promise<void>;
  /** Records that an authorized human reviewer/manager opened full merge comparison details for a worktree. */
  markWorktreeDetailOpened?(context: ExecutionContext, worktreeId: string, comparisonOpened?: boolean): Promise<void>;
  /** Records that a signed-in human decider opened full details of an AP3 request (e.g. via `workspace.request.get` or live Copilot `run.ask`). */
  markRequestDetailOpened?(context: ExecutionContext, requestId: string, options?: { verifiedDecider?: boolean }): Promise<void>;
  recordDirectSecretaryEdit(record: Omit<DirectSecretaryEditRecord, "id" | "createdAt">): Promise<DirectSecretaryEditView>;
  checkContentSource(
    context: ExecutionContext,
    source: { sourceKind: string; sourceId: string; text: string; outsideOrg: boolean; sourceLabel?: string },
  ): Promise<{ allowed: boolean; flag?: PromptInjectionFlagView }>;
  createContentTriggeredProposal?(
    context: ExecutionContext,
    input: {
      ownerUserId: string;
      targetKind: string;
      targetId: string;
      targetLabel?: string;
      summary: string;
      priority: PendingChangePriority;
      capability: string;
      effect: string;
      shown?: Record<string, unknown>;
      actionInput?: Record<string, unknown>;
      sourceKind: string;
      sourceId: string;
      sourceLabel?: string;
      sourceText: string;
      outsideOrg: boolean;
      requestId?: string;
      modelId?: string;
      provider?: string;
    },
  ): Promise<{ blocked: true; flag: PromptInjectionFlagView } | { blocked: false; pendingChange: PendingChangeView }>;
  /**
   * Creates a unified BP60 pending change for a delegated `with_review` agent decision (BP74 / ADR 0086).
   * Enforces server-computed facts and provenance while keeping human confirmation strictly required (AGP-052).
   */
  createDecisionPendingChange?(
    context: ExecutionContext,
    input: {
      ownerUserId: string;
      decisionId: string;
      decisionQuestion: string;
      optionId: string;
      optionTitle: string;
      optionVersion: number;
      agentId: string;
      delegationId: string;
      matchedRuleIds: string[];
      rightsSummary?: string;
      briefId?: string;
      briefSummary?: string;
      rationale?: string;
      amount?: number;
      currency?: string;
      reversibility?: "reversible" | "costly_to_reverse" | "irreversible";
      sensitivityLabelId?: string;
      priority?: PendingChangePriority;
    },
  ): Promise<PendingChangeView>;
  /**
   * Marks a decision-linked BP60 pending change confirmed or discarded after human review (BP74 / AGP-052).
   */
  resolveDecisionPendingChange?(
    context: ExecutionContext,
    pendingChangeId: string,
    resolution: "confirmed" | "discarded",
    note?: string,
  ): Promise<PendingChangeView | undefined>;
}

export const PENDING_CHANGES_PORT = token<PendingChangesPort>(
  "copilot.pending-changes",
  "manages unified pending changes, provenance, prompt-injection checks, and direct secretary edits",
  "on-use",
);

export function pendingChangeViewFromRecord(
  record: PendingChangeRecord,
  extra?: { siblingWorktreeCount?: number; siblingConflict?: boolean },
): PendingChangeView {
  const computedFacts = JSON.parse(record.computedFactsJson) as PendingChangeComputedFacts;
  const provenance = JSON.parse(record.provenanceJson) as PendingChangeProvenance;
  const requireDetailReasons = JSON.parse(record.requireDetailReasonsJson) as string[];
  const shownSnapshot = JSON.parse(record.shownSnapshotJson) as PendingChangeShownSnapshot;
  const decisionLabel = record.decisionLabelJson ? (JSON.parse(record.decisionLabelJson) as PendingChangeDecisionLabel) : undefined;
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    ownerUserId: record.ownerUserId,
    ...(record.worktreeId ? { worktreeId: record.worktreeId } : {}),
    ...(record.requestId ? { requestId: record.requestId } : {}),
    targetKind: record.targetKind,
    targetId: record.targetId,
    ...(record.targetLabel ? { targetLabel: record.targetLabel } : {}),
    summary: record.summary,
    priority: record.priority,
    computedFacts,
    provenance,
    requiresDetailReview: record.requiresDetailReview,
    requireDetailReasons,
    ...(record.detailOpenedAt !== undefined ? { detailOpenedAt: record.detailOpenedAt } : {}),
    ...(record.comparisonOpenedAt !== undefined ? { comparisonOpenedAt: record.comparisonOpenedAt } : {}),
    canUndo: record.canUndo,
    status: record.status,
    shownSnapshot,
    fingerprint: record.fingerprint,
    ...(decisionLabel ? { decisionLabel } : {}),
    storageBytes: record.storageBytes,
    ...(record.lastSyncedAt !== undefined ? { lastSyncedAt: record.lastSyncedAt } : {}),
    ...(record.remindedAt !== undefined ? { remindedAt: record.remindedAt } : {}),
    ...(record.discardedAt !== undefined ? { discardedAt: record.discardedAt } : {}),
    ...(record.confirmedAt !== undefined ? { confirmedAt: record.confirmedAt } : {}),
    ...(record.undoneAt !== undefined ? { undoneAt: record.undoneAt } : {}),
    ...(record.changesRequestedNote ? { changesRequestedNote: record.changesRequestedNote } : {}),
    changesRequestedCount: record.changesRequestedCount,
    editedBeforeConfirm: record.editedBeforeConfirm,
    ...(extra?.siblingWorktreeCount !== undefined ? { siblingWorktreeCount: extra.siblingWorktreeCount } : {}),
    ...(extra?.siblingConflict !== undefined || record.conflictMessage ? { siblingConflict: Boolean(extra?.siblingConflict || record.conflictMessage) } : {}),
    ...(record.conflictMessage ? { conflictMessage: record.conflictMessage } : {}),
    ...(provenance.modelId ? { modelId: provenance.modelId } : {}),
    ...(provenance.provider ? { provider: provenance.provider } : {}),
    ...(record.knownAt !== undefined ? { knownAt: record.knownAt } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function promptInjectionFlagViewFromRecord(record: PromptInjectionFlagRecord): PromptInjectionFlagView {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    sourceKind: record.sourceKind,
    sourceId: record.sourceId,
    outsideOrg: record.outsideOrg,
    matchedRules: JSON.parse(record.matchedRulesJson) as string[],
    excerptRedacted: record.excerptRedacted,
    status: record.status,
    flaggedAt: record.flaggedAt,
    ...(record.clearedBy ? { clearedBy: record.clearedBy } : {}),
    ...(record.clearedAt !== undefined ? { clearedAt: record.clearedAt } : {}),
    ...(record.clearReason ? { clearReason: record.clearReason } : {}),
  };
}

export function directSecretaryEditViewFromRecord(record: DirectSecretaryEditRecord): DirectSecretaryEditView {
  return {
    id: record.id,
    fileId: record.fileId,
    fileKind: record.fileKind,
    ...(record.fileName ? { fileName: record.fileName } : {}),
    ...(record.agentId ? { agentId: record.agentId } : {}),
    ...(record.agentName ? { agentName: record.agentName } : {}),
    capability: record.capability,
    beforeRevision: record.beforeRevision,
    afterRevision: record.afterRevision,
    attributedAs: "by your secretary",
    canUndo: record.undoneAt === undefined,
    ...(record.undoneAt !== undefined ? { undoneAt: record.undoneAt } : {}),
    createdAt: record.createdAt,
  };
}
