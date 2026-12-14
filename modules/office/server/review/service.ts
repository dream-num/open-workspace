import { randomUUID } from "node:crypto";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { fileLockRefusalMessage } from "@open-workspace/core/drive-approvals";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { WorkspaceFile } from "@open-workspace/core/files";
import { agentPage, type DocumentReviewSetting, type DocumentReviewUpdate, type DocumentWorktree, type ReviewLimit, type WorktreeParty, type WorktreePreview } from "@open-workspace/core/office-review";
import {
  computeDocumentFacts,
  DEFAULT_WORKTREE_STALE_DISCARD_DAYS,
  DEFAULT_WORKTREE_STALE_RESYNC_DAYS,
  snapshotByteLength,
  WORKTREE_STALE_DISCARD_DAYS_SETTING,
  WORKTREE_STALE_RESYNC_DAYS_SETTING,
  type PendingChangeProvenance,
  type WorktreeStorageSummary,
} from "@open-workspace/core/pending-changes";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import type { DocumentReview } from "@open-workspace/server-core/document-review";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { Notifications } from "@open-workspace/server-core/notifications";
import type { PendingChangesPort, PendingChangeWorktreePort } from "@open-workspace/server-core/pending-changes";
import type { Collaboration } from "../collaboration.ts";
import { officeEvents } from "../tools/events.ts";
import { recordSnapshotApplyMutations, restoreSnapshotToMain } from "../tools/restore.ts";
import { reviewLimits, type WorktreeEngine } from "./engine.ts";
import { isAutonomousOrAgentCall, isNotOffered } from "./holds.ts";
import type { DocumentReviewRecord, ReviewRepository, WorktreeRecord } from "./records.ts";

/*
 * "Agent changes need review" & Unified Pending Changes worktree integration (BP60 Part N, revising AP5).
 *
 * The rules are the workspace's and are all here. The strict document setting (`AGP-050`) is changed only by a
 * person who manages the document, never by an agent. Initiation-based defaults (`holds.ts`) route autonomous
 * edits (and strict-document edits) into a worktree, compute deterministic server facts and storage bytes,
 * synchronize the worktree into Copilot's unified Pending Changes, enforce AGP-052 (an agent NEVER reviews or
 * merges any worktree), re-sync sibling worktrees on merge, sweep stale worktrees (7d resync/remind, 30d discard),
 * and report active worktree bytes into BP26 pooled storage accounting.
 */

/** The kinds of document the setting is shown for. PDF is among them so that it can say why it is off (AGP-050). */
export const reviewKinds = ["sheet", "doc", "smartdoc", "slide", "base", "board", "pdf"];

const DAY_MS = 24 * 60 * 60 * 1000;

export const worktreeStalenessSettings: ServerConfigDefinition[] = [
  {
    key: WORKTREE_STALE_RESYNC_DAYS_SETTING,
    version: 1,
    type: "integer",
    default: DEFAULT_WORKTREE_STALE_RESYNC_DAYS,
    minimum: 1,
    maximum: 365,
    scopes: ["organization"],
    effect: "live",
    label: "Worktree staleness re-sync and reminder (days)",
    description: "Days an unmerged agent worktree waits before automatic re-sync against main and a P2 reminder to the owner. Defaults to 7 days, following published VCS/pull-request staleness defaults.",
  },
  {
    key: WORKTREE_STALE_DISCARD_DAYS_SETTING,
    version: 1,
    type: "integer",
    default: DEFAULT_WORKTREE_STALE_DISCARD_DAYS,
    minimum: 2,
    maximum: 365,
    scopes: ["organization"],
    effect: "live",
    label: "Worktree staleness discard (days)",
    description: "Days an unmerged agent worktree waits before automatic discard with owner notice, audit record, and retention-safe pending-change expiry. Defaults to 30 days, following published VCS/pull-request staleness defaults.",
  },
];

export const reviewEvents = {
  changed: "office.review.changed",
  created: "office.worktree.created",
  submitted: "office.worktree.submitted",
  reviewed: "office.worktree.reviewed",
  merged: "office.worktree.merged",
  discarded: "office.worktree.discarded",
  staleReminded: "office.worktree.stalereminded",
  staleDiscarded: "office.worktree.stalediscarded",
} as const;

export interface ReviewOptions {
  repository: ReviewRepository;
  documents: Documents;
  collaboration: Collaboration | undefined;
  engine: WorktreeEngine | undefined;
  /** Whether the organization offers worktrees (AGP-050, control 1). */
  offered(workspace: string): Promise<boolean>;
  holds: DocumentReview["holds"];
  /** Whether the deployment has no accounts, so that a program is the one local person and cannot be told apart. */
  unattributed?: boolean;
  events?: Events;
  audit?: AuditRepository;
  configuration?: ConfigurationService;
  notifications?: Notifications;
  pendingChanges?: () => PendingChangesPort | undefined;
  license?: string;
  now?: () => number;
}

const WORKTREE = "office.worktree";

/** The acting identity and what it came through, as one key (AGP-003). */
export const authorOf = ({ actor, delegation, flowStep, channel }: ExecutionContext) =>
  [
    `${actor.kind}:${actor.id}`,
    ...(actor.agent ? [`agent:${actor.agent.id}`] : []),
    ...(delegation ? [`app:${delegation.client}`] : []),
    ...(flowStep ? [`flow:${flowStep.file}`] : channel === "automation" ? ["flow:automation"] : []),
  ].join("|");
const partyOf = ({ actor, delegation }: ExecutionContext): WorktreeParty => ({
  id: actor.id, name: actor.name, kind: actor.kind,
  ...(actor.agent ? { agent: { id: actor.agent.id, name: actor.agent.name } } : {}),
  ...(delegation ? { app: { client: delegation.client, name: delegation.name } } : {}),
});
/** A mention's task keeps a worktree of its own; other work of an author shares the author's open one. */
const scopeOf = (context: ExecutionContext) => context.delegation?.task ?? "";

function provenanceOf(context: ExecutionContext): PendingChangeProvenance {
  if (context.flowStep) {
    return {
      triggerKind: "flow",
      sourceKind: "automation.flow",
      sourceId: context.flowStep.file,
      outsideOrg: false,
      suggestedByContent: false,
    };
  }
  if (context.actor.agent?.onItsOwn) {
    return {
      triggerKind: context.taskId ? "schedule" : "routine",
      ...(context.taskId ? { sourceKind: "workspace.task", sourceId: context.taskId } : {}),
      sourceLabel: context.actor.agent.name,
      outsideOrg: false,
      suggestedByContent: false,
    };
  }
  if (context.delegation) {
    return {
      triggerKind: context.delegation.task ? "routine" : "person",
      sourceKind: "identity.app",
      sourceId: context.delegation.client,
      sourceLabel: context.delegation.name,
      outsideOrg: false,
      suggestedByContent: false,
    };
  }
  if (context.actor.kind === "service") {
    return {
      triggerKind: "routine",
      sourceKind: "identity.serviceaccount",
      sourceId: context.actor.id,
      sourceLabel: context.actor.name,
      outsideOrg: false,
      suggestedByContent: false,
    };
  }
  return {
    triggerKind: "person",
    ...(context.actor.agent ? { sourceLabel: context.actor.agent.name } : {}),
    outsideOrg: false,
    suggestedByContent: false,
  };
}

/** Whether the caller may merge a worktree of `file` now: a person who may edit the document and manages it or is one of its reviewers. */
export async function mayMerge(documents: Documents, context: ExecutionContext, file: string, setting: DocumentReviewRecord | undefined) {
  if (isAutonomousOrAgentCall(context) || !await documents.allowed(callerOf(context), file, "edit")) return false;
  return Boolean(setting?.reviewers.includes(context.actor.id)) || documents.allowed(callerOf(context), file, "manage_access");
}

/**
 * Whether the caller may see the document a worktree's merge would make, which holds its author's unmerged changes:
 * those who may review or merge it, the document's owner, its managers and its named reviewers, and the agent that
 * wrote it, for its own. Not every reader of the document (the owner, 2026-11-28).
 */
export async function seesMerge(documents: Documents, context: ExecutionContext, kept: Pick<WorktreeRecord, "file" | "author">, setting: DocumentReviewRecord | undefined) {
  if (kept.author === authorOf(context)) return true;
  if (isAutonomousOrAgentCall(context)) return false;
  if (await mayMerge(documents, context, kept.file, setting)) return true;
  return Boolean(setting?.reviewers.includes(context.actor.id)) && documents.allowed(callerOf(context), kept.file, "read");
}
export const mergeHidden = "Only the document's owner, whoever manages it and the reviewers its setting names see what merging a worktree would make: it holds changes nobody has merged yet. Ask without content to see whether it fits.";

/**
 * Whether the caller may read what a worktree holds, on its snapshot routes, in its room or through a capability
 * (the owner, 2026-11-28): its author, for its own; a person who may edit the document; and those who see its merge's
 * result by `seesMerge`, so that a reviewer the setting names reads the worktree they review with read access alone,
 * as the review's editor does where the main document did not move. Every other reader of the document sees that the
 * worktree exists and its state, not its content. Whether the caller may read the document at all is asked apart.
 */
export async function readsWorktree(documents: Documents, context: ExecutionContext, kept: Pick<WorktreeRecord, "file" | "author">, setting: DocumentReviewRecord | undefined) {
  if (kept.author === authorOf(context)) return true;
  if (isAutonomousOrAgentCall(context)) return false;
  if (await documents.allowed(callerOf(context), kept.file, "edit")) return true;
  return seesMerge(documents, context, kept, setting);
}
export const worktreeHidden = "Reading or joining an agent's worktree requires edit access to its document, or being one of its reviewers: it holds changes nobody has merged yet. Its state is shown by office.worktree.get.";

export interface StaleSweepResult {
  checked: number;
  resynced: number;
  reminded: number;
  discarded: number;
  remindedIds: string[];
  discardedIds: string[];
}

export type DocumentReviews = ReturnType<typeof documentReviews>;

export function documentReviews(options: ReviewOptions) {
  const { repository, documents, collaboration, engine, events, audit, holds, configuration, notifications } = options;
  const now = options.now ?? Date.now;

  async function fileOf(context: ExecutionContext, id: string) {
    const file = await documents.find(callerOf(context), id);
    if (!file) throw new WorkspaceError("not_found", "There is no file with that id. Use drive.file.list to see the ids.");
    if (!reviewKinds.includes(file.kind)) throw new WorkspaceError("invalid_input", `${file.name} is a ${file.kind} file. Only documents of the editors have this setting.`);
    return file;
  }
  async function limitOf(workspace: string, kind: string): Promise<ReviewLimit | undefined> {
    if (!await options.offered(workspace)) return "not_offered";
    if (kind === "pdf") return "kind";
    return engine && collaboration ? undefined : "service";
  }
  /** Whether the caller manages the document: its owner, or in a shared drive whoever may manage it. Never an agent or automated flow. */
  const manages = async (context: ExecutionContext, file: string) => !isAutonomousOrAgentCall(context) && documents.allowed(callerOf(context), file, "manage_access");
  const merges = (context: ExecutionContext, file: string, setting: DocumentReviewRecord | undefined) => mayMerge(documents, context, file, setting);

  /** One row of the audit record that names the worktree, so that who wrote, reviewed and merged it are found together (AGP-053). */
  async function record(context: ExecutionContext, step: string, file: string, worktree?: string) {
    await audit?.add({
      id: randomUUID(), workspace: context.workspace, at: now(), actor: context.actor, channel: context.channel, capability: step, outcome: "done",
      requestId: context.requestId, ...(context.correlationId ? { correlationId: context.correlationId } : {}),
      ...(context.delegation?.task ?? context.taskId ? { taskId: context.delegation?.task ?? context.taskId } : {}),
      ...(context.delegation ? { delegation: context.delegation } : {}),
      operation: worktree
        ? { resource: { workspace: context.workspace, type: WORKTREE, id: worktree }, parent: { workspace: context.workspace, type: "drive.file", id: file } }
        : { resource: { workspace: context.workspace, type: "drive.file", id: file } },
    }).catch(() => undefined);
  }
  const tell = (context: ExecutionContext, type: string, kept: WorktreeRecord, more: Record<string, unknown> = {}) =>
    events?.publish(context, type, { id: kept.id, file: kept.file, state: kept.state, ...more }, { subject: kept.file });

  async function settingOf(context: ExecutionContext, file: WorkspaceFile): Promise<DocumentReviewSetting> {
    const kept = await repository.review(context.workspace, file.id);
    const limit = await limitOf(context.workspace, file.kind);
    return {
      id: file.id, kind: file.kind, enabled: kept?.enabled ?? false, reviewers: kept?.reviewers ?? [], version: kept?.version ?? 0,
      ...(kept ? { updatedAt: kept.updatedAt, updatedBy: kept.updatedBy } : {}),
      canChange: await manages(context, file.id),
      ...(options.unattributed ? { unattributed: true as const } : {}),
      ...(limit ? { limit: { code: limit, reason: reviewLimits[limit] } } : {}),
    };
  }

  async function view(context: ExecutionContext, kept: WorktreeRecord, setting: DocumentReviewRecord | undefined): Promise<DocumentWorktree> {
    const { workspace: _workspace, author, scope: _scope, updatedAt: _updatedAt, ...shown } = kept;
    const own = author === authorOf(context);
    const merger = kept.state === "written" || kept.state === "submitted" ? await merges(context, kept.file, setting) : false;
    return {
      ...shown,
      canSubmit: kept.state === "written" && (own || (!isAutonomousOrAgentCall(context) && await documents.allowed(callerOf(context), kept.file, "edit"))),
      canMerge: kept.state === "submitted" && merger,
      canPreview: kept.state === "submitted" && (merger || await seesMerge(documents, context, kept, setting)),
      canDiscard: (kept.state === "written" || kept.state === "submitted") && (own || merger),
      canRead: own || merger || await readsWorktree(documents, context, kept, setting),
    };
  }

  /** A worktree the caller may read, with its document, or a refusal. */
  async function found(context: ExecutionContext, id: string) {
    const kept = await repository.worktree(context.workspace, id);
    // A worktree of a document one cannot read is not found, as the document is not.
    if (!kept || !await documents.find(callerOf(context), kept.file)) throw new WorkspaceError("not_found", "There is no worktree with that id. Use office.worktree.list to see a document's.");
    return kept;
  }
  function needEngine() {
    if (!engine || !collaboration) throw new WorkspaceError("unsupported", reviewLimits.service);
    return engine;
  }
  const noAgent = (context: ExecutionContext, what: string) => {
    if (isAutonomousOrAgentCall(context)) throw new WorkspaceError("forbidden", `Only a person ${what}: an agent, an automated flow, an app or a service account never does, whatever its access.`, { detail: { resolution: "ask_resource_owner" } });
  };
  async function moved(next: WorktreeRecord, from: WorktreeRecord["state"][]) {
    if (!await repository.moveWorktree(next, from)) throw new WorkspaceError("conflict", "The worktree changed meanwhile. Read it again.");
    return next;
  }

  async function fileOwnership(workspace: string, fileId: string, fallback: string): Promise<{ humanOwnerId: string; sharedDriveId?: string }> {
    const entry = await documents.entry(workspace, fileId).catch(() => undefined);
    const sharedDriveId = entry?.sharedDriveId;
    const humanOwnerId = (entry?.owner && entry.owner !== sharedDriveId)
      ? entry.owner
      : (sharedDriveId ? fallback : entry?.accessOwner ?? fallback);
    return { humanOwnerId, ...(sharedDriveId ? { sharedDriveId } : {}) };
  }

  /** Evaluates whether a worktree merges cleanly against main, temporarily freezing a written worktree and reopening it. */
  async function evaluateWorktreeForSync(
    caller: ReturnType<typeof callerOf>,
    wt: Pick<WorktreeRecord, "id" | "file" | "state">,
  ): Promise<{ conflict: boolean; message?: string }> {
    if (!engine) return { conflict: false };
    try {
      if (wt.state === "submitted") {
        const evalResult = await engine.evaluate(caller, { worktree: wt.id, unit: wt.file }, false);
        return evalResult.status === "conflict" ? { conflict: true, message: evalResult.message } : { conflict: false };
      }
      await engine.ready(caller, wt.id);
      try {
        const evalResult = await engine.evaluate(caller, { worktree: wt.id, unit: wt.file }, false);
        return evalResult.status === "conflict" ? { conflict: true, message: evalResult.message } : { conflict: false };
      } finally {
        await engine.reopen(caller, wt.id).catch(() => undefined);
      }
    } catch (error) {
      const detail = error instanceof Error && error.message ? error.message : "merge evaluation failed";
      return {
        conflict: true,
        message: `Unable to verify merge cleanliness against latest main (${detail}); open Review changes before confirming.`,
      };
    }
  }

  /** Computes worktree storage bytes + facts and upserts the unified Pending Change record when Copilot is active. */
  async function syncPendingChangeForWorktree(context: ExecutionContext, kept: WorktreeRecord, file: WorkspaceFile, summaryHint?: string): Promise<WorktreeRecord> {
    if (!engine || !collaboration) return kept;
    const caller = callerOf(context);
    try {
      const [mainData, draftData] = await Promise.all([
        collaboration.read(caller, kept.file),
        engine.read(caller, { worktree: kept.id, unit: kept.file }),
      ]);
      const storageBytes = snapshotByteLength(draftData.snapshot);
      const pendingPort = options.pendingChanges?.();
      let pendingChangeId = kept.pendingChangeId;
      if (pendingPort) {
        const ownership = await fileOwnership(context.workspace, kept.file, kept.written.by.id);
        const ownerUserId = ownership.humanOwnerId;
        const actorLabel = kept.written.by.agent?.name ?? kept.written.by.app?.name ?? kept.written.by.name;
        const summary = summaryHint ?? `${actorLabel} updated ${file.name}`;
        const upserted = await pendingPort.upsertWorktreeChange(context, {
          worktreeId: kept.id,
          ownerUserId,
          fileId: file.id,
          fileKind: file.kind,
          fileName: file.name,
          summary,
          priority: "P1",
          beforeSnapshot: mainData.snapshot,
          afterSnapshot: draftData.snapshot,
          storageBytes,
          provenance: provenanceOf(context),
          editedBeforeConfirm: kept.editedByPerson,
          conflictMessage: kept.siblingConflictMessage,
        });
        pendingChangeId = upserted.id;
      }
      if (storageBytes !== kept.storageBytes || pendingChangeId !== kept.pendingChangeId) {
        const updated: WorktreeRecord = {
          ...kept,
          storageBytes,
          ...(pendingChangeId ? { pendingChangeId } : {}),
          updatedAt: now(),
        };
        await repository.moveWorktree(updated, [kept.state]).catch(() => false);
        return updated;
      }
    } catch {
      // Best-effort synchronization must never fail document mutations.
    }
    return kept;
  }

  /** Detects 3-way overlapping sheet cell edits when OT silently resolves LWW on the same cell. */
  function detectOverlappingSheetCells(beforeMain: unknown, afterMain: unknown, siblingDraft: unknown): string[] {
    const sheetsOf = (snap: unknown): Record<string, { name?: string; cellData?: Record<string, Record<string, unknown>> }> => {
      if (!snap || typeof snap !== "object") return {};
      const sheets = (snap as { sheets?: unknown }).sheets;
      return sheets && typeof sheets === "object" ? (sheets as Record<string, { name?: string; cellData?: Record<string, Record<string, unknown>> }>) : {};
    };
    const cellKeyVal = (cell: unknown): string => {
      if (!cell || typeof cell !== "object") return "";
      const c = cell as { v?: unknown; f?: unknown };
      if (c.f !== undefined && c.f !== null && c.f !== "") return `f:${String(c.f)}`;
      if (c.v !== undefined && c.v !== null && c.v !== "") return `v:${String(c.v)}`;
      return "";
    };
    const colLetter = (colIdx: number): string => {
      let n = colIdx + 1;
      let out = "";
      while (n > 0) {
        const rem = (n - 1) % 26;
        out = String.fromCharCode(65 + rem) + out;
        n = Math.floor((n - 1) / 26);
      }
      return out;
    };
    const baseSheets = sheetsOf(beforeMain);
    const mergedSheets = sheetsOf(afterMain);
    const draftSheets = sheetsOf(siblingDraft);
    const conflicts: string[] = [];
    const sheetIds = new Set([...Object.keys(baseSheets), ...Object.keys(mergedSheets), ...Object.keys(draftSheets)]);
    for (const sid of sheetIds) {
      const base = baseSheets[sid];
      const merged = mergedSheets[sid];
      const draft = draftSheets[sid];
      const sheetName = merged?.name ?? draft?.name ?? base?.name ?? sid;
      if (base && !merged && draft && JSON.stringify(base.cellData ?? {}) !== JSON.stringify(draft.cellData ?? {})) {
        conflicts.push(`${sheetName} (deleted on main)`);
        continue;
      }
      const baseCells = base?.cellData ?? {};
      const mergedCells = merged?.cellData ?? {};
      const draftCells = draft?.cellData ?? {};
      const rowKeys = new Set([...Object.keys(baseCells), ...Object.keys(mergedCells), ...Object.keys(draftCells)]);
      for (const rk of rowKeys) {
        const bRow = baseCells[rk] ?? {};
        const mRow = mergedCells[rk] ?? {};
        const dRow = draftCells[rk] ?? {};
        const colKeys = new Set([...Object.keys(bRow), ...Object.keys(mRow), ...Object.keys(dRow)]);
        for (const ck of colKeys) {
          const bVal = cellKeyVal(bRow[ck]);
          const mVal = cellKeyVal(mRow[ck]);
          const dVal = cellKeyVal(dRow[ck]);
          if (mVal !== bVal && dVal !== bVal && dVal !== mVal) {
            const rowNum = Number(rk) + 1;
            const colIdx = Number(ck);
            const label = Number.isFinite(rowNum) && Number.isFinite(colIdx) ? `${sheetName}!${colLetter(colIdx)}${rowNum}` : `${sheetName}[${rk},${ck}]`;
            conflicts.push(label);
            if (conflicts.length >= 10) return conflicts;
          }
        }
      }
    }
    return conflicts;
  }

  /** Re-evaluates all sibling active worktrees on the same file after a merge, surfacing any conflicts. */
  async function resyncSiblingWorktrees(
    context: ExecutionContext,
    mergedId: string,
    fileId: string,
    mergedDiff?: { fileKind?: string; beforeMain?: unknown; afterMain?: unknown },
  ): Promise<string[]> {
    if (!engine) return [];
    const caller = callerOf(context);
    const siblings = (await repository.worktrees(context.workspace, fileId))
      .filter((wt) => wt.id !== mergedId && (wt.state === "written" || wt.state === "submitted"));
    const conflictingIds: string[] = [];
    const at = now();
    for (const sibling of siblings) {
      const outcome = await evaluateWorktreeForSync(caller, sibling);
      let conflictMessage = outcome.conflict ? (outcome.message ?? "Merge conflict with the main document.") : undefined;
      if (!conflictMessage && mergedDiff?.fileKind === "sheet" && mergedDiff.beforeMain && mergedDiff.afterMain) {
        const draftRead = await engine.read(caller, { worktree: sibling.id, unit: sibling.file }).catch(() => undefined);
        if (draftRead) {
          const overlapping = detectOverlappingSheetCells(mergedDiff.beforeMain, mergedDiff.afterMain, draftRead.snapshot);
          if (overlapping.length > 0) {
            conflictMessage = `Conflicting edits on ${overlapping.slice(0, 5).join(", ")} with a recently merged change; open Review changes before confirming.`;
          }
        }
      }
      if (conflictMessage) conflictingIds.push(sibling.id);
      const updated: WorktreeRecord = {
        ...sibling,
        lastSyncedAt: at,
        siblingConflict: Boolean(conflictMessage),
        ...(conflictMessage ? { siblingConflictMessage: conflictMessage } : { siblingConflictMessage: undefined }),
        updatedAt: at,
      };
      await repository.moveWorktree(updated, [sibling.state]).catch(() => false);
      await options.pendingChanges?.()?.syncWorktreeStatus(context.workspace, sibling.id, {
        lastSyncedAt: at,
        conflictMessage: conflictMessage ?? null,
      }).catch(() => undefined);
    }
    return conflictingIds;
  }

  /** Makes the caller's worktree of a document from the main document as it is now, and records who began it. */
  async function begun(context: ExecutionContext, file: WorkspaceFile) {
    const caller = callerOf(context);
    const at = { worktree: randomUUID(), unit: file.id };
    const created = await needEngine().create(caller, at);
    const made: WorktreeRecord = {
      workspace: caller.workspace, id: at.worktree, file: file.id, state: "written", author: authorOf(context), scope: scopeOf(context),
      ...(context.delegation?.task ?? context.taskId ? { task: context.delegation?.task ?? context.taskId } : {}),
      baseRevision: created.baseRevision, written: { by: partyOf(context), at: now() }, updatedAt: now(),
    };
    await repository.addWorktree(made);
    await record(context, reviewEvents.created, file.id, made.id);
    await tell(context, reviewEvents.created, made, { kind: file.kind });
    return { made, created };
  }

  /**
   * The documents as a tool works on them: the main document, or for a call whose change is held, its author's
   * worktree. Every tool reads and submits through this, so none can forget the rule.
   */
  function routed(main: Collaboration): Collaboration {
    // What a call read a document from, so that its change goes back to the same place.
    const reads = new WeakMap<ExecutionContext, Map<string, string>>();
    const noted = (context: ExecutionContext, file: string, from: string) => {
      const known = reads.get(context) ?? new Map<string, string>();
      reads.set(context, known.set(file, from));
    };
    return {
      open: main.open,
      ...(main.readAtRevision ? { readAtRevision: main.readAtRevision } : {}),
      async read(caller, id) {
        const context = caller.context;
        // Where the organization offers no worktrees, a held agent reads the main document: only its writes are refused.
        if (!context || !await holds(context, id).catch((error: unknown) => { if (isNotOffered(error)) return false; throw error; })) return main.read(caller, id);
        const open = await repository.openWorktree(caller.workspace, id, authorOf(context), scopeOf(context));
        noted(context, id, open?.id ?? "");
        if (!open) return main.read(caller, id);
        const file = await fileOf(context, id);
        return { ...await needEngine().read(caller, { worktree: open.id, unit: id }), kind: file.kind };
      },
      async submit(caller, id, mutations, baseRevision, change) {
        const context = caller.context;
        if (!context || !await holds(context, id)) return main.submit(caller, id, mutations, baseRevision, change);
        if (!mutations.length) return baseRevision;
        // A worktree is written by those who may edit the document, as the main document is.
        if (!await documents.allowed(caller, id, "edit")) throw new WorkspaceError("forbidden", "You can view this document but not change it.");
        const drafts = needEngine();
        const file = await fileOf(context, id);
        const open = await repository.openWorktree(caller.workspace, id, authorOf(context), scopeOf(context));
        const from = reads.get(context)?.get(id);
        const again = () => new WorkspaceError("conflict", "The document changed while this ran. Run it again: it continues in your worktree.", { retryable: true });
        if (open) {
          // What was read from the main document cannot be written onto a draft that another call made meanwhile.
          if (from !== undefined && from !== open.id) throw again();
          const rev = await drafts.submit(caller, { worktree: open.id, unit: id }, mutations, baseRevision, change);
          await syncPendingChangeForWorktree(context, open, file);
          return rev;
        }
        const { made, created } = await begun(context, file);
        const at = { worktree: made.id, unit: id };
        // The change was made on the revision the call read. A main document that moved since is another content.
        if (created.baseRevision !== baseRevision) throw again();
        const rev = await drafts.submit(caller, at, mutations, created.revision, change);
        await syncPendingChangeForWorktree(context, made, file);
        return rev;
      },
    };
  }

  async function mergeInternal(
    context: ExecutionContext,
    input: { id: string; expectedRevision?: number; syncPending?: boolean },
  ): Promise<{
    worktree: DocumentWorktree;
    status: "merged" | "conflict";
    revision?: number;
    fileId: string;
    fileKind: string;
    fileName?: string;
    beforeSnapshot?: unknown;
    afterSnapshot?: unknown;
    message?: string;
    siblingConflicts: string[];
  }> {
    const kept = await found(context, input.id);
    noAgent(context, "merges a worktree");
    const setting = await repository.review(context.workspace, kept.file);
    if (!await merges(context, kept.file, setting)) {
      throw new WorkspaceError("forbidden", "A worktree is merged by whoever manages the document or by one of its reviewers, with edit access at that moment.", { detail: { resolution: "ask_resource_owner" } });
    }
    if (kept.state !== "submitted") throw new WorkspaceError("conflict", `This worktree is ${kept.state}; only a submitted one is merged.`);
    const drafts = needEngine();
    const caller = callerOf(context);
    const lock = await documents.lockState?.(caller.workspace, kept.file);
    if (lock?.locked) {
      throw new WorkspaceError("conflict", fileLockRefusalMessage(lock), {
        detail: { reason: "file_locked", lockReason: lock.lockReason ?? "manual", ...(lock.lockedForApprovalId ? { approvalId: lock.lockedForApprovalId } : {}) },
        retryable: false,
      });
    }
    if (input.expectedRevision !== undefined) {
      const { revision } = await collaboration!.open(caller, kept.file);
      if (revision !== input.expectedRevision) throw new WorkspaceError("conflict", `The document is at revision ${revision} now, not ${input.expectedRevision}. Look at the changes again.`, { detail: { revision } });
    }
    if (input.syncPending !== false) {
      await options.pendingChanges?.()?.assertWorktreeMergeAllowed?.(context, kept.id);
    }
    const file = await documents.find(caller, kept.file);
    const [beforeMain, beforeDraft] = await Promise.all([
      collaboration!.read(caller, kept.file).catch(() => undefined),
      drafts.read(caller, { worktree: kept.id, unit: kept.file }).catch(() => undefined),
    ]);
    const result = await drafts.merge(caller, { worktree: kept.id, unit: kept.file });
    if (result.status === "conflict") {
      return {
        worktree: await view(context, kept, setting),
        status: "conflict",
        fileId: kept.file,
        fileKind: file?.kind ?? "sheet",
        fileName: file?.name,
        beforeSnapshot: beforeMain?.snapshot,
        afterSnapshot: beforeDraft?.snapshot,
        message: result.message,
        siblingConflicts: [],
      };
    }
    const by = partyOf(context);
    const revision = result.status === "merged" ? result.revision : kept.baseRevision;
    if (result.status === "merged") {
      await documents.onExternalEdit?.(caller, kept.file, result.revision);
    }
    const afterMain = await collaboration!.read(caller, kept.file).catch(() => undefined);
    // Whoever merges without a review before has reviewed it by merging.
    const reviewed = kept.reviewed?.decision === "approved" ? kept.reviewed : { by, at: now(), decision: "approved" as const };
    const next = await moved({ ...kept, state: "merged", reviewed, merged: { by, at: now(), revision }, updatedAt: now() }, ["submitted"]);
    await record(context, reviewEvents.merged, kept.file, kept.id);
    await tell(context, reviewEvents.merged, next, { revision });
    if (result.status === "merged" && file) await events?.publish(context, officeEvents.changed.type, { id: file.id, kind: file.kind, capability: "office.worktree.merge", revision }, { subject: file.id });
    if (input.syncPending !== false) {
      const pendingPort = options.pendingChanges?.();
      if (pendingPort?.recordDirectWorktreeMerge) {
        await pendingPort.recordDirectWorktreeMerge(context, {
          worktreeId: kept.id,
          revision,
          fileId: kept.file,
          fileKind: file?.kind ?? "sheet",
          beforeSnapshot: beforeMain?.snapshot,
          afterSnapshot: afterMain?.snapshot ?? beforeDraft?.snapshot,
        }).catch(() => undefined);
      } else {
        await pendingPort?.syncWorktreeStatus(context.workspace, kept.id, {
          status: "confirmed",
          confirmedAt: now(),
        }).catch(() => undefined);
      }
    }
    const siblingConflicts = await resyncSiblingWorktrees(context, kept.id, kept.file, {
      fileKind: file?.kind,
      beforeMain: beforeMain?.snapshot,
      afterMain: afterMain?.snapshot ?? beforeDraft?.snapshot,
    });
    return {
      worktree: await view(context, next, setting),
      status: "merged",
      revision,
      fileId: kept.file,
      fileKind: file?.kind ?? "sheet",
      fileName: file?.name,
      beforeSnapshot: beforeMain?.snapshot,
      afterSnapshot: afterMain?.snapshot ?? beforeDraft?.snapshot,
      siblingConflicts,
    };
  }

  async function sweepStale(workspace: string, asOfMs = now()): Promise<StaleSweepResult> {
    const listAll = repository.listAllWorktrees;
    if (!listAll) return { checked: 0, resynced: 0, reminded: 0, discarded: 0, remindedIds: [], discardedIds: [] };
    const resyncDays = await configuration?.value<number>(WORKTREE_STALE_RESYNC_DAYS_SETTING, placesOf(workspace)).catch(() => undefined)
      ?? DEFAULT_WORKTREE_STALE_RESYNC_DAYS;
    const discardDays = await configuration?.value<number>(WORKTREE_STALE_DISCARD_DAYS_SETTING, placesOf(workspace)).catch(() => undefined)
      ?? DEFAULT_WORKTREE_STALE_DISCARD_DAYS;
    const active = await listAll(workspace, ["written", "submitted"]);
    const systemCtx: ExecutionContext = {
      workspace,
      actor: SYSTEM_ACTOR,
      scopes: ["read", "write"],
      channel: "automation",
      requestId: randomUUID(),
    };
    let resynced = 0;
    let reminded = 0;
    let discarded = 0;
    const remindedIds: string[] = [];
    const discardedIds: string[] = [];

    for (const wt of active) {
      const originAt = Math.max(wt.written.at, wt.submitted?.at ?? 0);
      const ageMs = asOfMs - originAt;
      const ownership = await fileOwnership(workspace, wt.file, wt.written.by.id);
      const ownerId = ownership.humanOwnerId;
      const caller = { workspace, user: ownerId, context: systemCtx };

      if (ageMs >= discardDays * DAY_MS) {
        if (engine) await engine.discard(caller, wt.id).catch(() => undefined);
        const next: WorktreeRecord = {
          ...wt,
          state: "discarded",
          discarded: { by: { id: SYSTEM_ACTOR.id, name: SYSTEM_ACTOR.name, kind: "system" }, at: asOfMs },
          updatedAt: asOfMs,
        };
        const changed = await repository.moveWorktree(next, ["written", "submitted"]);
        if (!changed) continue;
        await record(systemCtx, reviewEvents.staleDiscarded, wt.file, wt.id);
        await tell(systemCtx, reviewEvents.discarded, next, { reason: "stale_expired" });
        const pendingPort = options.pendingChanges?.();
        if (pendingPort?.recordWorktreeExpired) {
          await pendingPort.recordWorktreeExpired(systemCtx, wt.id, asOfMs).catch(() => undefined);
        } else {
          await pendingPort?.syncWorktreeStatus(workspace, wt.id, {
            status: "expired",
            discardedAt: asOfMs,
            decisionLabel: { kind: "expired", weight: "low", recordedAt: asOfMs },
          }).catch(() => undefined);
        }
        const actorLabel = wt.written.by.agent?.name ?? wt.written.by.app?.name ?? wt.written.by.name;
        await notifications?.notify(systemCtx, {
          recipients: [ownerId],
          includeActor: true,
          app: "office",
          category: "review",
          key: `office.worktree.stale.discarded:${wt.id}`,
          title: { id: "office.review.staleDiscardedTitle" },
          body: { id: "office.review.staleDiscardedBody", params: { days: discardDays } },
          link: `/#/file/${encodeURIComponent(wt.file)}`,
          resource: wt.pendingChangeId ? { type: "copilot.pending_change", id: wt.pendingChangeId } : { type: WORKTREE, id: wt.id },
          attention: {
            kind: "copilot.worktree.stale",
            level: "P3",
            decision: false,
            requiresDetailReview: false,
            account: `Unconfirmed agent draft by ${actorLabel} expired after ${discardDays} days and was discarded without changing the document.`,
            facts: {
              kind: "document",
              summaryLines: [`Expired after ${discardDays} days without confirmation`, "Draft discarded cleanly; main document unchanged"],
            },
            provenance: {
              triggerKind: "routine",
              sourceKind: WORKTREE,
              sourceId: wt.id,
              sourceLabel: actorLabel,
              outsideOrg: false,
              suggestedByContent: false,
            },
            effect: {
              summary: `Draft discarded after ${discardDays} days of inactivity.`,
              canUndo: false,
              undoNote: "Expired drafts cannot be restored; ask the agent to generate a fresh draft if needed.",
            },
            secondLevelLinks: [{ kind: "document", label: "Open document", href: `/#/file/${encodeURIComponent(wt.file)}` }],
            canUndo: false,
          },
        }).catch(() => undefined);
        discarded += 1;
        discardedIds.push(wt.id);
        continue;
      }

      if (ageMs >= resyncDays * DAY_MS) {
        let conflictMessage: string | undefined;
        if (engine) {
          const outcome = await evaluateWorktreeForSync(caller, wt);
          if (outcome.conflict) conflictMessage = outcome.message ?? "Merge conflict with the main document.";
        }
        const firstReminder = wt.remindedAt === undefined;
        const next: WorktreeRecord = {
          ...wt,
          lastSyncedAt: asOfMs,
          remindedAt: wt.remindedAt ?? asOfMs,
          siblingConflict: Boolean(conflictMessage),
          ...(conflictMessage ? { siblingConflictMessage: conflictMessage } : { siblingConflictMessage: undefined }),
          updatedAt: asOfMs,
        };
        await repository.moveWorktree(next, [wt.state]).catch(() => false);
        await options.pendingChanges?.()?.syncWorktreeStatus(workspace, wt.id, {
          lastSyncedAt: asOfMs,
          remindedAt: next.remindedAt,
          conflictMessage: conflictMessage ?? null,
        }).catch(() => undefined);
        resynced += 1;
        if (firstReminder) {
          await record(systemCtx, reviewEvents.staleReminded, wt.file, wt.id);
          await tell(systemCtx, reviewEvents.staleReminded, next);
          const actorLabel = wt.written.by.agent?.name ?? wt.written.by.app?.name ?? wt.written.by.name;
          const actions = wt.pendingChangeId
            ? [
              { id: "confirm", label: "Confirm", capability: "copilot.pendingchange.confirm", input: { id: wt.pendingChangeId }, fingerprint: "pending", primary: true, style: "primary" as const },
              { id: "discard", label: "Discard", capability: "copilot.pendingchange.discard", input: { id: wt.pendingChangeId }, fingerprint: "pending", destructive: true, style: "destructive" as const },
            ]
            : [];
          await notifications?.notify(systemCtx, {
            recipients: [ownerId],
            includeActor: true,
            app: "office",
            category: "review",
            key: `office.worktree.stale.reminded:${wt.id}`,
            title: { id: "office.review.staleReminderTitle" },
            body: { id: "office.review.staleReminderBody", params: { days: resyncDays } },
            link: `/#/file/${encodeURIComponent(wt.file)}`,
            resource: wt.pendingChangeId ? { type: "copilot.pending_change", id: wt.pendingChangeId } : { type: WORKTREE, id: wt.id },
            attention: {
              kind: "copilot.worktree.stale",
              level: "P2",
              decision: true,
              requiresDetailReview: Boolean(conflictMessage),
              actions,
              account: conflictMessage
                ? `Agent draft by ${actorLabel} has waited ${resyncDays} days and now conflicts with main: ${conflictMessage}`
                : `Agent draft by ${actorLabel} has waited ${resyncDays} days and was re-synced against main; it will expire after ${discardDays} days.`,
              facts: {
                kind: "document",
                summaryLines: [
                  conflictMessage ? `Merge conflict: ${conflictMessage}` : `Re-synced against main after ${resyncDays} days`,
                  `Automatically discarded after ${discardDays} days if unconfirmed`,
                ],
              },
              provenance: {
                triggerKind: "routine",
                sourceKind: WORKTREE,
                sourceId: wt.id,
                sourceLabel: actorLabel,
                outsideOrg: false,
                suggestedByContent: false,
              },
              effect: {
                summary: conflictMessage ?? `Pending agent draft expires after ${discardDays} days.`,
                ...(conflictMessage ? { conflicts: [conflictMessage] } : {}),
                canUndo: true,
                undoNote: "Confirmed document changes can be undone in one step.",
              },
              secondLevelLinks: [{ kind: "diff", label: "Review draft", href: `/#/file/${encodeURIComponent(wt.file)}` }],
              canUndo: true,
            },
          }).catch(() => undefined);
          reminded += 1;
          remindedIds.push(wt.id);
        }
      }
    }

    return { checked: active.length, resynced, reminded, discarded, remindedIds, discardedIds };
  }

  async function worktreeStorageSummary(workspace: string): Promise<WorktreeStorageSummary> {
    const listAll = repository.listAllWorktrees;
    if (!listAll) return { totalBytes: 0, activeCount: 0, staleCount: 0, byOwner: [], byDrive: [] };
    const active = await listAll(workspace, ["written", "submitted"]);
    const resyncDays = await configuration?.value<number>(WORKTREE_STALE_RESYNC_DAYS_SETTING, placesOf(workspace)).catch(() => undefined)
      ?? DEFAULT_WORKTREE_STALE_RESYNC_DAYS;
    const cutoff = now() - resyncDays * DAY_MS;
    const ownerTotals = new Map<string, { bytes: number; count: number }>();
    const driveTotals = new Map<string, { bytes: number; count: number }>();
    let totalBytes = 0;
    let staleCount = 0;
    const systemCtx: ExecutionContext = { workspace, actor: SYSTEM_ACTOR, scopes: ["read"], channel: "automation", requestId: randomUUID() };

    for (const wt of active) {
      let bytes = wt.storageBytes ?? 0;
      if (bytes <= 0 && engine) {
        const read = await engine.read({ workspace, user: wt.written.by.id, context: systemCtx }, { worktree: wt.id, unit: wt.file }).catch(() => undefined);
        if (read) bytes = snapshotByteLength(read.snapshot);
      }
      const ownership = await fileOwnership(workspace, wt.file, wt.written.by.id);
      totalBytes += bytes;
      if (Math.max(wt.written.at, wt.submitted?.at ?? 0) <= cutoff) staleCount += 1;
      if (ownership.sharedDriveId) {
        const cur = driveTotals.get(ownership.sharedDriveId) ?? { bytes: 0, count: 0 };
        cur.bytes += bytes;
        cur.count += 1;
        driveTotals.set(ownership.sharedDriveId, cur);
      } else {
        const cur = ownerTotals.get(ownership.humanOwnerId) ?? { bytes: 0, count: 0 };
        cur.bytes += bytes;
        cur.count += 1;
        ownerTotals.set(ownership.humanOwnerId, cur);
      }
    }

    const byOwner = [...ownerTotals.entries()]
      .map(([userId, stat]) => ({ userId, bytes: stat.bytes, count: stat.count }))
      .sort((a, b) => b.bytes - a.bytes || a.userId.localeCompare(b.userId));
    const byDrive = [...driveTotals.entries()]
      .map(([driveId, stat]) => ({ driveId, bytes: stat.bytes, count: stat.count }))
      .sort((a, b) => b.bytes - a.bytes || a.driveId.localeCompare(b.driveId));
    return { totalBytes, activeCount: active.length, staleCount, byOwner, byDrive };
  }

  /** Gives a worktree up: its author, or a person who may merge. Nothing of it reaches the main document. */
  async function discardInternal(context: ExecutionContext, id: string, syncPending: boolean): Promise<DocumentWorktree> {
    const kept = await found(context, id);
    const setting = await repository.review(context.workspace, kept.file);
    if (kept.author !== authorOf(context) && !await merges(context, kept.file, setting)) {
      throw new WorkspaceError("forbidden", "A worktree is discarded by whoever wrote it, or by a person who may merge it.", { detail: { resolution: "ask_resource_owner" } });
    }
    if (kept.state !== "written" && kept.state !== "submitted") throw new WorkspaceError("conflict", `This worktree is ${kept.state} already.`);
    await needEngine().discard(callerOf(context), kept.id);
    const next = await moved({ ...kept, state: "discarded", discarded: { by: partyOf(context), at: now() }, updatedAt: now() }, ["written", "submitted"]);
    await record(context, reviewEvents.discarded, kept.file, kept.id);
    await tell(context, reviewEvents.discarded, next);
    if (syncPending) {
      const pendingPort = options.pendingChanges?.();
      if (pendingPort?.recordDirectWorktreeDiscard) {
        await pendingPort.recordDirectWorktreeDiscard(context, kept.id).catch(() => undefined);
      } else {
        await pendingPort?.syncWorktreeStatus(context.workspace, kept.id, {
          status: "discarded",
          discardedAt: now(),
        }).catch(() => undefined);
      }
    }
    return view(context, next, setting);
  }

  const service = {
    holds, routed, sweepStale, worktreeStorageSummary,

    async setting(context: ExecutionContext, id: string) { return settingOf(context, await fileOf(context, id)); },

    async update(context: ExecutionContext, input: DocumentReviewUpdate): Promise<DocumentReviewSetting> {
      const file = await fileOf(context, input.id);
      noAgent(context, "changes whether agent changes need review");
      if (!await manages(context, file.id)) {
        throw new WorkspaceError("forbidden", "Only the document's owner, or whoever manages it in a shared drive, changes whether agent changes need review. Edit access does not include it.", { detail: { resolution: "ask_resource_owner" } });
      }
      const kept = await repository.review(context.workspace, file.id);
      const enabled = input.enabled ?? kept?.enabled ?? false;
      const reviewers = [...new Set(input.reviewers ?? kept?.reviewers ?? [])];
      if (reviewers.length > 50) throw new WorkspaceError("invalid_input", "A document has at most 50 reviewers.");
      // Turning it off, or naming reviewers, is always possible; turning it on needs somewhere to keep the changes.
      if (enabled && !kept?.enabled) {
        const limit = await limitOf(context.workspace, file.kind);
        if (limit) throw new WorkspaceError(limit === "not_offered" ? "not_enabled" : "unsupported", reviewLimits[limit], { detail: { limit } });
      }
      const version = kept?.version ?? 0;
      if (input.expectedVersion !== version) throw new WorkspaceError("conflict", "Someone changed this setting meanwhile. Read it again.");
      const at = now();
      const next: DocumentReviewRecord = {
        workspace: context.workspace, file: file.id, enabled, reviewers, version: version + 1, updatedAt: at, updatedBy: context.actor.id,
        ...(kept?.enabled && !enabled ? { disabledAt: at } : kept?.disabledAt !== undefined ? { disabledAt: kept.disabledAt } : {}),
      };
      if (!await repository.saveReview(next, version)) throw new WorkspaceError("conflict", "Someone changed this setting meanwhile. Read it again.");
      await record(context, reviewEvents.changed, file.id);
      await events?.publish(context, reviewEvents.changed, { id: file.id, kind: file.kind, enabled, reviewers, version: next.version }, { subject: file.id });
      return settingOf(context, file);
    },

    async list(context: ExecutionContext, id: string): Promise<DocumentWorktree[]> {
      const file = await fileOf(context, id);
      const setting = await repository.review(context.workspace, file.id);
      return Promise.all((await repository.worktrees(context.workspace, file.id)).map((kept) => view(context, kept, setting)));
    },

    /** The explicitly selected draft, never main or another agent's automatically chosen branch. */
    async readDraft(context: ExecutionContext, file: string, id: string) {
      const check = async () => {
        const kept = await found(context, id);
        if (kept.file !== file) throw new WorkspaceError("not_found", "This worktree does not belong to the document.");
        await documents.protect?.(callerOf(context), file, "export");
        if (!await readsWorktree(documents, context, kept, await repository.review(context.workspace, file))) {
          throw new WorkspaceError("forbidden", worktreeHidden);
        }
        return kept;
      };
      await check();
      const data = await needEngine().read(callerOf(context), { worktree: id, unit: file });
      await check();
      return { kind: (await fileOf(context, file)).kind, ...data };
    },

    async read(context: ExecutionContext, id: string): Promise<DocumentWorktree> {
      const kept = await found(context, id);
      return view(context, kept, await repository.review(context.workspace, kept.file));
    },

    /**
     * The caller's worktree of a document, made when it has none: for an agent that works in the document through a
     * collaboration session instead of the tools, which needs the worktree's id to open it (AGP-053).
     */
    async open(context: ExecutionContext, id: string): Promise<DocumentWorktree> {
      const file = await fileOf(context, id);
      if (!await holds(context, file.id)) throw new WorkspaceError("invalid_input", "Your changes to this document go to the main document: it keeps no worktree for you.");
      if (!await documents.allowed(callerOf(context), file.id, "edit")) throw new WorkspaceError("forbidden", "Writing a worktree of this document requires edit access to it.", { detail: { resolution: "ask_resource_owner" } });
      const open = await repository.openWorktree(context.workspace, file.id, authorOf(context), scopeOf(context)) ?? (await begun(context, file)).made;
      // An agent driving a browser works in it on the page that names its delegation (AGP-053).
      return { ...await view(context, open, await repository.review(context.workspace, file.id)), page: agentPage(file.id) };
    },

    async preview(context: ExecutionContext, id: string, content = false): Promise<WorktreePreview> {
      const kept = await found(context, id);
      const setting = await repository.review(context.workspace, kept.file);
      if (content && !await seesMerge(documents, context, kept, setting)) {
        const message = isAutonomousOrAgentCall(context) ? "An agent reads only the worktree it is the author of. Ask without content to see whether this one fits." : mergeHidden;
        throw new WorkspaceError("forbidden", message, { detail: { resolution: "ask_resource_owner" } });
      }
      const caller = callerOf(context);
      const { revision } = await collaboration?.open(caller, kept.file) ?? { revision: kept.baseRevision };
      if (kept.state === "merged") return { id: kept.id, file: kept.file, status: "merged", revision };
      if (kept.state !== "submitted") throw new WorkspaceError("conflict", `This worktree is ${kept.state}; only a submitted one is evaluated, since its changes are frozen then.`);
      const evaluation = await needEngine().evaluate(caller, { worktree: kept.id, unit: kept.file }, content);
      if (content && !isAutonomousOrAgentCall(context) && await merges(context, kept.file, setting)) {
        await options.pendingChanges?.()?.markWorktreeDetailOpened?.(context, kept.id, true).catch(() => undefined);
      }
      return {
        id: kept.id, file: kept.file, status: evaluation.status, revision,
        ...(evaluation.status === "fits" ? { behind: evaluation.behind, ...(evaluation.content !== undefined ? { content: evaluation.content } : {}) } : {}),
        ...(evaluation.status === "conflict" ? { message: evaluation.message } : {}),
      };
    },

    /** Asks for review. Its author does, an agent included, or a person who may edit the document. */
    async submit(context: ExecutionContext, id: string): Promise<DocumentWorktree> {
      const kept = await found(context, id);
      const own = kept.author === authorOf(context);
      if (!own && (isAutonomousOrAgentCall(context) || !await documents.allowed(callerOf(context), kept.file, "edit"))) {
        throw new WorkspaceError("forbidden", "A worktree is submitted by whoever wrote it, or by a person who may edit the document.", { detail: { resolution: "ask_resource_owner" } });
      }
      if (kept.state !== "written") throw new WorkspaceError("conflict", `This worktree is ${kept.state}; only one being written is submitted.`);
      await needEngine().ready(callerOf(context), kept.id);
      const next = await moved({ ...kept, state: "submitted", submitted: { by: partyOf(context), at: now() }, updatedAt: now() }, ["written"]);
      await record(context, reviewEvents.submitted, kept.file, kept.id);
      await tell(context, reviewEvents.submitted, next);
      const file = await fileOf(context, kept.file);
      const synced = await syncPendingChangeForWorktree(context, next, file);
      return view(context, synced, await repository.review(context.workspace, kept.file));
    },

    /** A reviewer's word on a submitted worktree. Asking for changes gives it back to its author. */
    async review(context: ExecutionContext, input: { id: string; decision: "approved" | "changes_requested"; note?: string }): Promise<DocumentWorktree> {
      const kept = await found(context, input.id);
      noAgent(context, "reviews a worktree");
      const setting = await repository.review(context.workspace, kept.file);
      if (!await merges(context, kept.file, setting)) {
        throw new WorkspaceError("forbidden", "A worktree is reviewed by whoever manages the document or by one of its reviewers, with edit access.", { detail: { resolution: "ask_resource_owner" } });
      }
      if (kept.state !== "submitted") throw new WorkspaceError("conflict", `This worktree is ${kept.state}; only a submitted one is reviewed.`);
      const note = input.note?.trim().slice(0, 2000);
      const reviewed = { by: partyOf(context), at: now(), decision: input.decision, ...(note ? { note } : {}) };
      if (input.decision === "changes_requested") await needEngine().reopen(callerOf(context), kept.id);
      const next = await moved({ ...kept, state: input.decision === "approved" ? "submitted" : "written", reviewed, updatedAt: now() }, ["submitted"]);
      await record(context, reviewEvents.reviewed, kept.file, kept.id);
      await tell(context, reviewEvents.reviewed, next, { decision: input.decision });
      if (input.decision === "changes_requested") {
        await options.pendingChanges?.()?.syncWorktreeStatus(context.workspace, kept.id, { status: "changes_requested" }).catch(() => undefined);
      }
      return view(context, next, setting);
    },

    async merge(context: ExecutionContext, input: { id: string; expectedRevision?: number }): Promise<DocumentWorktree> {
      const outcome = await mergeInternal(context, { ...input, syncPending: true });
      if (outcome.status === "conflict") {
        throw new WorkspaceError("conflict", `The changes do not fit the document as it is now: ${outcome.message}`);
      }
      return outcome.worktree;
    },

    async discard(context: ExecutionContext, id: string): Promise<DocumentWorktree> {
      return discardInternal(context, id, true);
    },

    /** Marks a worktree as edited directly by a person (preference-pair signal when confirmed). */
    async markHumanDraftEdit(workspace: string, worktreeId: string): Promise<void> {
      const kept = await repository.worktree(workspace, worktreeId);
      if (!kept || kept.editedByPerson) return;
      await repository.moveWorktree({ ...kept, editedByPerson: true, updatedAt: now() }, [kept.state]).catch(() => false);
      await options.pendingChanges?.()?.markWorktreeEditedByPerson(workspace, worktreeId).catch(() => undefined);
    },

    /** Cross-module port consumed by Copilot's unified Pending Changes service. */
    pendingChangePort(): PendingChangeWorktreePort {
      return {
        async mergeWorktree(context, worktreeId, opts) {
          const kept = await found(context, worktreeId);
          // Auto-submit a written worktree right before a human confirms it via Pending Changes.
          if (kept.state === "written") {
            noAgent(context, "merges a worktree");
            await service.submit(context, worktreeId);
          }
          const outcome = await mergeInternal(context, { id: worktreeId, expectedRevision: opts?.expectedRevision, syncPending: false });
          return {
            status: outcome.status,
            ...(outcome.revision !== undefined ? { revision: outcome.revision } : {}),
            fileId: outcome.fileId,
            fileKind: outcome.fileKind,
            ...(outcome.fileName ? { fileName: outcome.fileName } : {}),
            ...(outcome.beforeSnapshot !== undefined ? { beforeSnapshot: outcome.beforeSnapshot } : {}),
            ...(outcome.afterSnapshot !== undefined ? { afterSnapshot: outcome.afterSnapshot } : {}),
            ...(outcome.message ? { message: outcome.message } : {}),
            ...(outcome.siblingConflicts.length ? { siblingConflicts: outcome.siblingConflicts } : {}),
          };
        },
        async requestChangesWorktree(context, worktreeId, note) {
          const kept = await found(context, worktreeId);
          if (kept.state === "submitted") {
            await service.review(context, { id: worktreeId, decision: "changes_requested", note });
          } else if (kept.state === "written") {
            noAgent(context, "asks for changes on a worktree");
            const reviewed = { by: partyOf(context), at: now(), decision: "changes_requested" as const, note: note.trim().slice(0, 2000) };
            await moved({ ...kept, reviewed, updatedAt: now() }, ["written"]);
          } else {
            throw new WorkspaceError("conflict", `This worktree is ${kept.state} and cannot accept revision requests.`);
          }
        },
        async discardWorktree(context, worktreeId) {
          await discardInternal(context, worktreeId, false);
        },
        async previewWorktree(context, worktreeId, includeContent = false) {
          const kept = await found(context, worktreeId);
          const file = await fileOf(context, kept.file);
          const caller = callerOf(context);
          const [mainData, draftData] = await Promise.all([
            collaboration!.read(caller, kept.file),
            needEngine().read(caller, { worktree: kept.id, unit: kept.file }),
          ]);
          const storageBytes = snapshotByteLength(draftData.snapshot);
          if (kept.state === "submitted") {
            const p = await service.preview(context, worktreeId, includeContent);
            return {
              status: p.status,
              revision: p.revision,
              fileId: file.id,
              fileKind: file.kind,
              fileName: file.name,
              ...(p.message ? { message: p.message } : {}),
              beforeSnapshot: mainData.snapshot,
              afterSnapshot: p.content ?? draftData.snapshot,
              storageBytes,
            };
          }
          return {
            status: kept.state === "merged" ? "merged" : (kept.siblingConflict ? "conflict" : "fits"),
            revision: mainData.revision,
            fileId: file.id,
            fileKind: file.kind,
            fileName: file.name,
            ...(kept.siblingConflictMessage ? { message: kept.siblingConflictMessage } : {}),
            beforeSnapshot: mainData.snapshot,
            afterSnapshot: draftData.snapshot,
            storageBytes,
          };
        },
        async applyDraftEdit(context, worktreeId, editedSnapshot) {
          noAgent(context, "edits an agent's draft before confirming");
          const kept = await found(context, worktreeId);
          const file = await fileOf(context, kept.file);
          const caller = callerOf(context);
          if (!await documents.allowed(caller, file.id, "edit")) {
            throw new WorkspaceError("forbidden", "Editing this draft requires edit access to the document.");
          }
          const drafts = needEngine();
          const wasSubmitted = kept.state === "submitted";
          if (wasSubmitted) {
            await drafts.reopen(caller, kept.id);
            await moved({ ...kept, state: "written", updatedAt: now() }, ["submitted"]);
          }
          const [mainData, draftData] = await Promise.all([
            collaboration!.read(caller, file.id),
            drafts.read(caller, { worktree: kept.id, unit: file.id }),
          ]);
          const license = options.license ?? "";
          const { mutations } = await recordSnapshotApplyMutations(license, file, draftData.snapshot, editedSnapshot);
          if (mutations.length > 0) {
            await drafts.submit(caller, { worktree: kept.id, unit: file.id }, mutations, draftData.revision, { capability: "copilot.pendingchange.confirm", kind: file.kind });
          }
          const updatedDraft = await drafts.read(caller, { worktree: kept.id, unit: file.id });
          const storageBytes = snapshotByteLength(updatedDraft.snapshot);
          const latestRecord = await repository.worktree(context.workspace, kept.id) ?? kept;
          const marked: WorktreeRecord = { ...latestRecord, editedByPerson: true, storageBytes, updatedAt: now() };
          await repository.moveWorktree(marked, [latestRecord.state]).catch(() => false);
          if (wasSubmitted) {
            await drafts.ready(caller, kept.id);
            await moved({ ...marked, state: "submitted", updatedAt: now() }, ["written"]);
          }
          const facts = computeDocumentFacts(file.kind, mainData.snapshot, updatedDraft.snapshot);
          return {
            fileId: file.id,
            fileKind: file.kind,
            storageBytes,
            facts,
            beforeSnapshot: mainData.snapshot,
            afterSnapshot: updatedDraft.snapshot,
          };
        },
        async restoreFileSnapshot(context, fileId, snapshot, reason, opts) {
          return restoreSnapshotToMain({
            documents,
            collaboration,
            license: options.license ?? "",
            context,
            fileId,
            snapshot,
            reason,
            ...(opts?.expectedCurrentRevision !== undefined ? { expectedCurrentRevision: opts.expectedCurrentRevision } : {}),
          });
        },
        worktreeStorageSummary,
        async siblingWorktreeInfo(workspaceId, fileId, excludeWorktreeId) {
          const all = await repository.worktrees(workspaceId, fileId);
          const self = all.find((wt) => wt.id === excludeWorktreeId);
          const siblings = all.filter((wt) => wt.id !== excludeWorktreeId && (wt.state === "written" || wt.state === "submitted"));
          return {
            count: siblings.length,
            hasConflict: Boolean(self?.siblingConflict) || siblings.some((wt) => Boolean(wt.siblingConflict)),
          };
        },
      };
    },
  };

  return service;
}
