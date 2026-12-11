import { randomUUID } from "node:crypto";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { driveLabelEvents } from "@open-workspace/core/document-management";
import { WorkspaceError } from "@open-workspace/core/errors";
import { contentRevision, FILE_RESOURCE_TYPE as FILE, isContainer, isTrashed, planCreate } from "@open-workspace/core/files";
import { administers } from "@open-workspace/core/organization";
import {
  drivePublishOperations, normalizeTeamDriveGovernance, teamDriveGovernanceEvents,
  type DrivePublishStatus, type DrivePublishSubmission,
} from "@open-workspace/core/team-drives";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf } from "@open-workspace/server-core/documents";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Requests } from "@open-workspace/server-core/requests";
import type { RequestRecord } from "@open-workspace/server-core/requests/repository";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import { driveIdOf, type FilesAccess } from "./access.ts";
import { blobOf, newBlobKey } from "./blobs.ts";
import { stageParts, type StagedParts } from "./parts.ts";
import type { Announce } from "./documents.ts";
import type { FilesRepository, StoredContent } from "./repository.ts";
import { DRIVE_GOVERNANCE, resolveDriveApproverPool } from "./requests.ts";

/*
 * Controlled publishing to governed organization Shared Drives (Wave 4B):
 *
 * A member with read access to a draft file submits it for controlled publishing into a governed Shared Drive
 * (`drive.publish.request`). The submission freezes the exact source file revision and creates a multi-approver
 * AP3 confirmation request routed to `managers:drive.governance:<targetDriveId>:publish`.
 *
 * When the required N distinct eligible approvers approve:
 * - A new file is created inside `targetFolderId ?? targetDriveId` owned by the Shared Drive (creator recorded
 *   as the approving decider, never the original drafter, so the drafter gains no edit rights).
 * - The exact source snapshot or blob bytes are copied into the published file.
 * - Any configured classification label (`submission.labelId` or `publishApproval.defaultLabelId`) is attached
 *   when that active label definition exists.
 * - When `publishApproval.lockOnPublish !== false`, the published file is automatically locked read-only
 *   (`lockReason: "approved"`, note: `"Published to organization shared drive"`), emitting `drive.file.locked`.
 */

export interface DrivePublishOptions {
  repository: FilesRepository;
  access: FilesAccess;
  requests: Requests;
  announce: Announce;
  blobs?: BlobStorage;
  release?: (keys: string[]) => Promise<void>;
  memberships?: Memberships;
  now?: () => number;
}

interface PublishRequestInput {
  sourceFileId: string;
  targetDriveId: string;
  targetFolderId?: string | null;
  labelId?: string | null;
  supersedesFileId?: string | null;
  note?: string;
}

interface PublishListInput {
  targetDriveId?: string;
  status?: DrivePublishStatus;
}

const PUBLISH_LOCK_NOTE = "Published to organization shared drive";

function formatSubmission(submission: DrivePublishSubmission, approvedCount = submission.approvedCount): DrivePublishSubmission {
  return {
    id: submission.id,
    workspace: submission.workspace,
    requestId: submission.requestId,
    sourceFileId: submission.sourceFileId,
    sourceFileName: submission.sourceFileName,
    sourceRevision: submission.sourceRevision,
    targetDriveId: submission.targetDriveId,
    targetDriveName: submission.targetDriveName,
    targetFolderId: submission.targetFolderId ?? null,
    labelId: submission.labelId ?? null,
    supersedesFileId: submission.supersedesFileId ?? null,
    publishedFileId: submission.publishedFileId ?? null,
    submitterId: submission.submitterId,
    submitterName: submission.submitterName,
    ...(submission.note !== undefined ? { note: submission.note } : {}),
    status: submission.status,
    requiredApprovals: submission.requiredApprovals,
    approvedCount,
    createdAt: submission.createdAt,
    updatedAt: submission.updatedAt,
    ...(submission.decidedAt !== undefined ? { decidedAt: submission.decidedAt } : {}),
  };
}

export function drivePublishCapabilities(options: DrivePublishOptions): Capability[] {
  const { repository, access, requests, announce, blobs, release, memberships } = options;
  const now = options.now ?? Date.now;

  async function liveApprovedCount(context: ExecutionContext, submission: DrivePublishSubmission): Promise<number> {
    if (submission.status !== "waiting") return submission.approvedCount;
    const direct = await requests.get(context, submission.requestId).catch(() => undefined);
    if (direct) return direct.approvals?.length ?? submission.approvedCount;
    // An org admin who is neither submitter nor in a multi-approver publish pool can still inspect live vote count.
    const asSubmitter: ExecutionContext = {
      workspace: submission.workspace,
      role: "member",
      actor: { id: submission.submitterId, name: submission.submitterName, kind: "person" },
      scopes: ["read"],
      channel: context.channel,
      requestId: context.requestId,
    };
    const fallback = await requests.get(asSubmitter, submission.requestId).catch(() => undefined);
    return fallback?.approvals?.length ?? submission.approvedCount;
  }

  async function canViewSubmission(
    context: ExecutionContext,
    submission: DrivePublishSubmission,
    driveAccessCache?: Map<string, boolean>,
  ): Promise<boolean> {
    if (administers(context.role)) return true;
    if (submission.submitterId === context.actor.id) return true;
    if (driveAccessCache?.has(submission.targetDriveId)) return driveAccessCache.get(submission.targetDriveId)!;

    const drive = (await repository.teamDrives(context.workspace, context.actor.id))
      .find((entry) => entry.id === submission.targetDriveId);
    let allowed = Boolean(drive && !drive.removed && drive.role === "manager");
    if (!allowed && drive) {
      const approvers = await resolveDriveApproverPool(
        repository,
        memberships,
        context.workspace,
        submission.targetDriveId,
        "publish",
        drive,
      );
      allowed = approvers.includes(context.actor.id);
    }
    driveAccessCache?.set(submission.targetDriveId, allowed);
    return allowed;
  }

  async function findSubmissionForRequest(request: RequestRecord): Promise<DrivePublishSubmission | undefined> {
    const payload = request.payload as { submissionId?: string } | undefined;
    if (payload?.submissionId) {
      const byId = await repository.publishSubmission(request.workspace, payload.submissionId);
      if (byId) return byId;
    }
    return repository.publishSubmissionByRequest(request.workspace, request.id);
  }

  requests.registerBeforeDecide?.(async (request, context, decision) => {
    if (request.capability !== drivePublishOperations.request.id) return;
    if (decision === "approve" && request.asker.id === context.actor.id) {
      throw new WorkspaceError("forbidden", "You cannot approve your own controlled publish submission.");
    }
  });

  requests.registerDecisionHandler?.({
    capability: drivePublishOperations.request.id,
    async decide(request, decider, decision) {
      const submission = await findSubmissionForRequest(request);
      if (!submission) throw new WorkspaceError("not_found", "The publish submission is no longer available.");
      if (submission.status !== "waiting") {
        if ((decision === "approve" && submission.status === "approved") || (decision === "decline" && submission.status === "declined")) {
          return;
        }
        throw new WorkspaceError("conflict", `This publish submission is already ${submission.status}.`, { retryable: false });
      }

      const workspace = request.workspace;
      const deciderCaller = callerOf(decider);
      const at = now();

      if (decision === "decline") {
        await repository.updatePublishSubmission(workspace, submission.id, {
          status: "declined",
          decidedAt: at,
          updatedAt: at,
        });
        await announce(deciderCaller, teamDriveGovernanceEvents.publishDeclined.type, {
          id: submission.id,
          requestId: request.id,
          sourceFileId: submission.sourceFileId,
          targetDriveId: submission.targetDriveId,
          status: "declined",
        }, submission.id);
        return;
      }

      // Final N-th approval: copy source content/blob into target Shared Drive, attach label, and lock read-only.
      const preCatalog = await repository.catalog(workspace);
      const preSource = preCatalog.find((entry) => entry.id === submission.sourceFileId);
      if (!preSource || isTrashed(preCatalog, preSource) || isContainer(preSource.kind) || preSource.source) {
        throw new WorkspaceError("precondition_failed", "The source file is no longer available for publishing.");
      }
      if (contentRevision(preSource) !== submission.sourceRevision) {
        throw new WorkspaceError("conflict", "The source file changed after this publish submission was created. Submit a new publish request for the updated revision.");
      }

      const targetDrive = (await repository.teamDrives(workspace, decider.actor.id))
        .find((entry) => entry.id === submission.targetDriveId);
      if (!targetDrive || targetDrive.trashedAt !== undefined) {
        throw new WorkspaceError("precondition_failed", "The target shared drive is no longer available.");
      }
      const governance = normalizeTeamDriveGovernance(targetDrive.governance);
      const publishPolicy = governance.publishApproval;

      const parentId = submission.targetFolderId ?? submission.targetDriveId;
      if (submission.targetFolderId) {
        const folder = preCatalog.find((entry) => entry.id === submission.targetFolderId);
        if (!folder || folder.kind !== "folder" || isTrashed(preCatalog, folder) || driveIdOf(preCatalog, folder.id) !== submission.targetDriveId) {
          throw new WorkspaceError("precondition_failed", "The target folder in the shared drive is no longer available.");
        }
      }

      const publishedFileId = randomUUID();
      const stored = await repository.content(workspace, submission.sourceFileId);
      let contentToWrite: StoredContent | undefined = stored;
      let copiedBlobKey: string | undefined;

      if (stored?.kind === "bytes") {
        if (!blobs) throw new WorkspaceError("not_configured", "Blob storage is not available to publish uploaded bytes.");
        const sourceBlob = blobOf(preSource.id, stored);
        if (!sourceBlob) throw new WorkspaceError("precondition_failed", "The uploaded source file's bytes are unavailable.");
        copiedBlobKey = newBlobKey(publishedFileId);
        const copied = await blobs.copy(sourceBlob, copiedBlobKey);
        if (!copied) throw new WorkspaceError("precondition_failed", "The uploaded source file's bytes are unavailable.");
        contentToWrite = { ...stored, blob: copiedBlobKey, size: copied.size };
      }
      // The published file owns copies of the source's parts, as any copy of a file does (OD1).
      const sourceParts = await repository.parts(workspace, submission.sourceFileId);
      if (sourceParts.length && !blobs) throw new WorkspaceError("not_configured", "Blob storage is not available to publish the file's parts.");
      // The approvers approved the file as it was submitted. Adding a part is not a save, so the revision the
      // submission is bound to does not tell of it: a part the file gained since was seen by none of them.
      if (sourceParts.some((part) => part.createdAt > submission.createdAt)) {
        throw new WorkspaceError("conflict", "The source file gained a part after this publish submission was created. Submit a new publish request for the file as it is now.");
      }
      let staged: StagedParts | undefined;

      try {
        if (blobs && sourceParts.length) {
          staged = await stageParts({ blobs, workspace, source: sourceParts, sourceId: submission.sourceFileId, target: publishedFileId, by: decider.actor.id });
        }
        await repository.atomically(async (store) => {
          const liveSubmission = await store.publishSubmission(workspace, submission.id);
          if (!liveSubmission || liveSubmission.status !== "waiting") return;
          const catalog = await store.catalog(workspace);
          const source = catalog.find((entry) => entry.id === submission.sourceFileId);
          if (!source || isTrashed(catalog, source) || isContainer(source.kind) || source.source) {
            throw new WorkspaceError("precondition_failed", "The source file is no longer available for publishing.");
          }
          if (contentRevision(source) !== submission.sourceRevision) {
            throw new WorkspaceError("conflict", "The source file changed after this publish submission was created. Submit a new publish request for the updated revision.");
          }

          const created = planCreate(catalog, {
            id: publishedFileId,
            kind: source.kind,
            name: source.name,
            parentId,
            ...(source.mediaType ? { mediaType: source.mediaType } : {}),
            ...(source.size !== undefined ? { size: source.size } : {}),
            ...(source.preview ? { preview: source.preview } : {}),
            ...(source.templateId ? { templateId: source.templateId } : {}),
            ...(source.watermark ? { watermark: source.watermark } : {}),
            ...(source.importName ? { importName: source.importName } : {}),
          }, at);
          const entry = contentToWrite ? { ...created, savedAt: at } : created;

          // Creator is recorded as the approving decider inside the Shared Drive so the submitter never receives edit rights.
          await store.put(workspace, decider.actor.id, entry);
          if (contentToWrite) {
            await store.putContent(workspace, publishedFileId, contentToWrite);
          }
          await staged?.commit(store);
          await announce(deciderCaller, "files.file.created", {
            id: entry.id,
            kind: entry.kind,
            name: entry.name,
            parentId: entry.parentId,
          }, entry.id);

          const effectiveLabelId = submission.labelId ?? publishPolicy.defaultLabelId ?? null;
          if (effectiveLabelId) {
            const labelDef = await store.labelDefinition(workspace, effectiveLabelId);
            if (labelDef && labelDef.state === "active") {
              await store.putFileLabel(workspace, {
                fileId: publishedFileId,
                labelId: labelDef.id,
                values: {},
                updatedAt: at,
                updatedBy: decider.actor.id,
              });
              await announce(deciderCaller, driveLabelEvents.fileLabelChanged.type, {
                fileId: publishedFileId,
                labelId: labelDef.id,
                action: "set",
              }, publishedFileId);
            }
          }

          if (publishPolicy.lockOnPublish !== false) {
            await store.putFileLock(workspace, {
              fileId: publishedFileId,
              locked: true,
              lockedBy: decider.actor.id,
              lockedAt: at,
              lockReason: "approved",
              note: PUBLISH_LOCK_NOTE,
            });
            await store.addFileApprovalHistory(workspace, {
              id: randomUUID(),
              fileId: publishedFileId,
              versionNumber: 1,
              eventKind: "locked",
              actorId: decider.actor.id,
              detail: {
                reason: "approved",
                note: PUBLISH_LOCK_NOTE,
                publishSubmissionId: submission.id,
              },
              createdAt: at,
            });
            await announce(deciderCaller, "drive.file.locked", {
              fileId: publishedFileId,
              lockedBy: decider.actor.id,
              reason: "approved",
              approvalId: null,
            }, publishedFileId);
          }

          await store.updatePublishSubmission(workspace, submission.id, {
            status: "approved",
            approvedCount: submission.requiredApprovals,
            publishedFileId,
            decidedAt: at,
            updatedAt: at,
          });
          await announce(deciderCaller, teamDriveGovernanceEvents.publishCompleted.type, {
            id: submission.id,
            requestId: request.id,
            sourceFileId: submission.sourceFileId,
            targetDriveId: submission.targetDriveId,
            publishedFileId,
          }, submission.id);
        });
      } catch (error) {
        await release?.([...(copiedBlobKey ? [copiedBlobKey] : []), ...(staged?.keys ?? [])]);
        throw error;
      }
    },
    async cancel(request, context) {
      const submission = await findSubmissionForRequest(request);
      if (!submission || submission.status !== "waiting") return;
      const at = now();
      await repository.updatePublishSubmission(request.workspace, submission.id, {
        status: "cancelled",
        decidedAt: at,
        updatedAt: at,
      });
      await announce(callerOf(context), teamDriveGovernanceEvents.publishDeclined.type, {
        id: submission.id,
        requestId: request.id,
        sourceFileId: submission.sourceFileId,
        targetDriveId: submission.targetDriveId,
        status: "cancelled",
      }, submission.id);
    },
  });

  const cap = <Input,>(definition: CapabilityDefinition, run: Capability<Input>["run"]): Capability => ({
    definition,
    run,
    availability: () => definition.kind === "command" && repository.readOnly
      ? { state: "unsupported", reason: "The store this workspace keeps its files in only reads." }
      : { state: "ready" },
  } as Capability);

  return [
    cap<PublishRequestInput>(drivePublishOperations.request, async (input, context) => {
      if (!context.role || (context.role === "guest" && context.actor.kind !== "service") || context.actor.kind === "system") {
        throw new WorkspaceError("forbidden", "Only active organization members can submit files for controlled publishing.");
      }
      const caller = callerOf(context);
      await access.check(caller, input.sourceFileId, "read");
      // What is published is a copy of its own, with nobody's protections kept: it is asked for by who passes them (PP1).
      await access.partsPassed(caller, input.sourceFileId);

      const catalog = await repository.catalog(context.workspace);
      const sourceFile = catalog.find((entry) => entry.id === input.sourceFileId);
      if (!sourceFile || isTrashed(catalog, sourceFile)) {
        throw new WorkspaceError("not_found", "There is no such file to publish.");
      }
      if (isContainer(sourceFile.kind)) {
        throw new WorkspaceError("invalid_input", "Folders and shared drives cannot be submitted for controlled publishing.");
      }
      if (sourceFile.source) {
        throw new WorkspaceError("invalid_input", "Mounted external files cannot be submitted for controlled publishing.");
      }

      const targetDrive = (await repository.teamDrives(context.workspace, context.actor.id))
        .find((entry) => entry.id === input.targetDriveId);
      if (!targetDrive || targetDrive.trashedAt !== undefined) {
        throw new WorkspaceError("not_found", "There is no such active shared drive.");
      }
      const governance = normalizeTeamDriveGovernance(targetDrive.governance);
      const publishPolicy = governance.publishApproval;
      if (!publishPolicy.enabled) {
        throw new WorkspaceError("forbidden", "Controlled publishing is not enabled for this shared drive.");
      }

      const targetFolderId = input.targetFolderId?.trim() || null;
      if (targetFolderId) {
        const folder = catalog.find((entry) => entry.id === targetFolderId);
        if (!folder || folder.kind !== "folder" || isTrashed(catalog, folder) || driveIdOf(catalog, folder.id) !== targetDrive.id) {
          throw new WorkspaceError("invalid_input", "targetFolderId must be an active folder inside the target shared drive.");
        }
      }

      const supersedesFileId = input.supersedesFileId?.trim() || null;
      if (supersedesFileId) {
        const superseded = catalog.find((entry) => entry.id === supersedesFileId);
        if (!superseded || isContainer(superseded.kind) || isTrashed(catalog, superseded) || driveIdOf(catalog, superseded.id) !== targetDrive.id) {
          throw new WorkspaceError("invalid_input", "supersedesFileId must be an active file inside the target shared drive.");
        }
      }

      const requiredApprovals = Math.min(20, Math.max(1, Math.trunc(publishPolicy.requiredApprovals)));
      if (requiredApprovals > 1) {
        const approvers = await resolveDriveApproverPool(repository, memberships, context.workspace, targetDrive.id, "publish", targetDrive);
        if (!approvers.length) {
          throw new WorkspaceError("precondition_failed", "No eligible publish approvers are configured for this shared drive.");
        }
      }

      const submissionId = randomUUID();
      const sourceRevision = contentRevision(sourceFile);
      const labelId = input.labelId?.trim() || publishPolicy.defaultLabelId || null;
      const note = input.note?.trim() ? input.note.trim().slice(0, 1000) : undefined;
      const at = now();

      const request = await requests.ask(context, {
        kind: "confirmation",
        key: `drive.publish:${submissionId}`,
        capability: drivePublishOperations.request.id,
        route: [[{ kind: "managers", type: DRIVE_GOVERNANCE, id: `${targetDrive.id}:publish` }]],
        requiredApprovals,
        escalateToAdministrators: requiredApprovals === 1,
        resource: { type: FILE, id: sourceFile.id, name: sourceFile.name },
        description: `Publish "${sourceFile.name}" into shared drive "${targetDrive.name}"`,
        shown: {
          targetVersion: String(sourceRevision),
          audience: targetDrive.name,
        },
        ...(note ? { message: note } : {}),
        payload: { submissionId },
      });

      const submission: DrivePublishSubmission = {
        id: submissionId,
        workspace: context.workspace,
        requestId: request.id,
        sourceFileId: sourceFile.id,
        sourceFileName: sourceFile.name,
        sourceRevision,
        targetDriveId: targetDrive.id,
        targetDriveName: targetDrive.name,
        targetFolderId,
        labelId,
        supersedesFileId,
        publishedFileId: null,
        submitterId: context.actor.id,
        submitterName: context.actor.name || context.actor.id,
        ...(note ? { note } : {}),
        status: "waiting",
        requiredApprovals,
        approvedCount: 0,
        createdAt: at,
        updatedAt: at,
      };

      try {
        await repository.putPublishSubmission(submission);
      } catch (error) {
        await requests.withdraw(context.workspace, request.id, "Publish submission could not be stored.").catch(() => undefined);
        throw error;
      }

      await announce(caller, teamDriveGovernanceEvents.publishRequested.type, {
        id: submission.id,
        requestId: request.id,
        sourceFileId: sourceFile.id,
        targetDriveId: targetDrive.id,
        submitterId: context.actor.id,
      }, submission.id);

      return formatSubmission(submission, 0);
    }),

    cap<PublishListInput>(drivePublishOperations.list, async (input, context) => {
      const rows = await repository.publishSubmissions(context.workspace, {
        ...(input?.targetDriveId ? { targetDriveId: input.targetDriveId } : {}),
        ...(input?.status ? { status: input.status } : {}),
      });
      const cache = new Map<string, boolean>();
      const visible: DrivePublishSubmission[] = [];
      for (const row of rows) {
        if (!await canViewSubmission(context, row, cache)) continue;
        const approvedCount = await liveApprovedCount(context, row);
        visible.push(formatSubmission(row, approvedCount));
      }
      return { submissions: visible };
    }),

    cap<{ id: string }>(drivePublishOperations.get, async ({ id }, context) => {
      const submission = await repository.publishSubmission(context.workspace, id);
      if (!submission || !await canViewSubmission(context, submission)) {
        throw new WorkspaceError("not_found", "There is no such publish submission.");
      }
      const approvedCount = await liveApprovedCount(context, submission);
      return formatSubmission(submission, approvedCount);
    }),
  ];
}
