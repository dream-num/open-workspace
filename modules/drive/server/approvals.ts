import { createHash, randomUUID } from "node:crypto";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  FILE_APPROVAL_HISTORY_KINDS, FILE_APPROVAL_MODES, FILE_APPROVAL_STATUSES, FILE_APPROVAL_STEP_DECISIONS,
  FILE_APPROVAL_TARGET_KINDS, FILE_LOCK_REASONS, fileLockRefusalMessage, formatApprovalSummary,
  type DriveApprovalPolicy, type FileApprovalHistoryEntry, type FileApprovalHistoryKind, type FileApprovalMode,
  type FileApprovalStatus, type FileApprovalStepView, type FileApprovalTarget, type FileApprovalView,
  type FileLockReason, type FileLockState, type FileLockSummary, type FileVersionApprovalStamp,
  type FileVersionEntry, type FileVersionsAndApprovals,
} from "@open-workspace/core/drive-approvals";
import { WorkspaceError } from "@open-workspace/core/errors";
import { contentRevision, fileRef, isContainer, isTrashed, type FileView } from "@open-workspace/core/files";
import { requestPage } from "@open-workspace/core/request";
import { agentCall } from "@open-workspace/server-core/agents";
import { noteAudit } from "@open-workspace/server-core/audit";
import { isInOwnConversation, isInQueuedOwnConversation, type Capability } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { callerOf, type Caller } from "@open-workspace/server-core/documents";
import type { ApprovalRoleResolver, DriveApprovalsPort } from "@open-workspace/server-core/drive-approvals";
import type { DecisionIdentityPort, DecisionSourcePort } from "@open-workspace/server-core/decisions";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Requests } from "@open-workspace/server-core/requests";
import type { FilesAccess } from "./access.ts";
import type { Announce } from "./documents.ts";
import type {
  FilesRepository, OwnedFile, StoredContent, StoredFileApproval, StoredFileApprovalHistory,
  StoredFileApprovalStep, StoredFileLock, StoredFileVersion,
} from "./repository.ts";
import { isMounted } from "./sources.ts";

/*
 * Drive file approvals (BP55 Step 1, Part B.1):
 * - Works on any Drive file (doc, smartdoc, sheet, slide, base, board, pdf, image, or Office upload).
 * - Supports one or more approvers in parallel or sequential order, optional message, due date, and lockOnRequest.
 * - Resolves approver targets: user, group, manager, department_head (via BP51 directory port), extensible role,
 *   and external email (gated by `drive.approvals.allowExternalApprovers`).
 * - Enforces per-organization, per-department, and per-group settings (`drive.approvals.requestAllowed`,
 *   `drive.approvals.allowExternalApprovers`).
 * - Version-bound approvals: records exact file version when requested; any edit during active review resets
 *   all already-given approvals back to pending bound to the new version, records history, and emits
 *   `drive.approval.reset` in the same transaction.
 * - Locking: locks on request when `lockOnRequest: true` and automatically locks on full approval completion.
 *   Locked files refuse edits, saves, uploads, renames, moves, trashing and deletion with 409 conflict.
 * - Audited unlock: requires editor permission on the file, writes an explicit audit trail + history entry,
 *   emits `drive.file.unlocked`, and subsequent edits create version N+1 leaving completed approvals attached
 *   permanently to version N.
 * - Integrates with AP3's request service for phone/link decisions and expiry tracking, and exposes
 *   `DRIVE_APPROVALS_PORT` for Wave 2's `modules/approvals` hub.
 */

export const DRIVE_APPROVAL_REQUEST_ALLOWED = "drive.approvals.requestAllowed";
export const DRIVE_APPROVAL_ALLOW_EXTERNAL = "drive.approvals.allowExternalApprovers";

export const driveApprovalSettings: ServerConfigDefinition[] = [{
  key: DRIVE_APPROVAL_REQUEST_ALLOWED,
  version: 1,
  type: "boolean",
  label: "Allow requesting file approvals",
  description: "Allow people in this organization, department or group to request approvals on Drive files. Existing approval records remain visible.",
  default: true,
  scopes: ["organization", "department", "group"],
  narrows: true,
  restrictiveUnorderedGroups: true,
  effect: "live",
}, {
  key: DRIVE_APPROVAL_ALLOW_EXTERNAL,
  version: 1,
  type: "boolean",
  label: "Allow external file approvers",
  description: "Allow people outside the organization (guests or external email addresses) to be assigned as approvers on Drive files. Off by default.",
  default: false,
  scopes: ["organization", "department", "group"],
  restrictiveUnorderedGroups: true,
  effect: "live",
}];

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_APPROVERS = 25;
const MAX_MESSAGE = 2_000;
const MAX_COMMENT = 2_000;

export interface DriveApprovalsOptions {
  repository: FilesRepository;
  access: FilesAccess;
  announce: Announce;
  configuration: ConfigurationService;
  memberships?: Memberships;
  requests?: Requests;
  decisionSource?: () => DecisionSourcePort | undefined;
  decisionIdentity?: () => DecisionIdentityPort | undefined;
  now?: () => number;
}

export interface FileApprovalService {
  port: DriveApprovalsPort;
  capabilities: Capability[];
  /** Throws 409 conflict when the file is currently locked against mutations. */
  assertUnlocked(workspace: string, fileId: string, store?: FilesRepository): Promise<void>;
  /** Returns active lock summary if currently locked, else undefined. */
  lockSummary(workspace: string, fileId: string, store?: FilesRepository): Promise<FileLockSummary | undefined>;
  /** Attaches lock summaries to visible Drive file views (only when locked). */
  enrichViews(workspace: string, views: FileView[]): Promise<FileView[]>;
  /** Enrich an already visible file. Empty lists need no additional permission or people lookups. */
  forView(context: ExecutionContext, view: FileView): Promise<FileApprovalView[]>;
  /** Records a file content edit inside an open Drive transaction, bumps version, and resets active approvals. */
  onFileEditedInTransaction(
    store: FilesRepository,
    caller: Caller,
    file: OwnedFile | { id: string; kind: string; name: string; owner?: string; createdAt: number; savedAt?: number; size?: number },
    options?: { contentHash?: string; size?: number; collabRevision?: number; now?: number },
  ): Promise<{ version: StoredFileVersion; resetRequestsToWithdraw: string[]; resetApprovalIds: string[] }>;
  /** Post-commit hook to withdraw old AP3 requests and issue fresh ones after an edit resets active approvals. */
  syncAfterEditReset(caller: Caller, file: { id: string; name: string }, resetRequestsToWithdraw: string[], resetApprovalIds: string[]): Promise<void>;
  /** Synchronous handler for collaborative edits committed outside Drive's direct save path (e.g. Office tools). */
  onExternalEdit(caller: Caller, fileId: string, collabRevision: number, contentHash?: string): Promise<void>;
}

function contentHashOf(stored: StoredContent | undefined): string | undefined {
  if (!stored) return undefined;
  if (stored.kind === "bytes") return stored.sha256;
  if (stored.body !== undefined) return createHash("sha256").update(stored.body).digest("hex");
  return undefined;
}

function contentSizeOf(stored: StoredContent | undefined, fallback?: number): number | undefined {
  if (!stored) return fallback;
  if (stored.kind === "bytes") return stored.size ?? fallback;
  if (stored.body !== undefined) return Buffer.byteLength(stored.body, "utf8");
  return fallback;
}

export function createDriveApprovals(options: DriveApprovalsOptions): FileApprovalService {
  const { repository, access, announce, configuration, memberships, requests } = options;
  const now = options.now ?? Date.now;
  let roleResolver: ApprovalRoleResolver | undefined;

  async function readPolicy(caller: Caller): Promise<DriveApprovalPolicy> {
    const places = placesOf(caller.workspace, caller.user);
    const requestAllowed = configuration.definition(DRIVE_APPROVAL_REQUEST_ALLOWED)
      ? await configuration.value<boolean>(DRIVE_APPROVAL_REQUEST_ALLOWED, places) !== false
      : true;
    const allowExternalApprovers = configuration.definition(DRIVE_APPROVAL_ALLOW_EXTERNAL)
      ? await configuration.value<boolean>(DRIVE_APPROVAL_ALLOW_EXTERNAL, places) === true
      : false;
    return {
      requestAllowed,
      allowExternalApprovers,
      ...(!requestAllowed ? { requestReason: "Your organization's policy does not allow requesting file approvals." } : {}),
      ...(!allowExternalApprovers ? { externalReason: "Your organization's policy does not allow external approvers." } : {}),
    };
  }

  async function peopleMap(workspace: string, userIds: Iterable<string>): Promise<Map<string, { id: string; name: string; email?: string }>> {
    const ids = [...new Set([...userIds].filter((id) => id && !id.startsWith("external:")))];
    const map = new Map<string, { id: string; name: string; email?: string }>();
    if (!ids.length || !memberships) return map;
    const found = await memberships.people(workspace, ids).catch(() => []);
    for (const person of found) {
      map.set(person.id, { id: person.id, name: person.name, ...(person.email ? { email: person.email } : {}) });
    }
    return map;
  }

  function nameOf(people: Map<string, { id: string; name: string; email?: string }>, id: string): string {
    if (id.startsWith("external:")) return id.slice("external:".length);
    return people.get(id)?.name ?? id;
  }

  async function lockSummary(workspace: string, fileId: string, store: FilesRepository = repository): Promise<FileLockSummary | undefined> {
    const lock = await store.fileLock(workspace, fileId);
    if (!lock?.locked) return undefined;
    const people = lock.lockedBy ? await peopleMap(workspace, [lock.lockedBy]) : new Map();
    return {
      locked: true,
      ...(lock.lockReason ? { lockReason: lock.lockReason } : {}),
      ...(lock.lockedBy ? { lockedBy: lock.lockedBy, lockedByName: nameOf(people, lock.lockedBy) } : {}),
      ...(lock.lockedAt !== undefined ? { lockedAt: lock.lockedAt } : {}),
      ...(lock.lockedForApprovalId ? { lockedForApprovalId: lock.lockedForApprovalId } : {}),
      ...(lock.note ? { note: lock.note } : {}),
    };
  }

  async function lockStateOf(workspace: string, fileId: string, store: FilesRepository = repository): Promise<FileLockState> {
    const lock = await store.fileLock(workspace, fileId);
    if (!lock) return { fileId, locked: false };
    const ids = [lock.lockedBy, lock.unlockedBy].filter((id): id is string => Boolean(id));
    const people = await peopleMap(workspace, ids);
    return {
      fileId,
      locked: lock.locked,
      ...(lock.lockReason ? { lockReason: lock.lockReason } : {}),
      ...(lock.lockedBy ? { lockedBy: lock.lockedBy, lockedByName: nameOf(people, lock.lockedBy) } : {}),
      ...(lock.lockedAt !== undefined ? { lockedAt: lock.lockedAt } : {}),
      ...(lock.lockedForApprovalId ? { lockedForApprovalId: lock.lockedForApprovalId } : {}),
      ...(lock.note ? { note: lock.note } : {}),
      ...(lock.unlockedBy ? { unlockedBy: lock.unlockedBy, unlockedByName: nameOf(people, lock.unlockedBy) } : {}),
      ...(lock.unlockedAt !== undefined ? { unlockedAt: lock.unlockedAt } : {}),
      ...(lock.unlockReason ? { unlockReason: lock.unlockReason } : {}),
    };
  }

  async function assertUnlocked(workspace: string, fileId: string, store: FilesRepository = repository): Promise<void> {
    const lock = await store.fileLock(workspace, fileId);
    if (!lock?.locked) return;
    throw new WorkspaceError("conflict", fileLockRefusalMessage(lock), {
      detail: {
        reason: "file_locked",
        lockReason: lock.lockReason ?? "manual",
        ...(lock.lockedForApprovalId ? { approvalId: lock.lockedForApprovalId } : {}),
      },
      retryable: false,
    });
  }

  async function enrichViews(workspace: string, views: FileView[]): Promise<FileView[]> {
    if (!views.length) return views;
    if (views.length === 1) {
      const lock = await lockSummary(workspace, views[0].id);
      return lock ? [{ ...views[0], lock }] : views;
    }
    const locked = await repository.allLockedFiles(workspace);
    if (!locked.length) return views;
    const byFile = new Map(locked.map((entry) => [entry.fileId, entry]));
    const lockedByIds = locked.map((entry) => entry.lockedBy).filter((id): id is string => Boolean(id));
    const people = await peopleMap(workspace, lockedByIds);
    return views.map((view) => {
      const lock = byFile.get(view.id);
      if (!lock?.locked) return view;
      return {
        ...view,
        lock: {
          locked: true,
          ...(lock.lockReason ? { lockReason: lock.lockReason } : {}),
          ...(lock.lockedBy ? { lockedBy: lock.lockedBy, lockedByName: nameOf(people, lock.lockedBy) } : {}),
          ...(lock.lockedAt !== undefined ? { lockedAt: lock.lockedAt } : {}),
          ...(lock.lockedForApprovalId ? { lockedForApprovalId: lock.lockedForApprovalId } : {}),
          ...(lock.note ? { note: lock.note } : {}),
        },
      };
    });
  }

  async function ensureCurrentVersion(
    store: FilesRepository,
    workspace: string,
    file: OwnedFile,
    actorId: string,
    at: number,
  ): Promise<StoredFileVersion> {
    const latest = await store.latestFileVersion(workspace, file.id);
    const stored = await store.content(workspace, file.id);
    const rev = contentRevision(file);
    const hash = contentHashOf(stored);
    const size = contentSizeOf(stored, file.size);
    if (!latest) {
      const v1: StoredFileVersion = {
        id: randomUUID(),
        fileId: file.id,
        versionNumber: 1,
        contentRevision: rev,
        ...(hash ? { contentHash: hash } : {}),
        ...(size !== undefined ? { size } : {}),
        createdBy: file.owner || actorId,
        createdAt: rev || at,
      };
      await store.putFileVersion(workspace, v1);
      return v1;
    }
    if (latest.contentRevision >= rev && (!hash || !latest.contentHash || latest.contentHash === hash)) {
      if ((hash && !latest.contentHash) || (size !== undefined && latest.size === undefined)) {
        const updated: StoredFileVersion = { ...latest, ...(hash ? { contentHash: hash } : {}), ...(size !== undefined ? { size } : {}) };
        await store.putFileVersion(workspace, updated);
        return updated;
      }
      return latest;
    }
    const next: StoredFileVersion = {
      id: randomUUID(),
      fileId: file.id,
      versionNumber: latest.versionNumber + 1,
      contentRevision: rev,
      ...(hash ? { contentHash: hash } : {}),
      ...(size !== undefined ? { size } : {}),
      createdBy: actorId,
      createdAt: at,
    };
    await store.putFileVersion(workspace, next);
    return next;
  }

  /** Determines which steps of a pending approval are currently active/actionable. */
  function activeStepsOf(mode: FileApprovalMode, steps: StoredFileApprovalStep[]): StoredFileApprovalStep[] {
    const ordered = [...steps].sort((a, b) => a.stepOrder - b.stepOrder);
    if (mode === "parallel") return ordered.filter((step) => step.decision === "pending");
    const firstPending = ordered.find((step) => step.decision !== "approved");
    return firstPending && firstPending.decision === "pending" ? [firstPending] : [];
  }

  async function issueRequestsForActiveSteps(
    workspace: string,
    requesterContext: ExecutionContext | undefined,
    approval: StoredFileApproval,
    fileName: string,
    steps: StoredFileApprovalStep[],
  ): Promise<void> {
    if (!requests || approval.status !== "pending") return;
    const active = activeStepsOf(approval.mode, steps);
    if (!active.length) return;
    // Always attribute AP3 requests to the approval's original requester, never to a Step 1 decider or file editor.
    let askContext: ExecutionContext;
    if (requesterContext && requesterContext.workspace === workspace && requesterContext.actor.id === approval.requestedBy) {
      askContext = requesterContext;
    } else {
      const people = await peopleMap(workspace, [approval.requestedBy]);
      const membership = memberships?.membership ? await memberships.membership(workspace, approval.requestedBy) : undefined;
      askContext = {
        workspace,
        role: membership?.role ?? "member",
        actor: {
          id: approval.requestedBy,
          name: nameOf(people, approval.requestedBy),
          kind: membership ? "person" : "service",
        },
        scopes: ["read", "write"],
        channel: requesterContext?.channel ?? "page",
        requestId: requesterContext?.requestId ?? randomUUID(),
      };
    }
    for (const step of active) {
      const internalUsers = step.resolvedUserIds
        .filter((uid) => !uid.startsWith("external:") && uid !== approval.requestedBy)
        .filter((uid) => !step.memberDecisions.some((m) => m.userId === uid));
      if (!internalUsers.length) continue;
      if (step.requestId) continue;
      try {
        const created = await requests.ask(askContext, {
          kind: "confirmation",
          key: `drive.file.approval:${approval.id}:${step.id}:v${approval.versionNumber}:r${approval.resetCount}:m${step.memberDecisions.length}`,
          route: [internalUsers.map((uid) => ({ kind: "person" as const, id: uid }))],
          escalateToAdministrators: false,
          capability: "drive.approval.decide",
          description: `Approve file "${fileName}" (version ${approval.versionNumber})`,
          resource: { type: "drive.file", id: approval.fileId, name: fileName },
          shown: {
            targetVersion: String(approval.versionNumber),
            ...(approval.dueAt ? { dueAt: new Date(approval.dueAt).toISOString() } : {}),
          },
          ...(approval.message ? { message: approval.message } : {}),
          payload: {
            approvalId: approval.id,
            stepId: step.id,
            fileId: approval.fileId,
            versionNumber: approval.versionNumber,
            ...(approval.dueAt ? { dueAt: approval.dueAt } : {}),
          },
        });
        await repository.atomically(async (store) => {
          const freshSteps = await store.fileApprovalSteps(workspace, approval.id);
          const freshStep = freshSteps.find((s) => s.id === step.id);
          if (freshStep && freshStep.decision === "pending" && !freshStep.requestId) {
            await store.putFileApprovalStep(workspace, { ...freshStep, requestId: created.id });
          }
          const freshApproval = await store.fileApproval(workspace, approval.id);
          if (freshApproval && freshApproval.status === "pending" && !freshApproval.requestId) {
            await store.putFileApproval(workspace, { ...freshApproval, requestId: created.id });
          }
        });
      } catch {
        // AP3 request linking is best-effort and must not block Drive file approval persistence.
      }
    }
  }

  async function withdrawRequests(workspace: string, requestIds: readonly string[], reason: string, skipId?: string): Promise<void> {
    if (!requests) return;
    for (const reqId of new Set(requestIds)) {
      if (!reqId || reqId === skipId) continue;
      await requests.withdraw(workspace, reqId, reason).catch(() => undefined);
    }
  }

  async function onFileEditedInTransaction(
    store: FilesRepository,
    caller: Caller,
    file: OwnedFile | { id: string; kind: string; name: string; owner?: string; createdAt: number; savedAt?: number; size?: number },
    editOpts: { contentHash?: string; size?: number; collabRevision?: number; now?: number } = {},
  ): Promise<{ version: StoredFileVersion; resetRequestsToWithdraw: string[]; resetApprovalIds: string[] }> {
    const workspace = caller.workspace;
    const at = editOpts.now ?? now();
    const collabTag = editOpts.collabRevision !== undefined ? `collab:${editOpts.collabRevision}` : undefined;
    const bySecretary = Boolean(
      caller.context && (isInOwnConversation(caller.context) || isInQueuedOwnConversation(caller.context)),
    );
    const versionNote = collabTag
      ? (bySecretary ? `${collabTag} · by your secretary` : collabTag)
      : (bySecretary ? "by your secretary" : undefined);
    const matchesCollabTag = (note: string | undefined) => Boolean(
      collabTag && note && (note === collabTag || note.startsWith(`${collabTag} ·`)),
    );
    const latest = await store.latestFileVersion(workspace, file.id);
    if (collabTag) {
      const matched = matchesCollabTag(latest?.note)
        ? latest
        : (await store.fileVersions(workspace, file.id)).find((v) => matchesCollabTag(v.note));
      if (matched) {
        const nextRev = Math.max(matched.contentRevision, file.savedAt ?? 0);
        if (
          nextRev > matched.contentRevision ||
          (editOpts.contentHash && !matched.contentHash) ||
          (editOpts.size !== undefined && matched.size === undefined)
        ) {
          const patched: StoredFileVersion = {
            ...matched,
            contentRevision: nextRev,
            ...(editOpts.contentHash ? { contentHash: editOpts.contentHash } : {}),
            ...(editOpts.size !== undefined ? { size: editOpts.size } : {}),
          };
          await store.putFileVersion(workspace, patched);
          return { version: patched, resetRequestsToWithdraw: [], resetApprovalIds: [] };
        }
        return { version: matched, resetRequestsToWithdraw: [], resetApprovalIds: [] };
      }
    }

    const stored = await store.content(workspace, file.id);
    const hash = editOpts.contentHash ?? contentHashOf(stored);
    const size = editOpts.size ?? contentSizeOf(stored, file.size);
    const rev = file.savedAt ?? Math.max(at, (latest?.contentRevision ?? file.createdAt) + 1);
    const nextVersionNumber = latest ? latest.versionNumber + 1 : 1;
    const version: StoredFileVersion = {
      id: randomUUID(),
      fileId: file.id,
      versionNumber: nextVersionNumber,
      contentRevision: rev,
      ...(hash ? { contentHash: hash } : {}),
      ...(size !== undefined ? { size } : {}),
      createdBy: caller.user,
      createdAt: at,
      ...(versionNote ? { note: versionNote } : {}),
    };
    await store.putFileVersion(workspace, version);

    // Reset every pending approval on this file so every approver must approve the new version!
    const pendingApprovals = await store.fileApprovals(workspace, { fileId: file.id, status: "pending" });
    const resetRequestsToWithdraw: string[] = [];
    const resetApprovalIds: string[] = [];

    for (const approval of pendingApprovals) {
      const steps = await store.fileApprovalSteps(workspace, approval.id);
      const previouslyApprovedBy = new Set<string>();
      const resetStepIds: string[] = [];
      for (const step of steps) {
        if (step.decision === "approved" && step.decidedBy) previouslyApprovedBy.add(step.decidedBy);
        for (const md of step.memberDecisions) {
          if (md.decision === "approved") previouslyApprovedBy.add(md.userId);
        }
        if (step.requestId) resetRequestsToWithdraw.push(step.requestId);
        resetStepIds.push(step.id);
        await store.putFileApprovalStep(workspace, {
          ...step,
          decision: "pending",
          comment: undefined,
          decidedBy: undefined,
          decidedAt: undefined,
          requestId: undefined,
          memberDecisions: [],
        });
      }
      if (approval.requestId) resetRequestsToWithdraw.push(approval.requestId);
      const previousVersionNumber = approval.versionNumber;
      const nextResetCount = approval.resetCount + 1;
      await store.putFileApproval(workspace, {
        ...approval,
        versionNumber: version.versionNumber,
        versionId: version.id,
        contentRevision: version.contentRevision,
        contentHash: version.contentHash,
        requestId: undefined,
        resetCount: nextResetCount,
        updatedAt: at,
      });
      await store.addFileApprovalHistory(workspace, {
        id: randomUUID(),
        approvalId: approval.id,
        fileId: file.id,
        versionNumber: version.versionNumber,
        eventKind: "reset_on_edit",
        actorId: caller.user,
        detail: {
          previousVersionNumber,
          versionNumber: version.versionNumber,
          resetCount: nextResetCount,
          resetStepIds,
          previouslyApprovedBy: [...previouslyApprovedBy],
        },
        createdAt: at,
      });
      await announce(caller, "drive.approval.reset", {
        approvalId: approval.id,
        fileId: file.id,
        previousVersionNumber,
        versionNumber: version.versionNumber,
        resetCount: nextResetCount,
        resetBy: caller.user,
        previouslyApprovedBy: [...previouslyApprovedBy],
      }, file.id);
      resetApprovalIds.push(approval.id);
    }

    return { version, resetRequestsToWithdraw, resetApprovalIds };
  }

  async function syncAfterEditReset(
    caller: Caller,
    file: { id: string; name: string },
    resetRequestsToWithdraw: string[],
    resetApprovalIds: string[],
  ): Promise<void> {
    if (resetRequestsToWithdraw.length) {
      await withdrawRequests(caller.workspace, resetRequestsToWithdraw, "File was edited during review; approval was reset to the new version.");
    }
    if (resetApprovalIds.length) {
      for (const approvalId of resetApprovalIds) {
        const approval = await repository.fileApproval(caller.workspace, approvalId);
        if (!approval || approval.status !== "pending") continue;
        const steps = await repository.fileApprovalSteps(caller.workspace, approvalId);
        await issueRequestsForActiveSteps(caller.workspace, caller.context, approval, file.name, steps);
      }
    }
  }

  async function onExternalEdit(caller: Caller, fileId: string, collabRevision: number, contentHash?: string): Promise<void> {
    const workspace = caller.workspace;
    const result = await repository.atomically(async (store) => {
      const catalog = await store.catalog(workspace, [fileId]);
      const file = catalog.find((entry) => entry.id === fileId);
      if (!file || isTrashed(catalog, file)) return undefined;
      const edit = await onFileEditedInTransaction(store, caller, file, { collabRevision, contentHash });
      return { file, ...edit };
    });
    if (result) {
      if (result.resetRequestsToWithdraw.length || result.resetApprovalIds.length) {
        await syncAfterEditReset(caller, result.file, result.resetRequestsToWithdraw, result.resetApprovalIds);
      }
      await options.decisionIdentity?.()?.onResourceChanged(workspace, fileRef(workspace, fileId), {
        versionNumber: result.version.versionNumber,
        nativeRevision: collabRevision,
        actorId: caller.user,
        eventType: "drive.file.version.created",
        summary: `File "${result.file.name}" was edited to version ${result.version.versionNumber} (revision ${collabRevision}).`,
      }).catch(() => undefined);
    }
  }

  /** Enforces active membership and external/guest approver policy uniformly across all internal target kinds. */
  async function filterAndValidateInternalApprovers(
    workspace: string,
    candidateIds: readonly string[],
    requesterId: string,
    policy: DriveApprovalPolicy,
    detail: Record<string, unknown>,
    emptyMessage: string,
  ): Promise<string[]> {
    const unique = [...new Set(candidateIds)].filter((uid) => uid && uid !== requesterId);
    if (!unique.length) throw new WorkspaceError("invalid_input", emptyMessage);
    const active: string[] = [];
    if (memberships?.membership) {
      for (const uid of unique) {
        const m = await memberships.membership(workspace, uid);
        if (!m || m.state === "suspended") continue;
        if (m.role === "guest" && !policy.allowExternalApprovers) {
          throw new WorkspaceError("forbidden", policy.externalReason ?? "Your organization's policy does not allow external approvers.", {
            detail: { reason: "external_approvers_disabled", ...detail },
          });
        }
        active.push(uid);
      }
    } else {
      if (!policy.allowExternalApprovers && memberships?.roles) {
        const roles = await memberships.roles(workspace, unique);
        for (const uid of unique) {
          if (roles.get(uid) === "guest") {
            throw new WorkspaceError("forbidden", policy.externalReason ?? "Your organization's policy does not allow external approvers.", {
              detail: { reason: "external_approvers_disabled", ...detail },
            });
          }
        }
      }
      active.push(...unique);
    }
    if (!active.length) throw new WorkspaceError("invalid_input", emptyMessage);
    return active;
  }

  async function resolveApproverTarget(
    caller: Caller,
    target: FileApprovalTarget,
    policy: DriveApprovalPolicy,
  ): Promise<{
    targetKind: FileApprovalTarget["kind"];
    targetId?: string;
    targetLabel: string;
    requireAll: boolean;
    resolvedUserIds: string[];
  }> {
    const { workspace, user: requesterId } = caller;
    if (target.kind === "user") {
      const userId = typeof target.userId === "string" ? target.userId.trim() : "";
      if (!userId) throw new WorkspaceError("invalid_input", "Approver userId is required.");
      if (userId === requesterId) {
        throw new WorkspaceError("invalid_input", "You cannot assign yourself as an approver on your own file approval request.");
      }
      if (memberships?.membership) {
        const membership = await memberships.membership(workspace, userId);
        if (membership?.state === "suspended") {
          throw new WorkspaceError("invalid_input", "Suspended members cannot be assigned as approvers.");
        }
        if (membership?.role === "guest" && !policy.allowExternalApprovers) {
          throw new WorkspaceError("forbidden", policy.externalReason ?? "Your organization's policy does not allow external approvers.", {
            detail: { reason: "external_approvers_disabled" },
          });
        }
        if (!membership) {
          if (!policy.allowExternalApprovers) {
            throw new WorkspaceError("forbidden", policy.externalReason ?? "Your organization's policy does not allow external approvers.", {
              detail: { reason: "external_approvers_disabled" },
            });
          }
          throw new WorkspaceError("invalid_input", "User is not a member of this organization; use an external email target for outside approvers.");
        }
      }
      const people = await peopleMap(workspace, [userId]);
      return {
        targetKind: "user",
        targetId: userId,
        targetLabel: nameOf(people, userId),
        requireAll: false,
        resolvedUserIds: [userId],
      };
    }

    if (target.kind === "group") {
      const groupId = typeof target.groupId === "string" ? target.groupId.trim() : "";
      if (!groupId) throw new WorkspaceError("invalid_input", "Approver groupId is required.");
      if (!memberships?.groupExists || !memberships.groupMemberUsers) {
        throw new WorkspaceError("not_configured", "Organization groups are not available.");
      }
      if (!await memberships.groupExists(workspace, groupId) || (await memberships.groupInfo?.(workspace, groupId))?.policyOnly) {
        throw new WorkspaceError("not_found", "There is no such group in this organization.");
      }
      if (caller.context && memberships.canSeeGroupMembers && !await memberships.canSeeGroupMembers(caller.context, groupId)) {
        throw new WorkspaceError("forbidden", "This organization shows a group's members only to the people in it and to organization administrators.");
      }
      const rawMembers = await memberships.groupMemberUsers(workspace, groupId);
      const eligible = await filterAndValidateInternalApprovers(
        workspace,
        rawMembers,
        requesterId,
        policy,
        { groupId },
        "The selected group has no eligible active approvers besides the requester.",
      );
      const names = await memberships.groupNames?.(workspace, [groupId]);
      return {
        targetKind: "group",
        targetId: groupId,
        targetLabel: names?.get(groupId) ?? groupId,
        requireAll: Boolean(target.requireAll),
        resolvedUserIds: eligible,
      };
    }

    if (target.kind === "manager") {
      if (!memberships?.managerOf) {
        throw new WorkspaceError("not_configured", "Organization manager directory is not available.");
      }
      const level = Math.max(1, Math.min(5, Math.floor(target.level ?? 1)));
      let current = requesterId;
      const seen = new Set<string>([current]);
      for (let i = 0; i < level; i++) {
        const next = await memberships.managerOf(workspace, current);
        if (!next || seen.has(next)) {
          throw new WorkspaceError("invalid_input", i === 0
            ? "No active manager is configured for your account in the organization directory."
            : `No active manager was found at level ${level} in your reporting chain.`);
        }
        seen.add(next);
        current = next;
      }
      const [managerId] = await filterAndValidateInternalApprovers(
        workspace,
        [current],
        requesterId,
        policy,
        { manager: current },
        "No active manager is configured for your account in the organization directory.",
      );
      const people = await peopleMap(workspace, [managerId]);
      return {
        targetKind: "manager",
        targetId: managerId,
        targetLabel: `Manager (${nameOf(people, managerId)})`,
        requireAll: false,
        resolvedUserIds: [managerId],
      };
    }

    if (target.kind === "department_head") {
      if (!memberships?.departmentHeadsOf) {
        throw new WorkspaceError("not_configured", "Organization departments directory is not available.");
      }
      const explicitDeptId = target.departmentId?.trim() || undefined;
      let resolvedDeptId = explicitDeptId;
      let eligible: string[] = [];
      if (explicitDeptId) {
        if (memberships.departmentExists && !await memberships.departmentExists(workspace, explicitDeptId)) {
          throw new WorkspaceError("not_found", "There is no such active department in this organization.");
        }
        const heads = await memberships.departmentHeadsOf(workspace, explicitDeptId);
        eligible = await filterAndValidateInternalApprovers(
          workspace,
          heads,
          requesterId,
          policy,
          { departmentId: explicitDeptId },
          "No eligible active department head is configured for the selected department.",
        );
      } else {
        const chain = memberships.departmentChain ? await memberships.departmentChain(workspace, { user: requesterId }) : [];
        if (!chain.length) {
          throw new WorkspaceError("invalid_input", "You are not assigned to a department. Specify a departmentId explicitly.");
        }
        // Walk from the requester's primary department up to root until an eligible active head (not self) is found.
        for (let idx = chain.length - 1; idx >= 0; idx--) {
          const deptId = chain[idx];
          const heads = await memberships.departmentHeadsOf(workspace, deptId);
          const filtered = [...new Set(heads)].filter((uid) => uid !== requesterId);
          if (!filtered.length) continue;
          try {
            eligible = await filterAndValidateInternalApprovers(
              workspace,
              filtered,
              requesterId,
              policy,
              { departmentId: deptId },
              "No eligible active department head is configured in your department hierarchy.",
            );
            resolvedDeptId = deptId;
            break;
          } catch (error) {
            if (error instanceof WorkspaceError && error.code === "forbidden") throw error;
          }
        }
        if (!eligible.length || !resolvedDeptId) {
          throw new WorkspaceError("invalid_input", "No eligible active department head is configured in your department hierarchy.");
        }
      }
      const depts = memberships.listDepartments ? await memberships.listDepartments(workspace) : [];
      const deptName = depts.find((d) => d.id === resolvedDeptId)?.name ?? resolvedDeptId;
      return {
        targetKind: "department_head",
        targetId: resolvedDeptId,
        targetLabel: `${deptName} head`,
        requireAll: Boolean(target.requireAll),
        resolvedUserIds: eligible,
      };
    }

    if (target.kind === "role") {
      const roleId = typeof target.roleId === "string" ? target.roleId.trim() : "";
      if (!roleId) throw new WorkspaceError("invalid_input", "Approver roleId is required.");
      if (!roleResolver) {
        throw new WorkspaceError("not_configured", "Organization roles are not configured yet; assign people, groups, a manager, or a department head.");
      }
      const explicitDeptId = target.departmentId?.trim() || undefined;
      if (explicitDeptId && memberships?.departmentExists && !await memberships.departmentExists(workspace, explicitDeptId)) {
        throw new WorkspaceError("not_found", "There is no such active department in this organization.");
      }
      let effectiveDeptId = explicitDeptId;
      if (!effectiveDeptId && memberships?.departmentChain) {
        const chain = await memberships.departmentChain(workspace, { user: requesterId });
        effectiveDeptId = chain.at(-1);
      }
      const resolved = await roleResolver.resolveRoleHolders(workspace, roleId, effectiveDeptId);
      const eligible = await filterAndValidateInternalApprovers(
        workspace,
        resolved.userIds,
        requesterId,
        policy,
        { roleId },
        "No eligible active holders were found for the specified organization role.",
      );
      return {
        targetKind: "role",
        targetId: roleId,
        targetLabel: resolved.label ?? roleId,
        requireAll: Boolean(target.requireAll),
        resolvedUserIds: eligible,
      };
    }

    if (target.kind === "external") {
      const email = typeof target.email === "string" ? target.email.trim().toLowerCase() : "";
      if (!EMAIL_PATTERN.test(email)) {
        throw new WorkspaceError("invalid_input", "A valid email address is required for an external approver.");
      }
      const requesterEmail = await callerEmailOf(workspace, requesterId);
      if (requesterEmail && email === requesterEmail) {
        throw new WorkspaceError("invalid_input", "You cannot assign yourself as an approver on your own file approval request.");
      }
      // Reject active internal non-guest emails from being routed as external targets (whether verified or link-joined).
      const verifiedRole = memberships?.membersByAddress ? (await memberships.membersByAddress(workspace, [email])).get(email) : undefined;
      const internalRole = verifiedRole ?? (memberships?.memberRoleByEmail ? await memberships.memberRoleByEmail(workspace, email) : undefined);
      if (internalRole && internalRole !== "guest") {
        throw new WorkspaceError("invalid_input", "This email belongs to an active member of this organization; assign them as a person target instead of external.");
      }
      if (!policy.allowExternalApprovers) {
        throw new WorkspaceError("forbidden", policy.externalReason ?? "Your organization's policy does not allow external approvers.", {
          detail: { reason: "external_approvers_disabled", email },
        });
      }
      return {
        targetKind: "external",
        targetId: email,
        targetLabel: target.name?.trim() || email,
        requireAll: false,
        resolvedUserIds: [`external:${email}`],
      };
    }

    throw new WorkspaceError("invalid_input", "Unsupported approver target kind.");
  }

  function stepMatchesCaller(step: StoredFileApprovalStep, callerId: string, callerEmail?: string): boolean {
    if (step.resolvedUserIds.includes(callerId)) return true;
    if (callerEmail && step.resolvedUserIds.includes(`external:${callerEmail.toLowerCase()}`)) return true;
    return false;
  }

  async function callerEmailOf(workspace: string, userId: string): Promise<string | undefined> {
    if (!memberships) return undefined;
    const people = await memberships.people(workspace, [userId]).catch(() => []);
    return people[0]?.email?.toLowerCase();
  }

  async function hydrateApprovals(
    workspace: string,
    approvals: StoredFileApproval[],
    viewer?: { userId: string; email?: string; canManageFileIds?: Set<string> },
    filesById?: Map<string, { name: string; kind: string }>,
  ): Promise<FileApprovalView[]> {
    if (!approvals.length) return [];
    const stepsAll = await repository.allFileApprovalSteps(workspace, approvals.map((a) => a.id));
    const stepsByApproval = new Map<string, StoredFileApprovalStep[]>();
    const userIds = new Set<string>();
    const missingFileIds = new Set<string>();
    for (const a of approvals) {
      userIds.add(a.requestedBy);
      if (!filesById?.has(a.fileId)) missingFileIds.add(a.fileId);
    }
    for (const s of stepsAll) {
      const list = stepsByApproval.get(s.approvalId) ?? [];
      list.push(s);
      stepsByApproval.set(s.approvalId, list);
      for (const uid of s.resolvedUserIds) userIds.add(uid);
      if (s.decidedBy) userIds.add(s.decidedBy);
      for (const md of s.memberDecisions) userIds.add(md.userId);
    }
    const fileMap = new Map(filesById ?? []);
    if (missingFileIds.size) {
      const catalog = await repository.catalog(workspace, [...missingFileIds]);
      for (const entry of catalog) fileMap.set(entry.id, { name: entry.name, kind: entry.kind });
    }
    const people = await peopleMap(workspace, userIds);

    return approvals.map((a): FileApprovalView => {
      const rawSteps = (stepsByApproval.get(a.id) ?? []).sort((x, y) => x.stepOrder - y.stepOrder);
      const active = a.status === "pending" ? activeStepsOf(a.mode, rawSteps) : [];
      const actionableStepIds = viewer && a.status === "pending" && a.requestedBy !== viewer.userId
        ? active
          .filter((s) => stepMatchesCaller(s, viewer.userId, viewer.email))
          .filter((s) => !s.memberDecisions.some((m) => m.userId === viewer.userId))
          .map((s) => s.id)
        : [];
      const fileMeta = fileMap.get(a.fileId);
      const steps: FileApprovalStepView[] = rawSteps.map((s) => ({
        id: s.id,
        approvalId: s.approvalId,
        stepOrder: s.stepOrder,
        targetKind: s.targetKind,
        ...(s.targetId !== undefined ? { targetId: s.targetId } : {}),
        ...(s.targetLabel !== undefined ? { targetLabel: s.targetLabel } : {}),
        requireAll: s.requireAll,
        resolvedUserIds: s.resolvedUserIds,
        resolvedUsers: s.resolvedUserIds.map((uid) => {
          const person = people.get(uid);
          if (person) return person;
          if (uid.startsWith("external:")) {
            const addr = uid.slice("external:".length);
            return { id: uid, name: s.targetLabel || addr, email: addr };
          }
          return { id: uid, name: uid };
        }),
        decision: s.decision,
        ...(s.comment !== undefined ? { comment: s.comment } : {}),
        ...(s.decidedBy !== undefined ? { decidedBy: s.decidedBy, decidedByName: nameOf(people, s.decidedBy) } : {}),
        ...(s.decidedAt !== undefined ? { decidedAt: s.decidedAt } : {}),
        ...(s.requestId !== undefined ? { requestId: s.requestId } : {}),
        ...(s.memberDecisions.length ? {
          memberDecisions: s.memberDecisions.map((m) => ({ ...m, name: m.name ?? nameOf(people, m.userId) })),
        } : {}),
      }));
      const firstRequestId = a.requestId ?? rawSteps.find((s) => s.requestId)?.requestId;
      return {
        id: a.id,
        workspace,
        fileId: a.fileId,
        ...(fileMeta ? { fileName: fileMeta.name, fileKind: fileMeta.kind } : {}),
        status: a.status,
        mode: a.mode,
        versionNumber: a.versionNumber,
        versionId: a.versionId,
        contentRevision: a.contentRevision,
        ...(a.contentHash ? { contentHash: a.contentHash } : {}),
        requestedBy: a.requestedBy,
        requestedByName: nameOf(people, a.requestedBy),
        ...(a.message ? { message: a.message } : {}),
        ...(a.dueAt !== undefined ? { dueAt: a.dueAt } : {}),
        lockOnRequest: a.lockOnRequest,
        ...(firstRequestId ? { requestId: firstRequestId, link: requestPage(firstRequestId) } : {}),
        resetCount: a.resetCount,
        ...(a.approvalSummary ? { approvalSummary: a.approvalSummary } : {}),
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
        ...(a.completedAt !== undefined ? { completedAt: a.completedAt } : {}),
        steps,
        ...(viewer ? {
          canDecide: actionableStepIds.length > 0,
          actionableStepIds,
          canCancel: a.status === "pending" && (a.requestedBy === viewer.userId || Boolean(viewer.canManageFileIds?.has(a.fileId))),
        } : {}),
      };
    });
  }

  async function hydrateHistory(workspace: string, rows: StoredFileApprovalHistory[]): Promise<FileApprovalHistoryEntry[]> {
    if (!rows.length) return [];
    const people = await peopleMap(workspace, rows.map((r) => r.actorId));
    return rows.map((row) => ({
      id: row.id,
      ...(row.approvalId ? { approvalId: row.approvalId } : {}),
      fileId: row.fileId,
      versionNumber: row.versionNumber,
      eventKind: row.eventKind,
      actorId: row.actorId,
      actorName: nameOf(people, row.actorId),
      ...(row.detail ? { detail: row.detail } : {}),
      createdAt: row.createdAt,
    }));
  }

  /* ---- Core operations ---- */

  async function requestApproval(
    context: ExecutionContext,
    input: {
      fileId: string;
      approvers: FileApprovalTarget[];
      mode?: FileApprovalMode;
      message?: string;
      dueAt?: number;
      lockOnRequest?: boolean;
    },
  ): Promise<FileApprovalView> {
    const caller = callerOf(context);
    const { workspace, user } = caller;
    if (context.role === "guest" && context.actor.kind !== "service") {
      throw new WorkspaceError("forbidden", "Guests cannot request file approvals.");
    }
    const policy = await readPolicy(caller);
    if (!policy.requestAllowed) {
      throw new WorkspaceError("forbidden", policy.requestReason ?? "Your organization's policy does not allow requesting file approvals.", {
        detail: { reason: "approval_requests_disabled" },
      });
    }
    await access.check(caller, input.fileId, "edit");
    const catalog = await repository.catalog(workspace, [input.fileId]);
    const file = catalog.find((entry) => entry.id === input.fileId);
    if (!file) throw new WorkspaceError("not_found", "There is no such file.");
    if (isContainer(file.kind)) {
      throw new WorkspaceError("invalid_input", "Approvals can only be requested on files, not folders or shared drives.");
    }
    if (isTrashed(catalog, file)) {
      throw new WorkspaceError("conflict", "Restore the file from Trash before requesting approval.");
    }
    if (isMounted(file)) {
      throw new WorkspaceError("forbidden", "Mounted external read-only files cannot be sent for approval.");
    }

    if (!Array.isArray(input.approvers) || input.approvers.length === 0) {
      throw new WorkspaceError("invalid_input", "At least one approver is required.");
    }
    if (input.approvers.length > MAX_APPROVERS) {
      throw new WorkspaceError("invalid_input", `At most ${MAX_APPROVERS} approver steps may be added.`);
    }
    const mode: FileApprovalMode = input.mode ?? "parallel";
    if (!FILE_APPROVAL_MODES.includes(mode)) {
      throw new WorkspaceError("invalid_input", "Approval mode must be parallel or sequential.");
    }
    const message = input.message?.trim() ? input.message.trim().slice(0, MAX_MESSAGE) : undefined;
    const dueAt = input.dueAt !== undefined ? Math.floor(input.dueAt) : undefined;
    if (dueAt !== undefined && (!Number.isFinite(dueAt) || dueAt <= now())) {
      throw new WorkspaceError("invalid_input", "The due date must be in the future.");
    }
    const lockOnRequest = Boolean(input.lockOnRequest);

    // Resolve all targets before entering the Drive write transaction (reads organization/groups/departments).
    const resolvedSteps: Awaited<ReturnType<typeof resolveApproverTarget>>[] = [];
    for (const target of input.approvers) {
      resolvedSteps.push(await resolveApproverTarget(caller, target, policy));
    }

    const at = now();
    const approvalId = randomUUID();
    const { approval, steps } = await repository.atomically(async (store) => {
      const freshCatalog = await store.catalog(workspace, [input.fileId]);
      const freshFile = freshCatalog.find((entry) => entry.id === input.fileId);
      if (!freshFile || isTrashed(freshCatalog, freshFile)) {
        throw new WorkspaceError("not_found", "The file is no longer available.");
      }
      const version = await ensureCurrentVersion(store, workspace, freshFile, user, at);
      const approvalRecord: StoredFileApproval = {
        id: approvalId,
        fileId: freshFile.id,
        status: "pending",
        mode,
        versionNumber: version.versionNumber,
        versionId: version.id,
        contentRevision: version.contentRevision,
        ...(version.contentHash ? { contentHash: version.contentHash } : {}),
        requestedBy: user,
        ...(message ? { message } : {}),
        ...(dueAt !== undefined ? { dueAt } : {}),
        lockOnRequest,
        resetCount: 0,
        createdAt: at,
        updatedAt: at,
      };
      await store.putFileApproval(workspace, approvalRecord);
      const stepRecords: StoredFileApprovalStep[] = [];
      for (let i = 0; i < resolvedSteps.length; i++) {
        const resolved = resolvedSteps[i];
        const step: StoredFileApprovalStep = {
          id: randomUUID(),
          approvalId,
          stepOrder: i,
          targetKind: resolved.targetKind,
          ...(resolved.targetId ? { targetId: resolved.targetId } : {}),
          targetLabel: resolved.targetLabel,
          requireAll: resolved.requireAll,
          resolvedUserIds: resolved.resolvedUserIds,
          decision: "pending",
          memberDecisions: [],
        };
        await store.putFileApprovalStep(workspace, step);
        stepRecords.push(step);
      }
      const approverIds = [...new Set(stepRecords.flatMap((s) => s.resolvedUserIds))];
      await store.addFileApprovalHistory(workspace, {
        id: randomUUID(),
        approvalId,
        fileId: freshFile.id,
        versionNumber: version.versionNumber,
        eventKind: "requested",
        actorId: user,
        detail: { mode, lockOnRequest, approverIds, ...(message ? { message } : {}), ...(dueAt !== undefined ? { dueAt } : {}) },
        createdAt: at,
      });
      await announce(caller, "drive.approval.requested", {
        approvalId,
        fileId: freshFile.id,
        fileKind: freshFile.kind,
        mode,
        versionNumber: version.versionNumber,
        requestedBy: user,
        lockOnRequest,
        approverIds,
      }, freshFile.id);

      if (lockOnRequest) {
        const currentLock = await store.fileLock(workspace, freshFile.id);
        // Never overwrite an existing approved, manual, or active pending_approval lock.
        if (!currentLock?.locked) {
          await store.putFileLock(workspace, {
            ...(currentLock ?? { fileId: freshFile.id }),
            fileId: freshFile.id,
            locked: true,
            lockedBy: user,
            lockedAt: at,
            lockReason: "pending_approval",
            lockedForApprovalId: approvalId,
            note: message ?? "Locked while under approval review",
          });
          await store.addFileApprovalHistory(workspace, {
            id: randomUUID(),
            approvalId,
            fileId: freshFile.id,
            versionNumber: version.versionNumber,
            eventKind: "locked",
            actorId: user,
            detail: { reason: "pending_approval", approvalId },
            createdAt: at,
          });
          await announce(caller, "drive.file.locked", {
            fileId: freshFile.id,
            lockedBy: user,
            reason: "pending_approval",
            approvalId,
          }, freshFile.id);
        }
      }

      return { approval: approvalRecord, steps: stepRecords };
    });

    await issueRequestsForActiveSteps(workspace, context, approval, file.name, steps);
    // Sync Drive file approval into the Decision Layer & any bound active Decision Goals (ADR 0117).
    const sourcePort = options.decisionSource?.();
    const identityPort = options.decisionIdentity?.();
    if (sourcePort) {
      try {
        const latestVer = await repository.fileVersions(workspace, file.id)
          .then((list) => list.find((v) => v.versionNumber === approval.versionNumber));
        const collabRevMatch = latestVer?.note?.match(/\bcollab:(\d+)\b/);
        const pinnedRev = collabRevMatch ? `collab:${collabRevMatch[1]}` : String(approval.contentRevision);
        const approverUserIds = [...new Set(steps.flatMap((s) => s.resolvedUserIds).filter((uid) => !uid.startsWith("external:")))];
        const proposed = await sourcePort.propose(context, {
          sourceKind: "approval",
          sourceModule: "files",
          sourceRef: { workspace, type: "drive.approval", id: approval.id },
          sourcePath: "structured",
          question: message ? `Approve "${file.name}" (v${approval.versionNumber}): ${message}` : `Approve "${file.name}" (v${approval.versionNumber})`,
          ownerId: user,
          deciderIds: approverUserIds,
          materials: [{
            kind: "document",
            title: `${file.name} (v${approval.versionNumber})`,
            pinned: {
              resource: fileRef(workspace, file.id),
              revision: pinnedRev,
              anchor: {
                kind: "source",
                href: `#/file/${encodeURIComponent(file.id)}?viewSnapshot=1&docVersion=${approval.versionNumber}${collabRevMatch ? `&nativeRevision=${collabRevMatch[1]}` : ""}`,
              },
            },
            stale: false,
          }],
        });
        if (identityPort) {
          const boundGoals = await identityPort.goalsForResource(context, fileRef(workspace, file.id)).catch(() => []);
          for (const g of boundGoals) {
            await identityPort.linkDecisionToGoal(context, g.id, proposed.id).catch(() => undefined);
          }
        }
      } catch {
        // Decision-layer sync is best-effort and never blocks Drive approval creation.
      }
    }
    const email = await callerEmailOf(workspace, user);
    const fresh = (await repository.fileApproval(workspace, approval.id)) ?? approval;
    const [view] = await hydrateApprovals(workspace, [fresh], { userId: user, email, canManageFileIds: new Set([file.id]) }, new Map([[file.id, { name: file.name, kind: file.kind }]]));
    return view;
  }

  /**
   * Releases a `pending_approval` lock held by `endingApprovalId` ONLY if no other pending approval
   * on the same file requested `lockOnRequest: true`; otherwise transfers lock ownership to it.
   */
  async function releaseOrTransferPendingLock(
    store: FilesRepository,
    caller: Caller,
    fileId: string,
    endingApprovalId: string,
    versionNumber: number,
    reason: string,
    at: number,
  ): Promise<void> {
    const { workspace, user } = caller;
    const currentLock = await store.fileLock(workspace, fileId);
    if (!currentLock?.locked || currentLock.lockReason !== "pending_approval" || currentLock.lockedForApprovalId !== endingApprovalId) {
      return;
    }
    const otherLockHolders = (await store.fileApprovals(workspace, { fileId, status: "pending" }))
      .filter((entry) => entry.id !== endingApprovalId && entry.lockOnRequest);
    if (otherLockHolders.length > 0) {
      const nextHolder = otherLockHolders[0];
      await store.putFileLock(workspace, {
        ...currentLock,
        lockedForApprovalId: nextHolder.id,
        note: nextHolder.message ?? "Locked while under approval review",
      });
      return;
    }
    await store.putFileLock(workspace, {
      ...currentLock,
      locked: false,
      unlockedBy: user,
      unlockedAt: at,
      unlockReason: reason,
    });
    await store.addFileApprovalHistory(workspace, {
      id: randomUUID(),
      approvalId: endingApprovalId,
      fileId,
      versionNumber,
      eventKind: "unlocked",
      actorId: user,
      detail: { reason, previousApprovalId: endingApprovalId },
      createdAt: at,
    });
    await announce(caller, "drive.file.unlocked", {
      fileId,
      unlockedBy: user,
      reason,
      previousApprovalId: endingApprovalId,
    }, fileId);
  }

  /**
   * Determines whether a caller without file read access is directly permitted to see an approval:
   * the requester, anyone who already recorded a decision, or an approver on a currently active step
   * (so sequential Step 2+ non-readers cannot inspect an approval before it reaches them).
   */
  function directlyVisibleTo(callerUserId: string, approval: StoredFileApproval, steps: StoredFileApprovalStep[], email?: string): boolean {
    if (approval.requestedBy === callerUserId) return true;
    if (steps.some((s) => s.decidedBy === callerUserId || s.memberDecisions.some((m) => m.userId === callerUserId))) {
      return true;
    }
    if (approval.status === "pending") {
      return activeStepsOf(approval.mode, steps).some((s) => stepMatchesCaller(s, callerUserId, email));
    }
    return false;
  }

  async function listApprovals(
    context: ExecutionContext,
    filter: { fileId?: string; status?: FileApprovalStatus; role?: "all" | "requested" | "awaiting" | "decided"; limit?: number } = {},
    view?: FileView,
  ): Promise<FileApprovalView[]> {
    const caller = callerOf(context);
    const { workspace, user } = caller;
    if (filter.fileId) {
      // Allow file readers OR directly visible participants (requester, decider, or active-step approver).
      const allForFile = await repository.fileApprovals(workspace, { fileId: filter.fileId, status: filter.status });
      if (!allForFile.length && view?.id === filter.fileId) return [];
      const mayRead = await access.may(caller, filter.fileId, "read");
      const stepsAll = await repository.allFileApprovalSteps(workspace, allForFile.map((a) => a.id));
      const stepsById = new Map<string, StoredFileApprovalStep[]>();
      for (const s of stepsAll) {
        const arr = stepsById.get(s.approvalId) ?? [];
        arr.push(s);
        stepsById.set(s.approvalId, arr);
      }
      const email = await callerEmailOf(workspace, user);
      const visible = mayRead
        ? allForFile
        : allForFile.filter((a) => directlyVisibleTo(user, a, stepsById.get(a.id) ?? [], email));
      if (!mayRead && visible.length === 0) {
        await access.check(caller, filter.fileId, "read");
      }
      const canManage = await access.may(caller, filter.fileId, "edit");
      const hydrated = await hydrateApprovals(workspace, visible, { userId: user, email, canManageFileIds: canManage ? new Set([filter.fileId]) : new Set() });
      return applyRoleFilter(hydrated, user, filter.role, filter.limit);
    }

    const raw = await repository.fileApprovals(workspace, { status: filter.status });
    if (!raw.length) return [];
    const stepsAll = await repository.allFileApprovalSteps(workspace, raw.map((a) => a.id));
    const stepsById = new Map<string, StoredFileApprovalStep[]>();
    for (const s of stepsAll) {
      const arr = stepsById.get(s.approvalId) ?? [];
      arr.push(s);
      stepsById.set(s.approvalId, arr);
    }
    const email = await callerEmailOf(workspace, user);
    const readableCache = new Map<string, boolean>();
    const editableFiles = new Set<string>();
    const visible: StoredFileApproval[] = [];
    for (const approval of raw) {
      const steps = stepsById.get(approval.id) ?? [];
      let ok = directlyVisibleTo(user, approval, steps, email);
      if (!ok) {
        let canRead = readableCache.get(approval.fileId);
        if (canRead === undefined) {
          canRead = await access.may(caller, approval.fileId, "read");
          readableCache.set(approval.fileId, canRead);
        }
        ok = canRead;
      }
      if (ok) {
        visible.push(approval);
        if (await access.may(caller, approval.fileId, "edit")) editableFiles.add(approval.fileId);
      }
    }
    const hydrated = await hydrateApprovals(workspace, visible, { userId: user, email, canManageFileIds: editableFiles });
    return applyRoleFilter(hydrated, user, filter.role, filter.limit);
  }

  function applyRoleFilter(
    views: FileApprovalView[],
    userId: string,
    role: "all" | "requested" | "awaiting" | "decided" | undefined,
    limit?: number,
  ): FileApprovalView[] {
    let filtered = views;
    if (role === "requested") filtered = views.filter((v) => v.requestedBy === userId);
    else if (role === "awaiting") filtered = views.filter((v) => v.canDecide === true);
    else if (role === "decided") {
      filtered = views.filter((v) => v.steps.some((s) => s.decidedBy === userId || s.memberDecisions?.some((m) => m.userId === userId)));
    }
    return limit !== undefined ? filtered.slice(0, limit) : filtered;
  }

  async function getApproval(
    context: ExecutionContext,
    id: string,
  ): Promise<FileApprovalView & { history: FileApprovalHistoryEntry[]; lock: FileLockState }> {
    const caller = callerOf(context);
    const { workspace, user } = caller;
    const approval = await repository.fileApproval(workspace, id);
    if (!approval) throw new WorkspaceError("not_found", "There is no such file approval request.");
    const steps = await repository.fileApprovalSteps(workspace, id);
    const email = await callerEmailOf(workspace, user);
    const mayReadFile = await access.may(caller, approval.fileId, "read");
    if (!mayReadFile && !directlyVisibleTo(user, approval, steps, email)) {
      throw new WorkspaceError("not_found", "There is no such file approval request.");
    }
    const canManage = await access.may(caller, approval.fileId, "edit");
    const [[view], historyRows, rawLock] = await Promise.all([
      hydrateApprovals(workspace, [approval], { userId: user, email, canManageFileIds: canManage ? new Set([approval.fileId]) : new Set() }),
      repository.fileApprovalHistory(workspace, { approvalId: id }),
      lockStateOf(workspace, approval.fileId),
    ]);
    const lock: FileLockState = mayReadFile
      ? rawLock
      : {
        fileId: approval.fileId,
        locked: rawLock.locked,
        ...(rawLock.locked && rawLock.lockReason ? { lockReason: rawLock.lockReason } : {}),
      };
    const history = await hydrateHistory(workspace, historyRows);
    return { ...view, history, lock };
  }

  async function decideApproval(
    context: ExecutionContext,
    input: { id: string; decision: "approved" | "declined"; comment?: string; stepId?: string; expectedVersion?: number },
    sourceRequestId?: string,
  ): Promise<FileApprovalView> {
    const caller = callerOf(context);
    const { workspace, user } = caller;
    if (context.actor.kind === "service") {
      throw new WorkspaceError("forbidden", "Service accounts cannot decide file approval requests.");
    }
    if (agentCall(context)) {
      throw new WorkspaceError("forbidden", "File approval decisions must be made directly by the assigned approver, not autonomously by an agent or delegated app.");
    }
    const comment = input.comment?.trim() ? input.comment.trim().slice(0, MAX_COMMENT) : undefined;
    const email = await callerEmailOf(workspace, user);

    // Pre-fetch approval & people names outside the Drive transaction (PostgreSQL lock discipline).
    const preApproval = await repository.fileApproval(workspace, input.id);
    if (!preApproval) throw new WorkspaceError("not_found", "There is no such file approval request.");
    const preSteps = await repository.fileApprovalSteps(workspace, input.id);
    const allUserIds = new Set<string>([user, preApproval.requestedBy]);
    for (const s of preSteps) {
      for (const uid of s.resolvedUserIds) allUserIds.add(uid);
      if (s.decidedBy) allUserIds.add(s.decidedBy);
      for (const md of s.memberDecisions) allUserIds.add(md.userId);
    }
    const people = await peopleMap(workspace, allUserIds);

    const at = now();
    const outcome = await repository.atomically(async (store) => {
      const approval = await store.fileApproval(workspace, input.id);
      if (!approval) throw new WorkspaceError("not_found", "There is no such file approval request.");
      const steps = await store.fileApprovalSteps(workspace, approval.id);
      if (approval.status !== "pending") {
        throw new WorkspaceError("conflict", `This approval request is already ${approval.status}.`, { retryable: false });
      }
      if (approval.requestedBy === user) {
        throw new WorkspaceError("forbidden", "You cannot decide your own file approval request.");
      }
      if (input.expectedVersion !== undefined && approval.versionNumber !== input.expectedVersion) {
        throw new WorkspaceError(
          "conflict",
          `This file was updated to version ${approval.versionNumber} (you were reviewing version ${input.expectedVersion}). Review the latest version before deciding.`,
          { detail: { reason: "version_changed", expectedVersion: input.expectedVersion, currentVersion: approval.versionNumber }, retryable: false },
        );
      }

      const assignedSteps = steps.filter((s) => stepMatchesCaller(s, user, email));
      if (!assignedSteps.length) {
        throw new WorkspaceError("forbidden", "You are not an assigned approver on this file approval request.");
      }

      let targetStep: StoredFileApprovalStep | undefined;
      if (input.stepId) {
        targetStep = assignedSteps.find((s) => s.id === input.stepId);
        if (!targetStep) {
          throw new WorkspaceError("forbidden", "You are not assigned to the specified approval step.");
        }
      } else {
        targetStep = assignedSteps.find((s) => s.decision === "pending" && !s.memberDecisions.some((m) => m.userId === user))
          ?? assignedSteps.find((s) => s.decision === "pending")
          ?? assignedSteps[0];
      }

      if (approval.mode === "sequential") {
        const firstIncomplete = steps.find((s) => s.decision !== "approved");
        if (firstIncomplete && targetStep.stepOrder > firstIncomplete.stepOrder) {
          throw new WorkspaceError(
            "conflict",
            `Step ${firstIncomplete.stepOrder + 1} must be approved before you can decide step ${targetStep.stepOrder + 1}.`,
            { detail: { reason: "out_of_order", requiredStepOrder: firstIncomplete.stepOrder, stepOrder: targetStep.stepOrder }, retryable: false },
          );
        }
      }

      if (targetStep.decision !== "pending") {
        if (targetStep.decision === input.decision && targetStep.decidedBy === user) {
          return { approval, steps, requestsToWithdraw: [] as string[], fileName: "" };
        }
        throw new WorkspaceError("conflict", `This approval step is already ${targetStep.decision}.`, { retryable: false });
      }

      const priorMemberVote = targetStep.memberDecisions.find((m) => m.userId === user);
      if (priorMemberVote) {
        if (priorMemberVote.decision === input.decision) {
          return { approval, steps, requestsToWithdraw: [] as string[], fileName: "" };
        }
        throw new WorkspaceError("conflict", `You already ${priorMemberVote.decision} this approval step.`, { retryable: false });
      }

      const fileCatalog = await store.catalog(workspace, [approval.fileId]);
      const file = fileCatalog.find((entry) => entry.id === approval.fileId);
      if (!file || isTrashed(fileCatalog, file)) {
        throw new WorkspaceError("conflict", "The file is no longer available for approval.");
      }

      const requestsToWithdraw: string[] = [];

      if (input.decision === "declined") {
        const updatedStep: StoredFileApprovalStep = {
          ...targetStep,
          decision: "declined",
          comment,
          decidedBy: user,
          decidedAt: at,
          memberDecisions: [
            ...targetStep.memberDecisions.filter((m) => m.userId !== user),
            { userId: user, name: nameOf(people, user), decision: "declined", ...(comment ? { comment } : {}), decidedAt: at },
          ],
        };
        if (targetStep.requestId) requestsToWithdraw.push(targetStep.requestId);
        await store.putFileApprovalStep(workspace, updatedStep);

        for (const other of steps) {
          if (other.id === targetStep.id) continue;
          if (other.requestId) requestsToWithdraw.push(other.requestId);
          if (other.decision === "pending") {
            await store.putFileApprovalStep(workspace, { ...other, decision: "cancelled" });
          }
        }
        const declinedApproval: StoredFileApproval = {
          ...approval,
          status: "declined",
          updatedAt: at,
          completedAt: at,
        };
        await store.putFileApproval(workspace, declinedApproval);
        await store.addFileApprovalHistory(workspace, {
          id: randomUUID(),
          approvalId: approval.id,
          fileId: approval.fileId,
          versionNumber: approval.versionNumber,
          eventKind: "declined_step",
          actorId: user,
          detail: { stepId: targetStep.id, stepOrder: targetStep.stepOrder, ...(comment ? { comment } : {}) },
          createdAt: at,
        });
        await store.addFileApprovalHistory(workspace, {
          id: randomUUID(),
          approvalId: approval.id,
          fileId: approval.fileId,
          versionNumber: approval.versionNumber,
          eventKind: "completed",
          actorId: user,
          detail: { status: "declined" },
          createdAt: at,
        });
        await announce(caller, "drive.approval.decided", {
          approvalId: approval.id,
          fileId: approval.fileId,
          stepId: targetStep.id,
          stepOrder: targetStep.stepOrder,
          versionNumber: approval.versionNumber,
          decision: "declined",
          decidedBy: user,
          ...(comment ? { comment } : {}),
        }, approval.fileId);
        await announce(caller, "drive.approval.completed", {
          approvalId: approval.id,
          fileId: approval.fileId,
          versionNumber: approval.versionNumber,
          status: "declined",
          approverIds: [],
          locked: false,
        }, approval.fileId);

        // Release or transfer pending_approval lock if this request held it during review.
        await releaseOrTransferPendingLock(store, caller, approval.fileId, approval.id, approval.versionNumber, "Approval request declined", at);

        return { approval: declinedApproval, steps: await store.fileApprovalSteps(workspace, approval.id), requestsToWithdraw, fileName: file.name };
      }

      // Decision is "approved".
      const nextMemberDecisions = [
        ...targetStep.memberDecisions.filter((m) => m.userId !== user),
        { userId: user, name: nameOf(people, user), decision: "approved" as const, ...(comment ? { comment } : {}), decidedAt: at },
      ];
      const stepComplete = !targetStep.requireAll
        || targetStep.resolvedUserIds.length <= 1
        || targetStep.resolvedUserIds.every((uid) => nextMemberDecisions.some((m) => m.userId === uid && m.decision === "approved"));

      const updatedStep: StoredFileApprovalStep = {
        ...targetStep,
        decision: stepComplete ? "approved" : "pending",
        comment: comment ?? targetStep.comment,
        decidedBy: stepComplete ? user : targetStep.decidedBy,
        decidedAt: stepComplete ? at : targetStep.decidedAt,
        // On partial requireAll votes, clear requestId so a fresh AP3 request is issued for remaining undecided members.
        requestId: stepComplete ? targetStep.requestId : undefined,
        memberDecisions: nextMemberDecisions,
      };
      if (targetStep.requestId) requestsToWithdraw.push(targetStep.requestId);
      await store.putFileApprovalStep(workspace, updatedStep);

      await store.addFileApprovalHistory(workspace, {
        id: randomUUID(),
        approvalId: approval.id,
        fileId: approval.fileId,
        versionNumber: approval.versionNumber,
        eventKind: "approved_step",
        actorId: user,
        detail: { stepId: targetStep.id, stepOrder: targetStep.stepOrder, stepComplete, ...(comment ? { comment } : {}) },
        createdAt: at,
      });
      await announce(caller, "drive.approval.decided", {
        approvalId: approval.id,
        fileId: approval.fileId,
        stepId: targetStep.id,
        stepOrder: targetStep.stepOrder,
        versionNumber: approval.versionNumber,
        decision: "approved",
        decidedBy: user,
        ...(comment ? { comment } : {}),
      }, approval.fileId);

      const allUpdatedSteps = steps.map((s) => s.id === updatedStep.id ? updatedStep : s);
      const allApproved = allUpdatedSteps.every((s) => s.decision === "approved");

      if (allApproved) {
        const approverIds: string[] = [];
        for (const s of allUpdatedSteps) {
          if (s.requireAll && s.memberDecisions.length) {
            for (const m of s.memberDecisions) {
              if (m.decision === "approved" && !approverIds.includes(m.userId)) approverIds.push(m.userId);
            }
          } else if (s.decidedBy && !approverIds.includes(s.decidedBy)) {
            approverIds.push(s.decidedBy);
          }
        }
        const approverNames = approverIds.map((uid) => nameOf(people, uid));
        const summary = formatApprovalSummary(approverNames, at, approval.versionNumber);
        const completedApproval: StoredFileApproval = {
          ...approval,
          status: "approved",
          approvalSummary: summary,
          updatedAt: at,
          completedAt: at,
        };
        await store.putFileApproval(workspace, completedApproval);
        await store.addFileApprovalHistory(workspace, {
          id: randomUUID(),
          approvalId: approval.id,
          fileId: approval.fileId,
          versionNumber: approval.versionNumber,
          eventKind: "completed",
          actorId: user,
          detail: { status: "approved", approverIds, approverNames, summary },
          createdAt: at,
        });

        // Automatically lock the file on full approval!
        const currentLock = await store.fileLock(workspace, approval.fileId);
        await store.putFileLock(workspace, {
          ...(currentLock ?? { fileId: approval.fileId }),
          fileId: approval.fileId,
          locked: true,
          lockedBy: user,
          lockedAt: at,
          lockReason: "approved",
          lockedForApprovalId: approval.id,
          note: summary,
        });
        await store.addFileApprovalHistory(workspace, {
          id: randomUUID(),
          approvalId: approval.id,
          fileId: approval.fileId,
          versionNumber: approval.versionNumber,
          eventKind: "locked",
          actorId: user,
          detail: { reason: "approved", approvalId: approval.id, summary },
          createdAt: at,
        });
        await announce(caller, "drive.approval.completed", {
          approvalId: approval.id,
          fileId: approval.fileId,
          versionNumber: approval.versionNumber,
          status: "approved",
          approverIds,
          summary,
          locked: true,
        }, approval.fileId);
        await announce(caller, "drive.file.locked", {
          fileId: approval.fileId,
          lockedBy: user,
          reason: "approved",
          approvalId: approval.id,
        }, approval.fileId);

        return { approval: completedApproval, steps: allUpdatedSteps, requestsToWithdraw, fileName: file.name };
      }

      const nextApproval: StoredFileApproval = {
        ...approval,
        // Clear top-level requestId when the active request was ended on a partial requireAll vote.
        ...(approval.requestId && requestsToWithdraw.includes(approval.requestId) ? { requestId: undefined } : {}),
        updatedAt: at,
      };
      await store.putFileApproval(workspace, nextApproval);
      return { approval: nextApproval, steps: allUpdatedSteps, requestsToWithdraw, fileName: file.name };
    });

    if (outcome.requestsToWithdraw.length) {
      await withdrawRequests(workspace, outcome.requestsToWithdraw, `Approval step was ${input.decision}.`, sourceRequestId);
    }
    if (outcome.approval.status === "pending" && outcome.fileName) {
      await issueRequestsForActiveSteps(workspace, context, outcome.approval, outcome.fileName, outcome.steps);
    }
    if (outcome.approval.status === "approved" || outcome.approval.status === "declined") {
      await options.decisionSource?.()?.syncResolution(context, {
        sourceKind: "approval",
        sourceRef: { workspace, type: "drive.approval", id: outcome.approval.id },
        state: outcome.approval.status === "approved" ? "decided" : "withdrawn",
        decidedBy: user,
        decidedByKind: "person",
        rationale: comment ?? outcome.approval.approvalSummary ?? (outcome.approval.status === "approved" ? "Approved file version" : "Declined file version"),
      }).catch(() => undefined);
    }

    const canManage = await access.may(caller, outcome.approval.fileId, "edit");
    const fresh = (await repository.fileApproval(workspace, outcome.approval.id)) ?? outcome.approval;
    const [view] = await hydrateApprovals(workspace, [fresh], { userId: user, email, canManageFileIds: canManage ? new Set([fresh.fileId]) : new Set() });
    return view;
  }

  async function cancelApproval(context: ExecutionContext, id: string, reason?: string, sourceRequestId?: string): Promise<FileApprovalView> {
    if (context.role === "guest" && context.actor.kind !== "service") {
      throw new WorkspaceError("forbidden", "Guests cannot perform this file approval action.");
    }
    const caller = callerOf(context);
    const { workspace, user } = caller;
    const existing = await repository.fileApproval(workspace, id);
    if (!existing) throw new WorkspaceError("not_found", "There is no such file approval request.");
    const canEditFile = await access.may(caller, existing.fileId, "edit");
    if (existing.requestedBy !== user && !canEditFile) {
      throw new WorkspaceError("forbidden", "Only the requester or a file editor can cancel this approval request.");
    }
    const cleanReason = reason?.trim() ? reason.trim().slice(0, MAX_COMMENT) : undefined;
    const at = now();
    const { approval, requestsToWithdraw } = await repository.atomically(async (store) => {
      const current = await store.fileApproval(workspace, id);
      if (!current) throw new WorkspaceError("not_found", "There is no such file approval request.");
      if (current.status !== "pending") {
        if (current.status === "cancelled") return { approval: current, requestsToWithdraw: [] as string[] };
        throw new WorkspaceError("conflict", `This approval request is already ${current.status}.`, { retryable: false });
      }
      const steps = await store.fileApprovalSteps(workspace, id);
      const toWithdraw: string[] = [];
      for (const s of steps) {
        if (s.requestId) toWithdraw.push(s.requestId);
        if (s.decision === "pending") {
          await store.putFileApprovalStep(workspace, { ...s, decision: "cancelled" });
        }
      }
      if (current.requestId) toWithdraw.push(current.requestId);
      const cancelled: StoredFileApproval = {
        ...current,
        status: "cancelled",
        updatedAt: at,
        completedAt: at,
      };
      await store.putFileApproval(workspace, cancelled);
      await store.addFileApprovalHistory(workspace, {
        id: randomUUID(),
        approvalId: id,
        fileId: current.fileId,
        versionNumber: current.versionNumber,
        eventKind: "cancelled",
        actorId: user,
        detail: cleanReason ? { reason: cleanReason } : undefined,
        createdAt: at,
      });
      await announce(caller, "drive.approval.completed", {
        approvalId: id,
        fileId: current.fileId,
        versionNumber: current.versionNumber,
        status: "cancelled",
        approverIds: [],
        locked: false,
      }, current.fileId);

      // Release or transfer pending_approval lock if held by this cancelled approval.
      await releaseOrTransferPendingLock(store, caller, current.fileId, id, current.versionNumber, cleanReason ?? "Approval request cancelled", at);

      return { approval: cancelled, requestsToWithdraw: toWithdraw };
    });

    if (requestsToWithdraw.length) {
      await withdrawRequests(workspace, requestsToWithdraw, cleanReason ?? "Approval request was cancelled.", sourceRequestId);
    }
    const email = await callerEmailOf(workspace, user);
    const [view] = await hydrateApprovals(workspace, [approval], { userId: user, email, canManageFileIds: canEditFile ? new Set([approval.fileId]) : new Set() });
    return view;
  }

  async function lockFile(context: ExecutionContext, fileId: string, reason?: string): Promise<FileLockState> {
    if (context.role === "guest" && context.actor.kind !== "service") {
      throw new WorkspaceError("forbidden", "Guests cannot perform this file approval action.");
    }
    const caller = callerOf(context);
    const { workspace, user } = caller;
    await access.check(caller, fileId, "edit");
    const catalog = await repository.catalog(workspace, [fileId]);
    const file = catalog.find((entry) => entry.id === fileId);
    if (!file) throw new WorkspaceError("not_found", "There is no such file.");
    if (isContainer(file.kind)) throw new WorkspaceError("invalid_input", "Folders and shared drives cannot be file-locked.");
    if (isTrashed(catalog, file)) throw new WorkspaceError("conflict", "Restore the file from Trash before locking it.");
    const note = reason?.trim() ? reason.trim().slice(0, MAX_COMMENT) : undefined;
    const at = now();
    await repository.atomically(async (store) => {
      const existing = await store.fileLock(workspace, fileId);
      if (existing?.locked) return;
      const version = await ensureCurrentVersion(store, workspace, file, user, at);
      await store.putFileLock(workspace, {
        ...(existing ?? { fileId }),
        fileId,
        locked: true,
        lockedBy: user,
        lockedAt: at,
        lockReason: "manual",
        lockedForApprovalId: undefined,
        note,
      });
      await store.addFileApprovalHistory(workspace, {
        id: randomUUID(),
        fileId,
        versionNumber: version.versionNumber,
        eventKind: "locked",
        actorId: user,
        detail: { reason: "manual", ...(note ? { note } : {}) },
        createdAt: at,
      });
      await announce(caller, "drive.file.locked", {
        fileId,
        lockedBy: user,
        reason: "manual",
        approvalId: null,
      }, fileId);
    });
    noteAudit(context, { resource: fileRef(workspace, fileId), ...(note ? { ending: note } : {}) });
    return lockStateOf(workspace, fileId);
  }

  async function unlockFile(context: ExecutionContext, fileId: string, reason?: string): Promise<FileLockState> {
    if (context.role === "guest" && context.actor.kind !== "service") {
      throw new WorkspaceError("forbidden", "Guests cannot perform this file approval action.");
    }
    const caller = callerOf(context);
    const { workspace, user } = caller;
    // Unlocking requires editor (or manager/owner) permission on the file!
    await access.check(caller, fileId, "edit");
    const catalog = await repository.catalog(workspace, [fileId]);
    const file = catalog.find((entry) => entry.id === fileId);
    if (!file) throw new WorkspaceError("not_found", "There is no such file.");
    const unlockReason = reason?.trim() ? reason.trim().slice(0, MAX_COMMENT) : undefined;
    const at = now();
    const previousApprovalId = await repository.atomically(async (store) => {
      const existing = await store.fileLock(workspace, fileId);
      if (!existing?.locked) return undefined;
      const latest = await store.latestFileVersion(workspace, fileId);
      const versionNumber = latest?.versionNumber ?? 1;
      await store.putFileLock(workspace, {
        ...existing,
        locked: false,
        unlockedBy: user,
        unlockedAt: at,
        unlockReason,
      });
      await store.addFileApprovalHistory(workspace, {
        id: randomUUID(),
        approvalId: existing.lockedForApprovalId,
        fileId,
        versionNumber,
        eventKind: "unlocked",
        actorId: user,
        detail: { ...(unlockReason ? { reason: unlockReason } : {}), previousApprovalId: existing.lockedForApprovalId ?? null },
        createdAt: at,
      });
      await announce(caller, "drive.file.unlocked", {
        fileId,
        unlockedBy: user,
        reason: unlockReason ?? null,
        previousApprovalId: existing.lockedForApprovalId ?? null,
      }, fileId);
      return existing.lockedForApprovalId;
    });
    noteAudit(context, {
      resource: fileRef(workspace, fileId),
      ending: unlockReason ?? (previousApprovalId ? `unlocked_after_approval:${previousApprovalId}` : "unlocked"),
    });
    if (previousApprovalId) {
      await options.decisionIdentity?.()?.onResourceChanged(workspace, fileRef(workspace, fileId), {
        actorId: user,
        eventType: "drive.file.unlocked",
        summary: unlockReason
          ? `Approved file "${file.name}" was unlocked: ${unlockReason}`
          : `Approved file "${file.name}" was unlocked for further edits.`,
      }).catch(() => undefined);
    }
    return lockStateOf(workspace, fileId);
  }

  async function fileVersionsAndApprovals(context: ExecutionContext, fileId: string): Promise<FileVersionsAndApprovals> {
    const caller = callerOf(context);
    const { workspace, user } = caller;
    await access.check(caller, fileId, "read");
    const catalog = await repository.catalog(workspace, [fileId]);
    const file = catalog.find((entry) => entry.id === fileId);
    if (!file) throw new WorkspaceError("not_found", "There is no such file.");

    let versions = await repository.fileVersions(workspace, fileId);
    if (!versions.length) {
      // Synthesize initial version 1 view without mutating read-only queries.
      const stored = await repository.content(workspace, fileId);
      versions = [{
        id: `v1:${file.id}`,
        fileId: file.id,
        versionNumber: 1,
        contentRevision: contentRevision(file),
        ...(contentHashOf(stored) ? { contentHash: contentHashOf(stored) } : {}),
        ...(contentSizeOf(stored, file.size) !== undefined ? { size: contentSizeOf(stored, file.size) } : {}),
        createdBy: file.owner,
        createdAt: contentRevision(file),
      }];
    }
    const [rawApprovals, historyRows, lock, canManage, email] = await Promise.all([
      repository.fileApprovals(workspace, { fileId }),
      repository.fileApprovalHistory(workspace, { fileId }),
      lockStateOf(workspace, fileId),
      access.may(caller, fileId, "edit"),
      callerEmailOf(workspace, user),
    ]);
    const approvals = await hydrateApprovals(
      workspace,
      rawApprovals,
      { userId: user, email, canManageFileIds: canManage ? new Set([fileId]) : new Set() },
      new Map([[file.id, { name: file.name, kind: file.kind }]]),
    );
    const history = await hydrateHistory(workspace, historyRows);
    const people = await peopleMap(workspace, versions.map((v) => v.createdBy));

    const stampsByVersion = new Map<number, FileVersionApprovalStamp[]>();
    for (const a of approvals) {
      if (a.status !== "approved" || !a.completedAt) continue;
      const approverIds: string[] = [];
      const approverNames: string[] = [];
      for (const s of a.steps) {
        if (s.requireAll && s.memberDecisions?.length) {
          for (const m of s.memberDecisions) {
            if (m.decision === "approved" && !approverIds.includes(m.userId)) {
              approverIds.push(m.userId);
              approverNames.push(m.name ?? m.userId);
            }
          }
        } else if (s.decidedBy && !approverIds.includes(s.decidedBy)) {
          approverIds.push(s.decidedBy);
          approverNames.push(s.decidedByName ?? s.decidedBy);
        }
      }
      const stamp: FileVersionApprovalStamp = {
        approvalId: a.id,
        versionNumber: a.versionNumber,
        status: a.status,
        mode: a.mode,
        approverIds,
        approverNames,
        approvedAt: a.completedAt,
        requestedBy: a.requestedBy,
        ...(a.requestedByName ? { requestedByName: a.requestedByName } : {}),
        ...(a.message ? { message: a.message } : {}),
        summary: a.approvalSummary ?? formatApprovalSummary(approverNames, a.completedAt, a.versionNumber),
      };
      const list = stampsByVersion.get(a.versionNumber) ?? [];
      list.push(stamp);
      stampsByVersion.set(a.versionNumber, list);
    }

    const versionEntries: FileVersionEntry[] = versions
      .sort((a, b) => b.versionNumber - a.versionNumber)
      .map((v) => ({
        id: v.id,
        fileId: v.fileId,
        versionNumber: v.versionNumber,
        contentRevision: v.contentRevision,
        ...(v.contentHash ? { contentHash: v.contentHash } : {}),
        ...(v.size !== undefined ? { size: v.size } : {}),
        createdBy: v.createdBy,
        createdByName: nameOf(people, v.createdBy),
        createdAt: v.createdAt,
        ...(v.note ? { note: v.note } : {}),
        approvals: stampsByVersion.get(v.versionNumber) ?? [],
      }));

    return {
      fileId: file.id,
      fileName: file.name,
      fileKind: file.kind,
      currentVersion: versionEntries[0]?.versionNumber ?? 1,
      lock,
      versions: versionEntries,
      approvals,
      history,
    };
  }

  // Hook into AP3 so approving, declining, or cancelling a linked file-approval request via phone/link
  // (`workspace.request.decide` / `workspace.request.cancel`) stays atomically synchronized with Drive.
  requests?.registerDecisionHandler?.({
    capability: "drive.approval.decide",
    async decide(request, decider, decision, reason) {
      const payload = request.payload as { approvalId?: string; stepId?: string; versionNumber?: number } | undefined;
      if (!payload?.approvalId) return;
      await decideApproval(
        decider,
        {
          id: payload.approvalId,
          decision: decision === "approve" ? "approved" : "declined",
          ...(reason ? { comment: reason } : {}),
          ...(payload.stepId ? { stepId: payload.stepId } : {}),
          ...(typeof payload.versionNumber === "number" ? { expectedVersion: payload.versionNumber } : {}),
        },
        request.id,
      );
    },
    async cancel(request, context) {
      const payload = request.payload as { approvalId?: string } | undefined;
      if (!payload?.approvalId) return;
      await cancelApproval(context, payload.approvalId, "Cancelled via workspace requests", request.id);
    },
  });

  /* ---- Schemas & Capabilities ---- */

  const base = { version: 1, module: "drive", channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false } as const;
  const query = { ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
  const command = { ...base, kind: "command", effect: "write", requires: { scopes: ["write"] } } as const;
  const readOnly = { state: "unsupported", reason: "The store this workspace keeps its files in only reads." } as const;

  const targetSchema: JsonSchema = {
    type: "object",
    required: ["kind"],
    additionalProperties: false,
    description: "One approver target: a named user, a group, the requester's manager, a department head, an organization role, or an external email.",
    properties: {
      kind: { enum: [...FILE_APPROVAL_TARGET_KINDS], description: "Target kind: user, group, manager, department_head, role, or external." },
      userId: { type: "string", minLength: 1, description: "User id when kind is user." },
      groupId: { type: "string", minLength: 1, description: "Group id when kind is group." },
      departmentId: { type: "string", minLength: 1, description: "Optional department id when kind is department_head or role; defaults to the requester's primary department." },
      roleId: { type: "string", minLength: 1, description: "Organization role id when kind is role." },
      level: { type: "integer", minimum: 1, maximum: 5, description: "Reporting chain depth when kind is manager (default 1 for direct manager)." },
      requireAll: { type: "boolean", description: "For multi-user targets (group, department_head, role), require every resolved member to approve instead of any one." },
      email: { type: "string", minLength: 3, description: "Email address when kind is external." },
      name: { type: "string", maxLength: 120, description: "Optional display name when kind is external." },
    },
  };

  const lockStateSchema: JsonSchema = {
    type: "object",
    required: ["fileId", "locked"],
    properties: {
      fileId: { type: "string" },
      locked: { type: "boolean" },
      lockReason: { enum: [...FILE_LOCK_REASONS] },
      lockedBy: { type: "string" },
      lockedByName: { type: "string" },
      lockedAt: { type: "number" },
      lockedForApprovalId: { type: "string" },
      note: { type: "string" },
      unlockedBy: { type: "string" },
      unlockedByName: { type: "string" },
      unlockedAt: { type: "number" },
      unlockReason: { type: "string" },
    },
  };

  const stepSchema: JsonSchema = {
    type: "object",
    required: ["id", "approvalId", "stepOrder", "targetKind", "requireAll", "resolvedUserIds", "decision"],
    properties: {
      id: { type: "string" },
      approvalId: { type: "string" },
      stepOrder: { type: "integer" },
      targetKind: { enum: [...FILE_APPROVAL_TARGET_KINDS] },
      targetId: { type: "string" },
      targetLabel: { type: "string" },
      requireAll: { type: "boolean" },
      resolvedUserIds: { type: "array", items: { type: "string" } },
      resolvedUsers: { type: "array", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, email: { type: "string" } } } },
      decision: { enum: [...FILE_APPROVAL_STEP_DECISIONS] },
      comment: { type: "string" },
      decidedBy: { type: "string" },
      decidedByName: { type: "string" },
      decidedAt: { type: "number" },
      requestId: { type: "string" },
      memberDecisions: {
        type: "array",
        items: {
          type: "object",
          properties: {
            userId: { type: "string" }, name: { type: "string" }, decision: { enum: ["approved", "declined"] },
            comment: { type: "string" }, decidedAt: { type: "number" },
          },
        },
      },
    },
  };

  const approvalRequired = [
    "id", "workspace", "fileId", "status", "mode", "versionNumber", "versionId", "contentRevision",
    "requestedBy", "lockOnRequest", "resetCount", "createdAt", "updatedAt", "steps",
  ];
  const approvalProperties: Record<string, JsonSchema> = {
    id: { type: "string" },
    workspace: { type: "string" },
    fileId: { type: "string" },
    fileName: { type: "string" },
    fileKind: { type: "string" },
    status: { enum: [...FILE_APPROVAL_STATUSES] },
    mode: { enum: [...FILE_APPROVAL_MODES] },
    versionNumber: { type: "integer" },
    versionId: { type: "string" },
    contentRevision: { type: "number" },
    contentHash: { type: "string" },
    requestedBy: { type: "string" },
    requestedByName: { type: "string" },
    message: { type: "string" },
    dueAt: { type: "number" },
    lockOnRequest: { type: "boolean" },
    requestId: { type: "string" },
    link: { type: "string" },
    resetCount: { type: "integer" },
    approvalSummary: { type: "string" },
    createdAt: { type: "number" },
    updatedAt: { type: "number" },
    completedAt: { type: "number" },
    steps: { type: "array", items: stepSchema },
    canDecide: { type: "boolean" },
    actionableStepIds: { type: "array", items: { type: "string" } },
    canCancel: { type: "boolean" },
  };
  const approvalSchema: JsonSchema = {
    type: "object",
    required: approvalRequired,
    properties: approvalProperties,
  };

  const historyEntrySchema: JsonSchema = {
    type: "object",
    required: ["id", "fileId", "versionNumber", "eventKind", "actorId", "createdAt"],
    properties: {
      id: { type: "string" },
      approvalId: { type: "string" },
      fileId: { type: "string" },
      versionNumber: { type: "integer" },
      eventKind: { enum: [...FILE_APPROVAL_HISTORY_KINDS] },
      actorId: { type: "string" },
      actorName: { type: "string" },
      detail: { type: "object" },
      createdAt: { type: "number" },
    },
  };

  const writableOnly = () => (repository.readOnly ? readOnly : { state: "ready" as const });

  const capabilities: Capability[] = [
    {
      definition: {
        ...command,
        id: "drive.approval.request",
        idempotent: false,
        audited: true,
        acts: [
          { act: "create", resource: "drive.approval", reaches: ["people"] },
          { act: "edit", resource: "drive.file", target: "fileId" },
        ],
        description: "Requests version-bound approval on any Drive file (document, sheet, slide, smart table, PDF, image or Office upload) from one or more approvers (people, groups, requester's manager, department head, role, or external email when allowed), in parallel or in order, with optional message, due date and immediate lock.",
        input: {
          type: "object",
          required: ["fileId", "approvers"],
          additionalProperties: false,
          properties: {
            fileId: { type: "string", minLength: 1, description: "Id of the Drive file to send for approval." },
            approvers: { type: "array", minItems: 1, maxItems: MAX_APPROVERS, items: targetSchema, description: "Ordered list of approver targets." },
            mode: { enum: [...FILE_APPROVAL_MODES], description: "parallel (default) notifies all approvers at once; sequential requires each step in order." },
            message: { type: "string", maxLength: MAX_MESSAGE, description: "Optional instructions or note for approvers." },
            dueAt: { type: "number", description: "Optional due date timestamp in milliseconds since 1970." },
            lockOnRequest: { type: "boolean", description: "When true, locks the file immediately while under review." },
          },
        },
        output: approvalSchema,
      } satisfies CapabilityDefinition,
      availability: writableOnly,
      run: (input, context) => requestApproval(context, input as Parameters<typeof requestApproval>[1]),
    },
    {
      definition: {
        ...query,
        id: "drive.approval.list",
        acts: [{ act: "read", resource: "drive.approval" }],
        description: "Lists Drive file approval requests visible to the caller, optionally filtered by fileId, status (pending, approved, declined, cancelled), caller role (all, requested, awaiting, decided) and limit. Includes resolved approver steps and whether the caller can decide right now.",
        input: {
          type: "object",
          additionalProperties: false,
          properties: {
            fileId: { type: "string", minLength: 1, description: "Optional Drive file id to filter approvals for one file." },
            status: { enum: [...FILE_APPROVAL_STATUSES], description: "Optional status filter." },
            role: { enum: ["all", "requested", "awaiting", "decided"], description: "Filter to requests asked by caller, awaiting caller's decision, or decided by caller." },
            limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum number of approval requests to return." },
          },
        },
        output: { type: "array", items: approvalSchema },
      } satisfies CapabilityDefinition,
      run: (input, context) => listApprovals(context, (input ?? {}) as Parameters<typeof listApprovals>[1]),
    },
    {
      definition: {
        ...query,
        id: "drive.approval.get",
        acts: [{ act: "read", resource: "drive.approval", target: "id" }],
        description: "Reads one Drive file approval request by id, including its bound version, ordered approver steps, current file lock state and immutable approval history (requests, decisions, resets on edit, locks and unlocks).",
        input: {
          type: "object",
          required: ["id"],
          additionalProperties: false,
          properties: {
            id: { type: "string", minLength: 1, description: "Id of the file approval request." },
          },
        },
        output: {
          type: "object",
          required: [...approvalRequired, "history", "lock"],
          properties: {
            ...approvalProperties,
            history: { type: "array", items: historyEntrySchema },
            lock: lockStateSchema,
          },
        },
      } satisfies CapabilityDefinition,
      run: ({ id }: { id: string }, context) => getApproval(context, id),
    },
    {
      definition: {
        ...command,
        id: "drive.approval.decide",
        idempotent: true,
        audited: true,
        acts: [{ act: "approve", resource: "drive.approval", target: "id" }],
        description: "Records an assigned approver's decision (approved or declined) with an optional comment on an active step of a Drive file approval request. Enforces sequential step order and non-self-approval. When all required steps approve, permanently attaches the approval stamp to the version and automatically locks the file.",
        input: {
          type: "object",
          required: ["id", "decision"],
          additionalProperties: false,
          properties: {
            id: { type: "string", minLength: 1, description: "Id of the file approval request." },
            decision: { enum: ["approved", "declined"], description: "Approver's decision: approved or declined." },
            comment: { type: "string", maxLength: MAX_COMMENT, description: "Optional reviewer comment." },
            stepId: { type: "string", minLength: 1, description: "Optional specific step id when the caller appears on multiple steps." },
            expectedVersion: { type: "integer", minimum: 1, description: "Optional file version number inspected by the reviewer; rejects with 409 conflict if the file moved to a newer version." },
          },
        },
        output: approvalSchema,
      } satisfies CapabilityDefinition,
      availability: (context) => {
        if (repository.readOnly) return readOnly;
        if (context.actor.kind === "service") {
          return { state: "unsupported", reason: "Service accounts cannot decide personal file approval requests." };
        }
        return { state: "ready" };
      },
      run: (input, context) => decideApproval(context, input as Parameters<typeof decideApproval>[1]),
    },
    {
      definition: {
        ...command,
        id: "drive.approval.cancel",
        idempotent: true,
        audited: true,
        acts: [{ act: "cancel", resource: "drive.approval", target: "id" }],
        description: "Cancels a pending Drive file approval request as the requester or a file editor, withdrawing linked decision prompts and releasing any pending-approval lock held by this request.",
        input: {
          type: "object",
          required: ["id"],
          additionalProperties: false,
          properties: {
            id: { type: "string", minLength: 1, description: "Id of the pending file approval request to cancel." },
            reason: { type: "string", maxLength: MAX_COMMENT, description: "Optional cancellation reason." },
          },
        },
        output: approvalSchema,
      } satisfies CapabilityDefinition,
      availability: writableOnly,
      run: ({ id, reason }: { id: string; reason?: string }, context) => cancelApproval(context, id, reason),
    },
    {
      definition: {
        ...command,
        id: "drive.file.lock",
        idempotent: true,
        audited: true,
        acts: [{ act: "edit", resource: "drive.file", target: "id" }],
        description: "Locks a Drive file against edits, saves, uploads, renames, moves, trashing and deletion until an editor explicitly unlocks it. Emits drive.file.locked.",
        input: {
          type: "object",
          required: ["id"],
          additionalProperties: false,
          properties: {
            id: { type: "string", minLength: 1, description: "Id of the Drive file to lock." },
            reason: { type: "string", maxLength: MAX_COMMENT, description: "Optional lock note explaining why the file is locked." },
          },
        },
        output: lockStateSchema,
      } satisfies CapabilityDefinition,
      availability: writableOnly,
      run: ({ id, reason }: { id: string; reason?: string }, context) => lockFile(context, id, reason),
    },
    {
      definition: {
        ...command,
        id: "drive.file.unlock",
        idempotent: true,
        audited: true,
        acts: [{ act: "edit", resource: "drive.file", target: "id" }],
        description: "Unlocks a locked Drive file with an audited record and optional reason. Requires editor or manager permission on the file. Subsequent edits create a new version while preserving completed approval records on earlier versions.",
        input: {
          type: "object",
          required: ["id"],
          additionalProperties: false,
          properties: {
            id: { type: "string", minLength: 1, description: "Id of the locked Drive file to unlock." },
            reason: { type: "string", maxLength: MAX_COMMENT, description: "Optional unlock reason recorded in the audit log and approval history." },
          },
        },
        output: lockStateSchema,
      } satisfies CapabilityDefinition,
      availability: writableOnly,
      run: ({ id, reason }: { id: string; reason?: string }, context) => unlockFile(context, id, reason),
    },
    {
      definition: {
        ...query,
        id: "drive.file.versions",
        acts: [{ act: "read", resource: "drive.file", target: "id" }],
        description: "Reads a Drive file's version history, current lock state, active and past approval requests, and immutable approval history, showing permanent per-version approval stamps such as \"Approved by ... on ..., version N\".",
        input: {
          type: "object",
          required: ["id"],
          additionalProperties: false,
          properties: {
            id: { type: "string", minLength: 1, description: "Id of the Drive file." },
          },
        },
        output: {
          type: "object",
          required: ["fileId", "fileName", "fileKind", "currentVersion", "lock", "versions", "approvals", "history"],
          properties: {
            fileId: { type: "string" },
            fileName: { type: "string" },
            fileKind: { type: "string" },
            currentVersion: { type: "integer" },
            lock: lockStateSchema,
            versions: {
              type: "array",
              items: {
                type: "object",
                required: ["id", "fileId", "versionNumber", "contentRevision", "createdBy", "createdAt", "approvals"],
                properties: {
                  id: { type: "string" },
                  fileId: { type: "string" },
                  versionNumber: { type: "integer" },
                  contentRevision: { type: "number" },
                  contentHash: { type: "string" },
                  size: { type: "number" },
                  createdBy: { type: "string" },
                  createdByName: { type: "string" },
                  createdAt: { type: "number" },
                  note: { type: "string" },
                  approvals: {
                    type: "array",
                    items: {
                      type: "object",
                      required: ["approvalId", "versionNumber", "status", "mode", "approverIds", "approverNames", "approvedAt", "requestedBy", "summary"],
                      properties: {
                        approvalId: { type: "string" },
                        versionNumber: { type: "integer" },
                        status: { enum: [...FILE_APPROVAL_STATUSES] },
                        mode: { enum: [...FILE_APPROVAL_MODES] },
                        approverIds: { type: "array", items: { type: "string" } },
                        approverNames: { type: "array", items: { type: "string" } },
                        approvedAt: { type: "number" },
                        requestedBy: { type: "string" },
                        requestedByName: { type: "string" },
                        message: { type: "string" },
                        summary: { type: "string" },
                      },
                    },
                  },
                },
              },
            },
            approvals: { type: "array", items: approvalSchema },
            history: { type: "array", items: historyEntrySchema },
          },
        },
      } satisfies CapabilityDefinition,
      run: ({ id }: { id: string }, context) => fileVersionsAndApprovals(context, id),
    },
    {
      definition: {
        ...query,
        id: "drive.policy.approvals.get",
        acts: [{ act: "reach", resource: "drive.file" }],
        description: "Reads the effective Drive file approval policy for the caller across organization, department and group configuration layers: whether requesting approvals is allowed and whether external approvers are permitted.",
        input: { type: "object", additionalProperties: false, properties: {} },
        output: {
          type: "object",
          required: ["requestAllowed", "allowExternalApprovers"],
          properties: {
            requestAllowed: { type: "boolean" },
            allowExternalApprovers: { type: "boolean" },
            requestReason: { type: "string" },
            externalReason: { type: "string" },
          },
        },
      } satisfies CapabilityDefinition,
      run: (_input, context) => readPolicy(callerOf(context)),
    },
  ];

  const port: DriveApprovalsPort = {
    list: (context, filter) => listApprovals(context, filter),
    get: (context, id) => getApproval(context, id),
    decide: (context, input) => decideApproval(context, input),
    cancel: (context, id, reason) => cancelApproval(context, id, reason),
    versions: (context, fileId) => fileVersionsAndApprovals(context, fileId),
    registerRoleResolver(resolver) { roleResolver = resolver; },
  };

  return {
    port,
    capabilities,
    assertUnlocked,
    lockSummary,
    enrichViews,
    forView: (context, view) => listApprovals(context, { fileId: view.id }, view),
    onFileEditedInTransaction,
    syncAfterEditReset,
    onExternalEdit,
  };
}
