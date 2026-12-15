import { filePartSchema as copiedPartSchema } from "@open-workspace/core/file-parts";
import { publicLinks } from "./public-links.ts";
import { minutesDocuments } from "./minutes-documents.ts";
import { AUDIENCES } from "@open-workspace/server-core/audiences";
import { PASSAGE_SOURCES, PDF_PASSAGES, UPLOAD_PASSAGES } from "@open-workspace/server-core/knowledge";
import { fileReader } from "./audience.ts";
import { drivePassages } from "./knowledge.ts";
import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { buffer as streamToBuffer } from "node:stream/consumers";
import { isDeepStrictEqual } from "node:util";
import { API, CONTENT_KIND, CONTENT_REVISION, routes, type ModuleStatus } from "@open-workspace/core/api";
import type { Action } from "@open-workspace/core/access";
import {
  CatalogError, contentRevision, fileEntrySchema, fileSavedEvent, folderItemAdded, folderItemEdited, isTrashed, planConversion, planCopy, planCreate, planRemoval, planSave, trashedIds,
  type FilePatch, type FileView, type NewFile, type WorkspaceFile,
} from "@open-workspace/core/files";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ConfirmedAct } from "@open-workspace/core/request";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { teamDriveEvents, teamDriveGovernanceEvents } from "@open-workspace/core/team-drives";
import {
  CREATION_KIND_LABELS, CREATION_KINDS, driveLabelEvents, isCreationKind, normalizeCreationKinds,
  type CreationKind, type CreationPolicy,
} from "@open-workspace/core/document-management";
import {
  MAX_BATCH_MOVE_ITEMS, SHARED_DRIVE_DEFAULT_MAX_DEPTH, SHARED_DRIVE_DEFAULT_MAX_ITEMS, SHARED_DRIVE_DEFAULT_MAX_MEMBERS,
  driveAiEvents, type DriveBatchMoveInput, type DriveBatchMoveResult,
} from "@open-workspace/core/drive-ai";
import { driveApprovalEvents } from "@open-workspace/core/drive-approvals";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { filePartAddedEvent, fileSpaceFreedEvent } from "@open-workspace/core/file-parts";
import { fileSentEvent } from "@open-workspace/core/file-sending";
import { agentCall } from "@open-workspace/server-core/agents";
import { AUTHORIZATION, type AudienceGain } from "@open-workspace/server-core/authorization";
import { REGION_POLICY } from "@open-workspace/server-core/region";
import { CAPABILITIES, callOf, ConfirmedActChanged, confirmedActOf, contextFor, holdToConfirmed, type Capability } from "@open-workspace/server-core/capabilities";
import { EVENTS } from "@open-workspace/server-core/events";
import { ADDRESS_BOOK, ADDRESS_BOOK_DIRECTORY } from "@open-workspace/server-core/address-book";
import { AUDIT_LOG, recordedFirst, Unrecorded } from "@open-workspace/server-core/audit";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { MODELS, translateFeatures } from "@open-workspace/server-core/models";
import { AI_DISCLOSURE_PORT } from "@open-workspace/server-core/ai-disclosure";
import { RETENTION_PORT } from "@open-workspace/server-core/retention";
import { TRUSTED_DOMAINS } from "@open-workspace/server-core/trusted-domains";
import { SERVICE_ACCOUNTS } from "@open-workspace/server-core/service-accounts";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { translateSettings } from "@open-workspace/core/configuration";
import { WHOLE_FILE, type ProgramRoute, type ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { DOCUMENT_REVIEW, reviewHeld } from "@open-workspace/server-core/document-review";
import { callerOf, DOCUMENTS, IMAGE_RESULT, FIRST_DAY_FILES, MINUTES_DOCUMENTS, PARTS_IN_USE, type Caller } from "@open-workspace/server-core/documents";
import { DRIVE_APPROVALS_PORT } from "@open-workspace/server-core/drive-approvals";
import { DECISION_IDENTITY_PORT, DECISION_SOURCE_PORT } from "@open-workspace/server-core/decisions";
import { ORGANIZATION_ROLES } from "@open-workspace/server-core/org-roles";
import { FILE_LABELS } from "@open-workspace/server-core/data-sync";
import { HANDOVERS, handovers } from "@open-workspace/server-core/handovers";
import { BLOB_STORAGE } from "@open-workspace/server-core/storage";
import { DATA_EXPORTERS } from "@open-workspace/server-core/data-export";
import { DRIVE_IMPORT_PORT } from "@open-workspace/server-core/export-import/ports";
import { createDriveImportPort } from "./import-port.ts";
import { STORAGE_QUOTA_PORT } from "@open-workspace/server-core/storage-quota";
import { sanitizeExportPathSegment } from "@open-workspace/core/data-export";
import { DRIVE_SOURCES } from "@open-workspace/drive-contracts";
import type { FastifyRequest } from "fastify";
import { accessCapabilities, driveIdOf, fileRef, filesAccess, FILE } from "./access.ts";
import { driveAiCapabilities, driveModelFeatures, driveModelUses } from "./ai.ts";
import { createDriveApprovals, driveApprovalSettings } from "./approvals.ts";
import { driveAccessRequests } from "./requests.ts";
import { drivePublishCapabilities } from "./publish.ts";
import { REQUESTS } from "@open-workspace/server-core/requests";
import { RESOURCE_LINKS } from "@open-workspace/server-core/resource-links";
import { driveResourceLinkResolver, driveResourceLinks } from "./resource-links.ts";
import { adminFileCapabilities } from "./admin.ts";
import { blobOf, byteRange, capped, newBlobKey, releasing, sweepBlobs, textOf, UPLOAD_LIFETIME } from "./blobs.ts";
import { firstDayFiles, withdrawSamples } from "./first-day.ts";
import { documentsOf, type Announce } from "./documents.ts";
import featuresZhCN from "./features.zh-CN.ts";
import { assertNoDriveLegalHold, assertSharedDrivePlacementLimits, readSharedDriveLimits, sharedDriveGovernanceCapabilities } from "./limits.ts";
import { planChange, prepareMove } from "./moves.ts";
import { CREATE_TEAM_DRIVE, fileWriter } from "./projects.ts";
import { driveSources, isMounted, mountRefusal } from "./sources.ts";
import { teamDriveCapabilities } from "./team-drives.ts";
import { fileSearchDefinition, filtersOf, searchFiles, type FileSearchInput } from "./search.ts";
import { enrichViewsWithLabels, fileLabelSummarySchema, fileLabelsPort, labelCapabilities, labelFieldFilterSchema, matchesLabelFilter, type LabelFieldFilter } from "./labels.ts";
import { FILES_REPOSITORY, type FilesRepository, type OwnedFile, type StoredContent } from "./repository.ts";
import { directUpload, sweepUploads, uploadCapabilities, uploadRoutesOf, uploadsOf } from "./uploads.ts";
import { moveVerification } from "./verify.ts";
import { partCapabilities, partOf, partRoutesOf, partsOf, stageParts, type StagedParts } from "./parts.ts";
import { readableSentPlaces, sendingCapabilities } from "./sending.ts";
import { partsInUseReaders, spaceCapabilities, spaceOf } from "./space.ts";
import { createDriveQuotaCheck, driveStorageContributor, driveStorageSummaryCap } from "./storage-quota.ts";
import { draftEvents, draftsOf } from "./drafts.ts";
import driveSettingsZhCN from "./drive-settings.zh-CN.ts";
import settingsZhCN from "./settings.zh-CN.ts";

/*
 * The file catalog and the content of the files, kept on the server so that every browser, and every program
 * with permission, sees the same workspace. The rules for changing the catalog are the shared ones
 * (platform/core/src/files.ts), which the page also follows when it keeps a catalog of its own without a server.
 *
 * An entry and an editor's snapshot are rows in the database, reached only through the repository. The bytes
 * of an uploaded file are in the deployment's store of bytes, the data directory or an object store, under a key
 * a row names (blobs.ts). The catalog is the organization's; what each person
 * sees of it and may do there, every route and every capability asks the authorization service (access.ts).
 */

// Ids are made here or come from a browser's catalog on import. Either way they also make the keys of their bytes.
const ID = "^[A-Za-z0-9_-]{1,80}$";
const idParams = { type: "object", properties: { id: { type: "string", pattern: ID } }, required: ["id"] } as const;
type WithId = { Params: { id: string } };
const tags = ["files"];
const statusOf: Record<ErrorCode, number> = {
  invalid_input: 400, unauthenticated: 401, forbidden: 403, not_found: 404, conflict: 409, precondition_failed: 412, unsupported: 501,
  not_enabled: 503, not_configured: 503, unavailable: 503, rate_limited: 429, internal: 500,
};
/** Text an uploaded file may be read as by a tool, and up to what size. */
const READABLE = /^text\/|^application\/(json|xml|yaml|x-yaml|javascript)/;
const READABLE_SIZE = 1024 * 1024;

/** The largest part of a file, in megabytes, and the most parts of one file, unless a setting says otherwise (see `settings`). */
const DEFAULT_MAX_PART_MEGABYTES = 50;
const DEFAULT_MAX_PARTS_PER_FILE = 15_000;
/**
 * How long a part no content has named yet is left alone when someone frees the file's space (OD2), in hours. 24, as
 * GitLab's container registry leaves layers nothing refers to, for the same reason: they may belong to something on its
 * way in. Its "online garbage collection deletes untagged and unreferenced manifests and layers that remain for longer
 * than 24 hours" (https://docs.gitlab.com/administration/packages/container_registry_metadata_database/, read 2026-12-11).
 * Google and Microsoft publish no such number.
 */
const DEFAULT_NEW_PART_HOURS = 24;
const HOUR = 60 * 60 * 1000;

/** The settings of the files (architecture, section 12): the deployment sets the largest upload, an organization may lower it. */
const fileEvent = (type: string, description: string, properties: Record<string, unknown>) =>
  ({ type, version: 1, description, resource: "drive.file", data: { type: "object" as const, required: Object.keys(properties), properties } });
/**
 * What the files tell the rest of the workspace (W7). An event names the file and what changed, not what is in it:
 * whoever needs the content reads it with their own permission.
 */
const fileEvents = [
  fileEvent("files.publiclink.changed", "A public file link was created, replaced or revoked.", { id: { type: "string" }, enabled: { type: "boolean" } }),
  fileEvent("files.file.created", "A file, folder or shared drive was made: new, copied, uploaded or opened with an editor.",
    { id: { type: "string" }, kind: { type: "string" }, name: { type: "string" }, parentId: { type: ["string", "null"] } }),
  fileEvent("files.file.changed", "A file was renamed, moved, starred, put in Trash or brought back, or the small picture lists show of it was drawn again (`preview`). `fields` names what changed.",
    { id: { type: "string" }, kind: { type: "string" }, fields: { type: "array", items: { type: "string" } } }),
  fileSavedEvent,
  filePartAddedEvent,
  fileSpaceFreedEvent,
  fileSentEvent,
  fileEvent(folderItemAdded, "A file or subfolder was created in or moved directly into this folder.",
    { folder: { type: "string" }, item: { type: "string" }, kind: { type: "string" } }),
  fileEvent(folderItemEdited, "The content of a direct child of this folder was saved.",
    { folder: { type: "string" }, item: { type: "string" }, kind: { type: "string" }, revision: { type: "number" } }),
  fileEvent("files.file.deleted", "Files in Trash were deleted for good.", { ids: { type: "array", items: { type: "string" } } }),
  fileEvent("files.file.transferred", "An administrator handed a file to another owner from Admin. `from` and `to` are the previous and the new owner.",
    { id: { type: "string" }, kind: { type: "string" }, from: { type: "string" }, to: { type: "string" } }),
];

/**
 * How content, entries and lists are cached (ENT-012): by nobody but the browser that asked, and not even there, so that
 * after access is taken away no copy is served again from a cache without the server asking who is calling.
 */
const PRIVATE = "private, no-store";
/** What a copy of a file's content leaving the workspace is recorded as in the audit log (ENT-013). */
export const DOWNLOAD = "drive.file.download";

const settings: ServerConfigDefinition[] = [{
  key: "files.publicLinks", version: 1, type: "boolean", label: "Allow public file links",
  description: "Allow file managers to publish read-only text without sign-in. Turning this off also blocks existing links.",
  default: false, scopes: ["organization"], effect: "live",
}, {
  key: "files.publicLinkPassword", version: 1, type: "boolean", label: "Require a public link password",
  description: "Block passwordless public links, including links already issued.",
  default: true, scopes: ["organization"], effect: "live",
}, {
  key: "files.publicLinkDays", version: 1, type: "integer", label: "Maximum public link lifetime in days",
  description: "Links issued for longer than this limit stop working immediately.",
  default: 7, minimum: 1, maximum: 365, scopes: ["organization"], effect: "live",
}, {
  key: "files.allowSharedDriveCreation", version: 1, type: "boolean", label: "Allow shared drive creation",
  description: "Allow people in this organization, department or group to create shared drives. Existing drives keep their members and settings.",
  default: true, scopes: ["organization", "department", "group"], effect: "live",
}, {
  key: "files.allowPersonalMoveToSharedDrive", version: 1, type: "boolean", label: "Allow moving personal files into shared drives",
  description: "Allow people to move files and folders from My Drive into a shared drive (transferring ownership to the shared drive). When off, only copying is allowed unless a department or group exception applies.",
  default: true, scopes: ["organization", "department", "group"], effect: "live",
}, {
  key: "files.sharedDriveMaxItems", version: 1, type: "integer", label: "Maximum items per shared drive",
  description: "Hard ceiling on the number of files and folders inside a single shared drive (default 400,000, matching Google Workspace Business Plus).",
  default: SHARED_DRIVE_DEFAULT_MAX_ITEMS, minimum: 1, maximum: SHARED_DRIVE_DEFAULT_MAX_ITEMS, scopes: ["organization"], effect: "live",
}, {
  key: "files.sharedDriveMaxDepth", version: 1, type: "integer", label: "Maximum folder depth in a shared drive",
  description: "Hard ceiling on nested folder levels inside a shared drive (default 20, matching Google Workspace Business Plus).",
  default: SHARED_DRIVE_DEFAULT_MAX_DEPTH, minimum: 1, maximum: SHARED_DRIVE_DEFAULT_MAX_DEPTH, scopes: ["organization"], effect: "live",
}, {
  key: "files.sharedDriveMaxMembers", version: 1, type: "integer", label: "Maximum members per shared drive",
  description: "Hard ceiling on active members in a single shared drive (default 600, matching Google Workspace Business Plus).",
  default: SHARED_DRIVE_DEFAULT_MAX_MEMBERS, minimum: 1, maximum: SHARED_DRIVE_DEFAULT_MAX_MEMBERS, scopes: ["organization"], effect: "live",
}, {
  key: "files.maxUploadMegabytes", version: 1, type: "integer", label: "Largest upload",
  description: "The largest file a person can upload, in megabytes. An organization may set it lower than the deployment, never higher.",
  default: 1024, minimum: 1, scopes: ["organization"], narrows: true, effect: "live",
}, {
  // The default is the largest image Google Sheets takes: "You can add images under 50 MB"
  // (https://support.google.com/docs/answer/9224754, read 2026-12-10).
  key: "files.maxPartMegabytes", version: 1, type: "integer", label: "Largest part of a file",
  description: "The largest picture or other part a file can own beside its content, in megabytes. 50 by default, the largest image Google Sheets takes. An organization may set it lower than the deployment, never higher.",
  default: DEFAULT_MAX_PART_MEGABYTES, minimum: 1, scopes: ["organization"], narrows: true, effect: "live",
}, {
  // The default is the most images one Google Site holds: "Up to 15,000 images per site"
  // (https://support.google.com/drive/answer/37603, read 2026-12-10).
  key: "files.maxPartsPerFile", version: 1, type: "integer", label: "Most parts of one file",
  description: "How many pictures or other parts one file can own beside its content. 15,000 by default, the most images one Google Site holds. An organization may set it lower than the deployment, never higher.",
  default: DEFAULT_MAX_PARTS_PER_FILE, minimum: 1, scopes: ["organization"], narrows: true, effect: "live",
}, {
  // The default is how long GitLab's container registry leaves layers nothing refers to (DEFAULT_NEW_PART_HOURS).
  key: "files.newPartHours", version: 1, type: "integer", label: "Hours a new picture is safe from freeing space",
  description: "When someone frees a file's space, a picture or other part that came into the file within this many hours and that its content never showed stays: it may still be on its way into the document, from a browser that lost its connection for example. A picture the content showed and no longer does can be freed at once. 24 by default.",
  default: DEFAULT_NEW_PART_HOURS, minimum: 1, maximum: 720, scopes: ["organization"], effect: "live",
}, {
  key: "files.allowFileCreation", version: 1, type: "boolean", label: "Allow creating and uploading files",
  description: "Allow people in this organization or group to create new documents, spreadsheets, presentations, folders and uploads. Existing files stay accessible.",
  default: true, scopes: ["organization", "group"], narrows: true, effect: "live",
}, {
  key: "files.allowedCreationKinds", version: 1, type: "list", label: "Allowed file kinds for creation",
  description: "File kinds members may create or upload when file creation is on: doc, smartdoc, sheet, slide, base, board, pdf, folder, upload. A group can only narrow the organization's list.",
  default: [...CREATION_KINDS], scopes: ["organization", "group"], narrows: true, effect: "live",
  normalize: (value) => normalizeCreationKinds(value as string[]),
}];

export const files: ServerModule = {
  manifest: {
    id: "files", version: "0.1.0", platform: 1, essential: true, requires: [FILES_REPOSITORY, CONFIGURATION, BLOB_STORAGE], optional: [{ ...IMAGE_RESULT, lookup: "on-use" }, ADDRESS_BOOK, ADDRESS_BOOK_DIRECTORY, EVENTS, AUTHORIZATION, AUDIENCES, MEMBERSHIPS, TRUSTED_DOMAINS, { ...ORGANIZATION_ROLES, lookup: "on-use" }, SERVICE_ACCOUNTS, PASSAGE_SOURCES, UPLOAD_PASSAGES, PDF_PASSAGES, AUDIT_LOG, REQUESTS, RESOURCE_LINKS, DOCUMENT_REVIEW, CAPABILITIES, DATA_EXPORTERS, STORAGE_QUOTA_PORT, RETENTION_PORT, MODELS, REGION_POLICY, { ...AI_DISCLOSURE_PORT, lookup: "on-use" }, { ...DECISION_SOURCE_PORT, lookup: "on-use" }, { ...DECISION_IDENTITY_PORT, lookup: "on-use" }], provides: [DOCUMENTS, DRIVE_APPROVALS_PORT, FILE_LABELS, FIRST_DAY_FILES, MINUTES_DOCUMENTS, CREATE_TEAM_DRIVE, DRIVE_SOURCES, HANDOVERS, DRIVE_IMPORT_PORT, PARTS_IN_USE],
    resourceLinks: [driveResourceLinks],
    configuration: translateSettings(settings, { "zh-CN": settingsZhCN }), events: [...fileEvents, ...draftEvents],
    // Who made a file, for the knowledge graph (KNO-020). Taken from the file, so only those who may read it are shown
    // it, and it leaves the graph with the file. Folders and shared drives are places, not documents.
    knowledge: { facts: [{ event: "files.file.created", source: { resource: "drive.file", id: "id" }, when: { field: "kind", notIn: ["folder", "project"] },
      relations: [{ type: "authorOf", from: { actor: true }, to: { type: "Document", resource: "drive.file", id: "id" } }] }] },
  },
  async start({ app, config, allow }, services) {
    const blobs = services.get(BLOB_STORAGE).area("blobs");
    const region = services.find(REGION_POLICY);
    region?.declareProviders("files", async () => [{
      id: "files.storage",
      name: "Drive catalog and object storage",
      kind: "storage",
      region: region.homeRegion?.() ?? "local-primary",
      stores: true,
      processes: false,
      private: true,
    }]);
    // Bytes a change stops naming go once it has committed. One that cannot be removed now is left to the sweep.
    const filesRepository = services.get(FILES_REPOSITORY);
    const release = async (keys: string[]) => {
      try {
        const named = new Set(await filesRepository.referencedBlobs(keys));
        for (const key of new Set(keys)) if (!named.has(key)) await blobs.remove(key);
      } catch (error) {
        app.log.warn({ err: error }, "The unreferenced bytes will be checked again by the sweep.");
      }
    };
    const repository = releasing(filesRepository, release);
    const storageQuota = services.find(STORAGE_QUOTA_PORT);
    const retention = services.find(RETENTION_PORT);
    const models = services.find(MODELS);
    storageQuota?.registerContributor(driveStorageContributor(repository));
    const checkQuota = createDriveQuotaCheck(storageQuota, repository);
    const configuration = services.get(CONFIGURATION);
    const readLimits = (workspace: string) => readSharedDriveLimits(configuration, workspace);
    const allowPersonalToSharedDrive = async (caller: Caller) =>
      await configuration.value<boolean>("files.allowPersonalMoveToSharedDrive", placesOf(caller.workspace, caller.user)) !== false;
    const checkRetention = async (caller: Caller, file: OwnedFile, sourceDriveId: string | undefined) =>
      assertNoDriveLegalHold(retention, caller, file, sourceDriveId, "move_out");
    const creationPolicyOf = async (caller: Caller): Promise<CreationPolicy> => {
      const places = placesOf(caller.workspace, caller.user);
      const [allowSharedDriveCreation, allowFileCreation, rawAllowed] = await Promise.all([
        configuration.value<boolean>("files.allowSharedDriveCreation", places),
        configuration.value<boolean>("files.allowFileCreation", places),
        configuration.value<string[]>("files.allowedCreationKinds", places),
      ]);
      const allowAll = allowFileCreation !== false;
      const allowedKinds: CreationKind[] = allowAll
        ? (Array.isArray(rawAllowed) ? rawAllowed.filter(isCreationKind) : [...CREATION_KINDS])
        : [];
      const disabledKinds: Record<string, string> = {};
      const globalReason = "Your organization has turned off creating and uploading new files.";
      for (const kind of CREATION_KINDS) {
        if (!allowAll) disabledKinds[kind] = globalReason;
        else if (!allowedKinds.includes(kind)) {
          disabledKinds[kind] = `Your organization has turned off creating new ${CREATION_KIND_LABELS[kind]} files.`;
        }
      }
      if (allowSharedDriveCreation === false) {
        disabledKinds.project = "Your organization has turned off shared drive creation.";
      }
      return {
        allowFileCreation: allowAll,
        allowedKinds,
        allowSharedDriveCreation: allowSharedDriveCreation !== false,
        ...(!allowAll ? { reason: globalReason } : {}),
        disabledKinds,
      };
    };
    const checkCreation = async (caller: Caller, kind: string) => {
      const policy = await creationPolicyOf(caller);
      if (kind === "project") {
        if (!policy.allowSharedDriveCreation) {
          throw new WorkspaceError("forbidden", "Your organization has turned off shared drive creation.");
        }
        return;
      }
      if (!policy.allowFileCreation) {
        throw new WorkspaceError("forbidden", policy.reason ?? "Your organization has turned off creating and uploading new files.", {
          detail: { reason: "file_creation_disabled", kind },
        });
      }
      if (isCreationKind(kind) && !policy.allowedKinds.includes(kind)) {
        throw new WorkspaceError("forbidden", policy.disabledKinds[kind] ?? `Your organization has turned off creating new ${kind} files.`, {
          detail: { reason: "kind_creation_disabled", kind, allowedKinds: policy.allowedKinds },
        });
      }
    };
    // Shared-drive creation policy (including department & group exceptions) is checked outside `atomically` via `checkCreation`.
    const putNewFile = fileWriter(async () => true);
    const events = services.find(EVENTS);
    // Called inside the change's transaction, so the event is kept exactly when the change is.
    const announce: Announce = async (caller, type, data, subject, parent) => {
      if (events && caller.context && (!type.startsWith("drive.") || events.definitions().some((entry) => entry.type === type))) {
        await events.publish(caller.context, type, data, { subject });
        const folder = type === "files.file.created" ? data.parentId : parent;
        if (typeof folder === "string") {
          const saved = type === "files.file.saved";
          await events.publish(caller.context, saved ? folderItemEdited : folderItemAdded,
            { folder, item: subject, kind: data.kind, ...(saved && { revision: data.revision }) }, { subject: folder });
        }
      }
    };
    const authorization = services.find(AUTHORIZATION);
    const memberships = services.find(MEMBERSHIPS);
    const grantAllows = async (context: ExecutionContext, resource: ResourceRef, act: string) => await services.find(CAPABILITIES)?.grantAllows(context, resource, act) ?? false;
    const audit = services.find(AUDIT_LOG);
    /**
     * Records that a copy of a file's content left the workspace (ENT-013): a download of its bytes on the page, or its
     * content read by a program. A copy taken cannot be taken back, so an administrator must at least know which left.
     * For a person's own download, a record that cannot be written does not stop it, as the pipeline's own records do
     * not. An app acting for a person, a task's credential and a service account are given the content only after
     * the record is written, and nothing where it cannot be (AGP-043, AGP-070, `recordedFirst`).
     */
    const taken = async (caller: Caller, file: string) => {
      const context = caller.context;
      if (!audit || !context) return;
      // A task's credential names its task on the delegation; the record names it as the pipeline's own records do.
      const taskId = context.delegation?.task ?? context.taskId;
      const written = audit.add({
        id: randomUUID(), workspace: caller.workspace, at: Date.now(), actor: context.actor, channel: context.channel, capability: DOWNLOAD, outcome: "done",
        requestId: context.requestId, ...(context.correlationId ? { correlationId: context.correlationId } : {}), ...(taskId ? { taskId } : {}),
        ...(context.delegation ? { delegation: context.delegation } : {}), operation: { resource: fileRef(caller.workspace, file) },
      });
      if (recordedFirst(context)) return written.catch(() => { throw new Unrecorded(); });
      await written.catch((error: unknown) => app.log.warn({ err: error }, "A download could not be recorded in the audit log."));
    };
    // The outside sources connectors register while they start, after this module (sources.ts).
    const sources = driveSources();
    services.provide(DRIVE_SOURCES, sources);
    // What other modules keep in a leaver's name goes to the successor in Drive's one step (ENT-014, handovers.ts).
    const handing = handovers();
    services.provide(HANDOVERS, handing);
    const access = filesAccess(repository, authorization, memberships, (file) => mountRefusal(file, sources.nameOf(file.source!.provider)), services.find(SERVICE_ACCOUNTS));
    const approvals = createDriveApprovals({
      repository,
      access,
      announce,
      configuration,
      memberships,
      requests: services.find(REQUESTS),
      decisionSource: () => services.find(DECISION_SOURCE_PORT),
      decisionIdentity: () => services.find(DECISION_IDENTITY_PORT),
    });
    // BP57B -> BP55a integration: resolve `{ kind: "role", roleId }` approver targets through `ORGANIZATION_ROLES`
    // with Workday-style department inheritance (`direct` -> nearest ancestor `department_and_below` -> root default).
    approvals.port.registerRoleResolver({
      async resolveRoleHolders(workspace, roleId, departmentId) {
        const orgRoles = services.find(ORGANIZATION_ROLES);
        if (!orgRoles) {
          throw new WorkspaceError("not_configured", "Organization roles are not configured yet; assign people, groups, a manager, or a department head.");
        }
        const resolved = await orgRoles.resolveHolders(workspace, roleId, departmentId ?? null);
        if (!resolved) {
          throw new WorkspaceError("not_found", "There is no such organization role in this organization.");
        }
        return {
          label: resolved.role.name,
          userIds: resolved.holders.map((holder) => holder.userId),
        };
      },
    });
    services.provide(DRIVE_APPROVALS_PORT, approvals.port);
    /** The most bytes of a mounted file that are read from its source: the largest file the organization takes. */
    const largest = async ({ workspace, user }: Caller) => (await configuration.value<number>("files.maxUploadMegabytes", placesOf(workspace, user)) ?? 1024) * 1024 * 1024;
    services.provide(DRIVE_IMPORT_PORT, createDriveImportPort({
      repository,
      putNewFile,
      access,
      blobs,
      announce,
      largest,
      release,
      checkCreation,
      checkQuota,
      readSharedDriveLimits: readLimits,
    }));
    // Audience safety (AX2): whether one person present in a shared place may read a file, by the rule search uses.
    services.find(AUDIENCES)?.registerReader(fileReader(repository, access));
    // Workspace resource links and per-reader cards (LK1; CHAT-129, CHAT-135).
    services.find(RESOURCE_LINKS)?.register(driveResourceLinkResolver({
      repository,
      access,
      memberships,
      models,
      allowAccessRequests: Boolean(authorization && services.find(REQUESTS)),
    }));
    const passages = services.find(PASSAGE_SOURCES);
    const uploadReader = passages && services.find(UPLOAD_PASSAGES);
    if (passages) passages.register("drive.file", drivePassages(repository, access, passages, uploadReader ? { port: uploadReader, blobs } : undefined, services.find(CAPABILITIES)));
    // Other modules work on the files through this port, not through the database or this module, and by the same rules.
    /**
     * "Agent changes need review" (AGP-053): a document whose owner asks for it takes no content from an agent, an app
     * or a service account here. Their change belongs in a worktree, which the document tools keep; a snapshot saved
     * into Drive would become the main document the next time its unit is made. Asked of the Office module when used.
     */
    const heldForReview = async (caller: Caller, id: string) => {
      if (caller.context && await services.find(DOCUMENT_REVIEW)?.holds(caller.context, id)) throw reviewHeld();
    };
    const MAX_DISCLOSURE_INSPECT_BYTES = 25 * 1024 * 1024;
    const inspectDriveBytes = async (workspace: string, fileId: string, bytes: Uint8Array, mediaType: string | undefined, filename: string) => {
      const disclosure = services.find(AI_DISCLOSURE_PORT);
      if (!disclosure || bytes.byteLength === 0 || bytes.byteLength > MAX_DISCLOSURE_INSPECT_BYTES) return;
      await disclosure.inspectAndRecord({
        workspace,
        resourceType: "drive.file",
        resourceId: fileId,
        bytes,
        ...(mediaType ? { mediaType } : {}),
        filename,
        sourceOrigin: "uploaded",
      }).catch(() => undefined);
    };
    const inspectDriveBlob = async (workspace: string, fileId: string, blobKey: string, mediaType: string | undefined, filename: string, size: number) => {
      const disclosure = services.find(AI_DISCLOSURE_PORT);
      if (!disclosure || size <= 0 || size > MAX_DISCLOSURE_INSPECT_BYTES) return;
      const stream = await blobs.read(blobKey).catch(() => undefined);
      if (!stream) return;
      const buf = await streamToBuffer(stream).catch(() => undefined);
      if (!buf) return;
      await inspectDriveBytes(workspace, fileId, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), mediaType, filename);
    };
    const enrichViewsWithDisclosure = async (workspace: string, views: FileView[]): Promise<FileView[]> => {
      const disclosure = services.find(AI_DISCLOSURE_PORT);
      if (!disclosure || !views.length) return views;
      const summaries = await disclosure.summariesFor(workspace, "drive.file", views.map((view) => view.id)).catch(() => new Map());
      if (!summaries.size) return views;
      return views.map((view) => {
        const aiDisclosure = summaries.get(view.id);
        return aiDisclosure?.containsAiGenerated ? { ...view, aiDisclosure } : view;
      });
    };
    const enrichSingleViewWithDisclosure = async (workspace: string, view: FileView | undefined): Promise<FileView | undefined> => {
      if (!view) return view;
      const [enriched] = await enrichViewsWithDisclosure(workspace, [view]);
      return enriched;
    };
    // The parts files own (OD1): one set of rules for the page's routes, the capabilities and the documents port.
    const parts = partsOf({
      repository, access, blobs, announce, release, checkQuota, approvals, heldForReview,
      limits: async ({ workspace, user }) => {
        const places = placesOf(workspace, user);
        const [megabytes, count] = await Promise.all([configuration.value<number>("files.maxPartMegabytes", places), configuration.value<number>("files.maxPartsPerFile", places)]);
        return { maxBytes: (megabytes ?? DEFAULT_MAX_PART_MEGABYTES) * 1024 * 1024, maxCount: count ?? DEFAULT_MAX_PARTS_PER_FILE };
      },
    });
    const documentStore = (store: FilesRepository) => documentsOf(store, announce, access, putNewFile, {
      blobs, release, heldForReview, checkCreation, approvals, onFileBytesStored: inspectDriveBytes,
      // Quota checks query storage_quotas and cross-app repositories, so they must run outside an active
      // Drive transaction (store !== repository); transactional publishers check quota before entering it. A part's
      // bytes are written before its transaction too, so the documents handed out inside one offer no parts.
      ...(store === repository ? { checkQuota, readSharedDriveLimits: readLimits, parts: parts.port } : {}),
      largest: async ({ workspace, user }) => (await configuration.value<number>("files.maxUploadMegabytes", placesOf(workspace, user)) ?? 1024) * 1024 * 1024,
    });
    const docsPort = documentStore(repository);
    services.provide(DOCUMENTS, docsPort);
    // Which parts a file's content uses now, as the module that owns the content reads it (OD2): asked when a person
    // frees a file's space, since Drive never reads content.
    const inUse = partsInUseReaders(repository);
    services.provide(PARTS_IN_USE, inUse);
    const space = spaceOf({
      repository, access, inUse, announce, approvals, heldForReview,
      newFor: async (workspace) => (await configuration.value<number>("files.newPartHours", placesOf(workspace)) ?? DEFAULT_NEW_PART_HOURS) * HOUR,
      assertNoHold: (caller, file, driveId) => assertNoDriveLegalHold(retention, caller, file, driveId, "free"),
      onError: (error, file) => app.log.warn({ err: error, file: file.id }, "The parts taken to free a file's space wait for the next sweep, or went back."),
    });
    const labelsPort = fileLabelsPort({ repository, access, announce, assertUnlocked: approvals.assertUnlocked });
    services.provide(FILE_LABELS, labelsPort);
    services.find(CAPABILITIES)?.registerFileLabels(labelsPort);
    services.provide(MINUTES_DOCUMENTS, minutesDocuments(repository, documentStore, authorization, checkQuota));
    services.provide(FIRST_DAY_FILES, firstDayFiles(repository, documentStore, memberships, authorization, checkQuota));
    services.provide(CREATE_TEAM_DRIVE, (caller, name) => create(caller, { id: randomUUID(), kind: "project", name, parentId: null }));
    // Once an hour, freeings of space a process ended in the middle of are ended (OD2), and the bytes nothing names and
    // the uploads given up on go (DRV-09). Every machine sweeps; what one
    // removes the others find gone.
    const sweep = () => space.finish().then(() => sweepUploads({ repository, blobs, now: Date.now() }))
      .then(() => sweepBlobs({ repository, blobs, now: Date.now(), pendingBefore: Date.now() - UPLOAD_LIFETIME }))
      .catch((error: unknown) => app.log.warn({ err: error }, "The sweep of the store of bytes did not finish."));
    const sweeping = setInterval(sweep, 60 * 60 * 1000);
    const firstSweep = setTimeout(sweep, 60 * 1000);
    sweeping.unref?.();
    firstSweep.unref?.();
    // Files sent in parts (K4): the same rules for the page's routes and for programs' capabilities.
    const uploads = uploadsOf({ repository, putNewFile, access, blobs, announce, largest, release, checkCreation, checkQuota, readSharedDriveLimits: readLimits, approvals, onFileBytesStored: inspectDriveBlob, enrichView: enrichSingleViewWithDisclosure });
    /** A file of the organization the caller may do `action` to, or a refusal. */
    const allowed = async (caller: Caller, id: string, action: Parameters<typeof access.check>[2]) => {
      await access.check(caller, id, action);
      const catalog = await repository.catalog(caller.workspace, [id]);
      const file = catalog.find((entry) => entry.id === id);
      if (!file) throw new WorkspaceError("not_found", "There is no such file.");
      return { ...file, driveId: driveIdOf(catalog, id) };
    };
    /** Where something made from a file goes: next to it, when the caller may add to its folder; at the top of their files otherwise. */
    const besides = async (caller: Caller, source: OwnedFile) => source.parentId && await access.may(caller, source.parentId, "create_child") ? source.parentId : null;
    /** The person a page's request is from, in the organization it works in. */
    const me = (request: FastifyRequest): Caller => ({
      workspace: request.principal!.workspace!.id, user: request.principal!.user.id, context: contextFor(request.principal!, "page", request.id),
    });

    /**
     * Changes one entry by the catalog's rules and stores the outcome, after asking what each field needs: a star
     * and an opening are the caller's own marks, a name is editing, a new folder is moving there, Trash is trashing.
     */
    /** Collects `rootId` and every descendant id inside a folder/shared-drive subtree (cycle-safe). */
    const collectSubtreeIds = (catalog: readonly OwnedFile[], rootId: string): string[] => {
      const childrenByParent = new Map<string, string[]>();
      for (const entry of catalog) {
        if (!entry.parentId) continue;
        const list = childrenByParent.get(entry.parentId) ?? [];
        list.push(entry.id);
        childrenByParent.set(entry.parentId, list);
      }
      const seen = new Set<string>([rootId]);
      const queue = [rootId];
      while (queue.length) {
        const current = queue.shift()!;
        for (const childId of childrenByParent.get(current) ?? []) {
          if (seen.has(childId)) continue;
          seen.add(childId);
          queue.push(childId);
        }
      }
      return [...seen];
    };

    async function change(caller: Caller, id: string, patch: FilePatch, hold?: Parameters<typeof prepareMove>[5], checkMark?: (store: FilesRepository) => Promise<void>) {
      const { workspace, user } = caller;
      const { starred, openedAt, ...fields } = patch;
      const marking = "starred" in patch || "openedAt" in patch;
      const required: Action[] = ["read"];
      if ("trashedAt" in fields) required.push(fields.trashedAt ? "trash" : "restore");
      for (const action of required) await access.check(caller, id, action);
      const move = "parentId" in fields || ("trashedAt" in fields && !fields.trashedAt)
        ? await prepareMove(repository, access, caller, id, fields, hold, {
          checkQuota,
          allowPersonalToSharedDrive,
          checkRetention,
          readLimits,
        }) : undefined;
      if (["name", "watermark", "kind", "importName"].some((field) => field in fields)) {
        await access.check(caller, id, "edit");
        required.push("edit");
      }
      if ("trashedAt" in fields || "parentId" in fields) {
        const catalog = await repository.catalog(workspace);
        for (const targetId of collectSubtreeIds(catalog, id)) {
          await approvals.assertUnlocked(workspace, targetId);
        }
      } else if (Object.keys(fields).length) {
        await approvals.assertUnlocked(workspace, id);
      }
      let checkedKindChange: string | undefined;
      if (fields.kind !== undefined) {
        const current = (await repository.catalog(workspace, [id])).find((file) => file.id === id);
        if (current) {
          if ((current.kind === "project") !== (fields.kind === "project")) {
            throw new CatalogError("A shared drive cannot be converted to or from another kind.");
          }
          if (fields.kind !== current.kind) {
            await checkCreation(caller, fields.kind);
            checkedKindChange = fields.kind;
          }
        }
      }
      await repository.atomically(async (store) => {
        if (checkMark) await checkMark(store);
        if (marking) await store.putMark(workspace, user, id, { ...("starred" in patch ? { starred: Boolean(starred) } : {}), ...("openedAt" in patch ? { openedAt } : {}) });
        if (!Object.keys(fields).length) return;
        await changeEntry(store, caller, id, fields, required, move, checkedKindChange);
      });
      return (await access.view(caller, id))!;
    }
    async function changeEntry(store: FilesRepository, caller: Caller, id: string, fields: FilePatch, required: Action[], move?: Awaited<ReturnType<typeof prepareMove>>, checkedKindChange?: string) {
      const { workspace, user } = caller;
      const catalog = await store.catalog(workspace);
      if ("trashedAt" in fields || "parentId" in fields) {
        for (const targetId of collectSubtreeIds(catalog, id)) {
          await approvals.assertUnlocked(workspace, targetId, store);
        }
      } else {
        await approvals.assertUnlocked(workspace, id, store);
      }
      const previous = catalog.find((file) => file.id === id);
      if (fields.kind !== undefined && (previous?.kind === "project") !== (fields.kind === "project")) {
        throw new CatalogError("A shared drive cannot be converted to or from another kind.");
      }
      if (fields.kind !== undefined && previous && fields.kind !== previous.kind && checkedKindChange !== fields.kind) {
        throw new WorkspaceError("conflict", "The file kind changed. Try the change again.");
      }
      const entry = planChange(catalog, id, fields, Date.now());
      if (move) await move(store, catalog, entry, required);
      else if (entry.parentId !== previous?.parentId) throw new WorkspaceError("conflict", "The file moved. Try the change again.");
      await store.put(workspace, user, entry);
      await announce(caller, "files.file.changed", { id, kind: entry.kind, fields: Object.keys(fields) }, id, entry.parentId !== previous?.parentId ? entry.parentId : undefined);
      const driveFields = Object.keys(fields).filter((field) => field === "name" || field === "trashedAt");
      if (entry.kind === "project" && driveFields.length) await announce(caller, teamDriveEvents.changed.type, { id, fields: driveFields }, id);
    }
    async function create(caller: Caller, input: NewFile) {
      await checkCreation(caller, input.kind);
      if (input.parentId) await access.check(caller, input.parentId, "create_child");
      if (input.size && input.size > 0) await checkQuota(caller, { parentId: input.parentId }, input.size, "upload");
      const driveLimits = input.parentId ? await readLimits(caller.workspace) : undefined;
      return repository.atomically(async (store) => {
        const catalog = await store.catalog(caller.workspace);
        if (driveLimits) {
          assertSharedDrivePlacementLimits(catalog, input.parentId, { items: 1, folderDepth: input.kind === "folder" ? 1 : 0 }, driveLimits);
        }
        const entry = planCreate(catalog, input, Date.now());
        await putNewFile(store, caller, entry);
        if (entry.kind === "project") await announce(caller, teamDriveEvents.created.type, { id: entry.id }, entry.id);
        await announce(caller, "files.file.created", { id: entry.id, kind: entry.kind, name: entry.name, parentId: entry.parentId }, entry.id);
        return entry;
      });
    }

    // What a program is told of an entry: what it needs to find it again, without the text of its first page.
    const described = ({ preview: _preview, ...entry }: WorkspaceFile) => entry;
    function named(value: unknown) {
      const name = typeof value === "string" ? value.trim() : "";
      if (!name) throw new WorkspaceError("invalid_input", "A name is needed.");
      return name;
    }

    /**
     * Stores the entry `plan` gives next to `source`, with a copy of the source's content: taking a whole copy, which
     * the file's settings may keep from the caller. The copy is the caller's.
     */
    async function derive(caller: Caller, source: string, plan: (files: WorkspaceFile[], id: string) => WorkspaceFile, bytesOnly = false, targetKind?: string, asPart = false) {
      const { workspace } = caller;
      const original = await allowed(caller, source, "duplicate");
      const createdKind = targetKind ?? original.kind;
      await checkCreation(caller, createdKind);
      // A copy of protected content takes it out of where it is protected: it needs what an export needs (EN2).
      // Nor does it take a protected part the caller does not pass out of its protection (PP1).
      await access.guard(caller, source, "export");
      const parentId = await besides(caller, original);
      const stored = await repository.content(workspace, source);
      if (bytesOnly && stored?.kind !== "bytes") throw new CatalogError("The uploaded file is unavailable.");
      // The copy owns copies of the original's parts, which count for it as they count for the original (OD1).
      const sourceParts = await repository.parts(workspace, source);
      const copyBytes = (stored?.kind === "bytes"
        ? (stored.size ?? original.size ?? 0)
        : stored?.kind === "snapshot" ? Buffer.byteLength(stored.body ?? "", "utf8") : (original.size ?? 0))
        + sourceParts.reduce((sum, part) => sum + part.size, 0);
      // An editor that keeps the bytes as a part of the file puts them there before its first save lets the copy go.
      if (asPart) await parts.port.checkPart(caller, parentId, copyBytes);
      if (copyBytes > 0) await checkQuota(caller, { parentId }, asPart ? 2 * copyBytes : copyBytes, "copy");
      const driveLimits = parentId ? await readLimits(workspace) : undefined;
      const id = randomUUID();
      // The copy's bytes are its own, under a key of its own; their hash is the original's.
      let content: StoredContent | undefined = stored;
      const key = stored?.kind === "bytes" ? newBlobKey(id) : undefined;
      if (key) {
        const copied = await blobs.copy(blobOf(source, stored)!, key);
        if (!copied) throw new CatalogError("The uploaded file is unavailable.");
        content = { ...stored!, blob: key, size: copied.size };
      }
      let staged: StagedParts | undefined;
      try {
        staged = await stageParts({ blobs, workspace, source: sourceParts, sourceId: source, target: id, by: caller.user });
        const made = await repository.atomically(async (store) => {
          await access.checkMove(store, caller, source, parentId, ["duplicate"]);
          if (!isDeepStrictEqual(await store.content(workspace, source), stored)) {
            throw new WorkspaceError("conflict", "The source content changed while it was being copied. Try again.");
          }
          const catalog = await store.catalog(workspace);
          if (driveLimits) {
            assertSharedDrivePlacementLimits(catalog, parentId, { items: 1, folderDepth: 0 }, driveLimits);
          }
          const entry = { ...plan(catalog, id), parentId };
          if (bytesOnly && entry.kind === "project") throw new CatalogError("An upload cannot be converted to a shared drive.");
          if (entry.kind !== createdKind) {
            throw new WorkspaceError("conflict", "The source file kind changed while it was being copied. Try again.");
          }
          await putNewFile(store, caller, entry);
          if (entry.kind === "project") await announce(caller, teamDriveEvents.created.type, { id }, id);
          if (content) await store.putContent(workspace, id, content);
          await staged!.commit(store);
          await announce(caller, "files.file.created", { id, kind: entry.kind, name: entry.name, parentId: entry.parentId }, id);
          return entry;
        });
        // BP65 (W.3/W.4): copying or converting a file preserves AI provenance records on the copy.
        await services.find(AI_DISCLOSURE_PORT)?.copyDisclosure(workspace, "drive.file", source, made.id).catch(() => undefined);
        return made;
      } catch (error) {
        await release([...(key ? [key] : []), ...(staged?.keys ?? [])]);
        throw error;
      }
    }

    const links = publicLinks({ repository, access, announce, sources: passages, configuration, authorization, memberships });
    await app.register(async (scope) => {
      // Anonymous access has its own credential and never inherits a browser session.
      scope.post<{ Body: { token: string; password?: string } }>(`${API}/drive/public/open`, {
        bodyLimit: 2048,
        schema: { summary: "Read a published text view with a public link", tags, body: {
          type: "object", required: ["token"], additionalProperties: false,
          properties: { token: { type: "string", maxLength: 64 }, password: { type: "string", maxLength: 128 } },
        } },
      }, async (request, reply) => {
        reply.header("Cache-Control", "private, no-store");
        return links.open(request.ip, request.body.token, request.body.password);
      });
      // A change the catalog refuses is the caller's to fix, and says how.
      // A refusal of the authorization service answers as the capabilities do.
      scope.setErrorHandler((error, _request, reply) =>
        error instanceof CatalogError ? reply.code(409).send({ message: error.message })
          : isWorkspaceError(error) && error.code !== "internal" ? reply.code(statusOf[error.code]).send(error.toBody()) : reply.send(error));
      // The bytes of a file arrive as a stream and go to the store of bytes without being held in memory.
      scope.addContentTypeParser("application/octet-stream", (_request, payload, done) => done(null, payload));

      uploadRoutesOf(scope, uploads, allow, me);
      partRoutesOf(scope, parts, blobs, taken, allow, me);

      /*
       * What these routes are for a program (AGP-070, `ProgramRoute`). Bytes go in and out here, and the command
       * line works through them, so each of those stands for the capability that does the same and is decided as
       * that capability is: the list as drive.file.list, one file and its content as drive.file.read, saving content
       * as drive.file.update, a new upload and its bytes as drive.upload.start. The rest are the page's, and name
       * the capability a program calls instead.
       */
      const forNewEntry: ProgramRoute = {
        // An upload is made here and its bytes sent next; folders and editors' files have capabilities of their own.
        capability: (request) => (request.body as { kind?: string } | undefined)?.kind === "upload" ? "drive.upload.start" : undefined,
        input: (request) => { const folder = (request.body as { parentId?: string | null }).parentId; return typeof folder === "string" ? { folder } : {}; },
        instead: "drive.folder.create",
      };

      scope.get(routes.files, { preHandler: allow("read", { capability: "drive.file.list" }), schema: { summary: "The caller's file catalog", tags } },
        async (request, reply) => {
          const caller = me(request);
          const labeled = await enrichViewsWithLabels(repository, caller.workspace, (await access.visible(caller)).views);
          const blockedLabels = request.principal?.via?.rules?.blockedSensitivityLabels;
          const blockedSet = blockedLabels?.length
            ? new Set(blockedLabels.map((entry) => entry.trim().toLowerCase()).filter(Boolean))
            : undefined;
          const allowedViews = blockedSet?.size
            ? labeled.filter((view) => !(view.labels ?? []).some((lbl) =>
                blockedSet.has(lbl.labelId.toLowerCase()) || blockedSet.has(lbl.labelName.toLowerCase())))
            : labeled;
          const withApprovals = await approvals.enrichViews(caller.workspace, allowedViews);
          const views = await enrichViewsWithDisclosure(caller.workspace, withApprovals);
          return reply.header("Cache-Control", PRIVATE).send(views);
        });

      scope.post<{ Body: Omit<NewFile, "id"> }>(routes.files, {
        preHandler: allow("write", forNewEntry),
        schema: {
          summary: "Add a file, a folder or a shared drive", description: "A file that has bytes, such as an upload, gets them next with PUT on its bytes.", tags,
          body: {
            type: "object", required: ["kind", "name", "parentId"],
            properties: {
              kind: { type: "string" }, name: { type: "string", minLength: 1 }, parentId: { type: ["string", "null"] },
              templateId: { type: "string" }, preview: { type: "string" }, importName: { type: "string" },
              mediaType: { type: "string" }, size: { type: "number" },
            },
          },
        },
      }, async (request, reply) => {
        const caller = me(request);
        const file = await create(caller, { ...request.body, id: randomUUID() });
        return reply.code(201).send(await access.view(caller, file.id));
      });

      scope.put<WithId & { Body: Readable }>(routes.fileBytes(":id"), {
        preHandler: allow("write", { capability: "drive.upload.start", input: (request) => ({ file: (request.params as { id: string }).id }) }),
        schema: { summary: "Store the bytes of a file", description: "The body is the file, sent as application/octet-stream. It becomes the content of an entry that was added before: an upload, or an editor file waiting to convert an Office file.", tags, params: idParams },
      }, async (request, reply) => {
        const caller = me(request);
        const { workspace, user } = caller;
        const { id } = request.params;
        const file = await allowed(caller, id, "edit");
        await approvals.assertUnlocked(workspace, id);
        if (file.kind !== "upload") await access.partsPassed(caller, id, "replace");
        const megabytes = await configuration.value<number>("files.maxUploadMegabytes", placesOf(workspace, user)) ?? 1024;
        const limit = megabytes * 1024 * 1024;
        const announcedLength = Number(request.headers["content-length"] ?? 0);
        if (announcedLength > limit) {
          return reply.code(413).send({ message: `The file is larger than ${megabytes} MB, the largest this workspace takes.` });
        }
        const existingContent = await repository.content(workspace, id);
        const existingBytes = Math.max(file.size ?? 0, existingContent?.size ?? 0);
        if (Number.isFinite(announcedLength) && announcedLength > 0) {
          await checkQuota(caller, { fileId: id, ...(file.driveId ? { driveId: file.driveId } : {}) }, Math.max(0, announcedLength - existingBytes), "upload");
        }
        // The bytes land under a key of their own that no row names, and become the file's content only once they
        // are all here and verified, in the transaction that names them. A second try writes under another key.
        const key = newBlobKey(id);
        const pending = await blobs.begin(key);
        let state: "pending" | "committed" | "named" = "pending";
        try {
          const counted = { bytes: 0, hash: createHash("sha256") };
          await pending.write(capped(request.body, limit, counted), { final: true });
          if (counted.bytes > limit) {
            await pending.abort();
            return reply.code(413).send({ message: `The file is larger than ${megabytes} MB, the largest this workspace takes.` });
          }
          // What the request announced is what must have arrived.
          const announced = Number(request.headers["content-length"]);
          const facts = await pending.commit({ size: Number.isFinite(announced) ? announced : counted.bytes, sha256: counted.hash.digest("hex") });
          state = "committed";
          await checkQuota(caller, { fileId: id, ...(file.driveId ? { driveId: file.driveId } : {}) }, Math.max(0, facts.size - existingBytes), "upload");
          let bytesReset: { file: { id: string; name: string }; resetRequestsToWithdraw: string[]; resetApprovalIds: string[] } | undefined;
          await repository.atomically(async (store) => {
            await access.checkMove(store, caller, id, null, ["edit"]);
            await approvals.assertUnlocked(workspace, id, store);
            const catalog = await store.catalog(workspace);
            const current = catalog.find((entry) => entry.id === id);
            // A completed upload keeps the entry's current metadata. It must not put a moved file back in its old folder.
            if (!current || current.parentId !== file.parentId || current.kind !== file.kind || driveIdOf(catalog, id) !== file.driveId) {
              throw new WorkspaceError("conflict", "The file moved or changed kind during the upload. Try again.");
            }
            const savedAt = Math.max(Date.now(), contentRevision(current) + 1);
            const entry = current.kind === "upload" ? { ...current, size: facts.size, modifiedAt: savedAt, savedAt } : current;
            // An export can already have bytes without a savedAt. Check the content row while the catalog is locked.
            const personalUpload = entry.kind === "upload" && current.savedAt === undefined && directUpload(caller) && !await store.content(workspace, id);
            await store.put(workspace, user, entry);
            await store.putContent(workspace, id, { kind: "bytes", mediaType: current.mediaType, blob: key, ...facts });
            await announce(caller, "files.file.saved", { id, kind: entry.kind, revision: contentRevision(entry), ...(personalUpload ? { personalUpload: true } : {}) }, id, entry.parentId);
            const reset = await approvals.onFileEditedInTransaction(store, caller, entry, { contentHash: facts.sha256, size: facts.size, now: savedAt });
            if (reset.resetRequestsToWithdraw.length || reset.resetApprovalIds.length) {
              bytesReset = { file: entry, resetRequestsToWithdraw: reset.resetRequestsToWithdraw, resetApprovalIds: reset.resetApprovalIds };
            }
          });
          if (bytesReset) {
            await approvals.syncAfterEditReset(caller, bytesReset.file, bytesReset.resetRequestsToWithdraw, bytesReset.resetApprovalIds);
          }
          state = "named";
          await inspectDriveBlob(workspace, id, key, file.mediaType, file.name, facts.size);
          return reply.send(await enrichSingleViewWithDisclosure(workspace, await access.view(caller, id)));
        } catch (error) {
          // Bytes no row names go at once: the try failed, and the file keeps what it had.
          if (state === "committed") await release([key]);
          if (state === "pending") await pending.abort().catch(() => undefined);
          throw error;
        }
      });

      // One file as the caller may see it: what an open editor asks every few seconds, to follow its access (W8).
      scope.get<WithId>(routes.file(":id"), {
        preHandler: allow("read", { capability: "drive.file.read", input: (request) => ({ id: (request.params as { id: string }).id }) }),
        schema: { summary: "Read one file's entry", description: "The file as the caller sees it, with their role and what they may do. 404 for one they have no role on.", tags, params: idParams },
      }, async (request, reply) => {
        const caller = me(request);
        const view = await access.view(caller, request.params.id);
        if (!view) return reply.code(404).send({ message: "There is no such file, or it has not been shared with you." });
        const [withApprovals] = await approvals.enrichViews(caller.workspace, [view]);
        const [enriched] = await enrichViewsWithDisclosure(caller.workspace, [withApprovals]);
        const fileApprovals = caller.context ? await approvals.port.list(caller.context, { fileId: view.id }).catch(() => []) : [];
        return reply.header("Cache-Control", PRIVATE).send(fileApprovals.length ? { ...enriched, approvals: fileApprovals } : enriched);
      });

      scope.patch<WithId & { Body: Record<string, unknown> }>(routes.file(":id"), {
        preHandler: allow("write", { instead: "drive.file.update" }),
        schema: {
          summary: "Rename, move, star, trash or restore a file", description: "A field set to null is cleared.", tags, params: idParams,
          body: {
            type: "object", additionalProperties: false,
            properties: {
              name: { type: "string", minLength: 1 }, parentId: { type: ["string", "null"] }, starred: { type: ["boolean", "null"] },
              openedAt: { type: ["number", "null"] }, trashedAt: { type: ["number", "null"] }, watermark: { type: ["string", "null"] },
              kind: { type: "string" }, importName: { type: ["string", "null"] },
            },
          },
        },
      }, async (request, reply) => {
        // JSON has no way to say "present and empty", so null stands for it; only a parent can really be null.
        const patch = Object.fromEntries(Object.entries(request.body)
          .map(([key, value]) => [key, value === null && key !== "parentId" ? undefined : value])) as FilePatch;
        return reply.send(await change(me(request), request.params.id, patch));
      });

      scope.delete<WithId>(routes.file(":id"), {
        preHandler: allow("write", { instead: "drive.file.trash" }), schema: { summary: "Delete a file in Trash for good, with everything inside it", tags, params: idParams },
      }, async (request, reply) => {
        const caller = me(request);
        const { workspace } = caller;
        await access.check(caller, request.params.id, "delete");
        if (retention) {
          const catalog = await repository.catalog(workspace);
          const idsToCheck = planRemoval(catalog, request.params.id);
          for (const targetId of idsToCheck) {
            const targetFile = catalog.find((item) => item.id === targetId);
            if (targetFile) {
              await assertNoDriveLegalHold(retention, caller, targetFile, driveIdOf(catalog, targetFile.id), "delete");
            }
          }
        }
        const removed = await repository.atomically(async (store) => {
          const ids = planRemoval(await store.catalog(workspace), request.params.id);
          for (const targetId of ids) await approvals.assertUnlocked(workspace, targetId, store);
          await store.remove(workspace, ids);
          await announce(caller, "files.file.deleted", { ids }, request.params.id);
          return ids;
        });
        await access.forget(workspace, removed);
        return reply.send({ removed });
      });

      scope.get<WithId>(routes.fileContent(":id"), {
        preHandler: allow("read", { capability: "drive.file.read", input: (request) => ({ id: (request.params as { id: string }).id }) }),
        schema: { summary: "A file's content", description: `The ${CONTENT_KIND} header says what it is: an editor's snapshot as JSON, or the bytes of an uploaded file. A file with nothing saved yet answers 204.`, tags, params: idParams },
      }, async (request, reply) => {
        const caller = me(request);
        const file = await allowed(caller, request.params.id, "read");
        reply.header("Cache-Control", PRIVATE).header(CONTENT_REVISION, contentRevision(file));
        // A mounted file's bytes are its source's, asked for there as the caller at this request and kept nowhere here.
        if (isMounted(file)) {
          const abort = new AbortController();
          // A reader who goes away before the end stops the transfer from the source too.
          reply.raw.once("close", () => { if (!reply.raw.writableFinished) abort.abort(); });
          const opened = await sources.open(caller, file, await largest(caller), abort.signal);
          await taken(caller, file.id);
          const mediaType = opened.entry.mediaType || file.mediaType || "application/octet-stream";
          reply.header(CONTENT_KIND, "bytes").header("X-Content-Type-Options", "nosniff")
            .header("Content-Security-Policy", "default-src 'none'; sandbox").header("Cross-Origin-Resource-Policy", "same-origin")
            .type(mediaType);
          if (/(?:html|svg|xml)/i.test(mediaType)) reply.header("Content-Disposition", "attachment");
          return reply.send(Readable.from(opened.bytes));
        }
        const stored = await repository.content(caller.workspace, file.id);
        // A protected file's content reaches only a browser approved for it, with a fresh proof (EN2), and so does the
        // answer that it has none yet.
        await access.guard(caller, file.id, !stored || stored.kind === "snapshot" ? "open" : "download");
        // A file that was never opened has nothing saved yet. That is an answer, not a failure.
        if (!stored) return reply.code(204).send();
        if (file.driveId) await access.check(caller, file.id, "download");
        reply.header(CONTENT_KIND, stored.kind);
        if (stored.kind === "snapshot") {
          // The page opens a snapshot in its editor, which is no copy taken. A program that asks this route for one
          // takes a copy, as drive.file.read gives it: recorded first, and withheld where it cannot be.
          if (caller.context && recordedFirst(caller.context)) await taken(caller, file.id);
          return reply.type("application/json").send(stored.body);
        }
        // Bytes are read from the store of bytes, whole or in the one range asked for, as a player seeking in a video asks.
        const key = blobOf(file.id, stored)!;
        const size = stored.size ?? (await blobs.stat(key))?.size;
        const range = byteRange(request.headers.range, size);
        const mediaType = stored.mediaType || "application/octet-stream";
        reply.type(mediaType).header("Accept-Ranges", "bytes").header("X-Content-Type-Options", "nosniff")
          .header("Content-Security-Policy", "default-src 'none'; sandbox").header("Cross-Origin-Resource-Policy", "same-origin");
        if (/(?:html|svg|xml)/i.test(mediaType)) reply.header("Content-Disposition", "attachment");
        if (range === "unsatisfiable") return reply.code(416).header("Content-Range", `bytes */${size}`).send();
        const bytes = await blobs.read(key, range);
        // One record a download: a player or a resumed download asks again for later ranges of the same copy.
        if (!range || range.start === 0) await taken(caller, file.id);
        if (range) return reply.code(206).header("Content-Range", `bytes ${range.start}-${range.end}/${size}`).header("Content-Length", range.end - range.start + 1).send(bytes);
        if (size !== undefined) reply.header("Content-Length", size);
        return reply.send(bytes);
      });

      scope.put<WithId & { Body: { content: unknown; preview: string; base?: number } }>(routes.fileContent(":id"), {
        // The content saved is part of the call: a confirmation of it binds a digest of the snapshot and the version it
        // is saved over (AGP-031), not the file's id alone.
        preHandler: allow("write", { capability: "drive.file.update", input: (request) => ({
          id: (request.params as { id: string }).id,
          content: createHash("sha256").update(JSON.stringify((request.body as { content?: unknown } | undefined)?.content ?? null)).digest("hex"),
        }) }), bodyLimit: WHOLE_FILE,
        schema: {
          summary: "Save an editor's content", tags, params: idParams,
          body: { type: "object", required: ["content", "preview"], properties: { content: {}, preview: { type: "string" }, base: { type: "number" } } },
        },
      }, async (request, reply) => {
        const caller = me(request);
        const { workspace, user } = caller;
        const { id } = request.params;
        await access.check(caller, id, "edit");
        await approvals.assertUnlocked(workspace, id);
        await heldForReview(caller, id);
        await access.partsPassed(caller, id, "replace");
        const serialized = JSON.stringify(request.body.content);
        const contentHash = createHash("sha256").update(serialized).digest("hex");
        const serializedBytes = Buffer.byteLength(serialized, "utf8");
        const existingSnapshot = await repository.content(workspace, id);
        const oldBytes = existingSnapshot?.kind === "bytes" ? (existingSnapshot.size ?? 0) : Buffer.byteLength(existingSnapshot?.body ?? "", "utf8");
        const deltaBytes = Math.max(0, serializedBytes - oldBytes);
        if (deltaBytes > 0) await checkQuota(caller, { fileId: id }, deltaBytes, "write");
        let contentReset: { file: { id: string; name: string }; resetRequestsToWithdraw: string[]; resetApprovalIds: string[] } | undefined;
        const file = await repository.atomically(async (store) => {
          await approvals.assertUnlocked(workspace, id, store);
          const entry = planSave(await store.catalog(workspace), id, request.body.preview, Date.now(), request.body.base);
          await store.put(workspace, user, entry);
          await store.putContent(workspace, id, { kind: "snapshot", body: serialized });
          await announce(caller, "files.file.saved", { id, kind: entry.kind, revision: contentRevision(entry) }, id, entry.parentId);
          const reset = await approvals.onFileEditedInTransaction(store, caller, entry, { contentHash, size: serializedBytes, now: entry.savedAt });
          if (reset.resetRequestsToWithdraw.length || reset.resetApprovalIds.length) {
            contentReset = { file: entry, resetRequestsToWithdraw: reset.resetRequestsToWithdraw, resetApprovalIds: reset.resetApprovalIds };
          }
          return entry;
        });
        if (contentReset) {
          await approvals.syncAfterEditReset(caller, contentReset.file, contentReset.resetRequestsToWithdraw, contentReset.resetApprovalIds);
        }
        // An Office file that waited here to be converted has become the snapshot just saved: its bytes went with the
        // change (blobs.ts).
        return reply.send(await access.view(caller, file.id));
      });

      scope.post<WithId & { Body: { name: string } }>(routes.fileCopy(":id"), {
        preHandler: allow("write", { instead: "drive.file.copy" }),
        schema: { summary: "Copy a file and its content", tags, params: idParams, body: { type: "object", required: ["name"], properties: { name: { type: "string", minLength: 1 } } } },
      }, async (request, reply) => {
        const caller = me(request);
        const made = await derive(caller, request.params.id, (all, id) => planCopy(all, request.params.id, id, request.body.name, Date.now()));
        return reply.code(201).send(await enrichSingleViewWithDisclosure(caller.workspace, await access.view(caller, made.id)));
      });

      scope.post<WithId & { Body: { kind: string; asPart?: boolean } }>(routes.fileConversion(":id"), {
        preHandler: allow("write"),
        schema: {
          summary: "Open an uploaded file with an editor", description: "Adds an editor file next to the upload. It holds the upload's bytes until its editor converts them.",
          tags, params: idParams, body: {
            type: "object", required: ["kind"],
            properties: { kind: { type: "string" }, asPart: { type: "boolean", description: "The editor keeps the bytes as a part of the file: refused before the file is made when they are larger than a part may be or there is no room for them." } },
          },
        },
      }, async (request, reply) => {
        const caller = me(request);
        const made = await derive(caller, request.params.id, (all, id) => planConversion(all, request.params.id, id, request.body.kind, Date.now()), true, request.body.kind, request.body.asPart);
        return reply.code(201).send(await access.view(caller, made.id));
      });

      scope.post<{ Body: { files: WorkspaceFile[] } }>(routes.catalogImport, {
        preHandler: allow("write"), bodyLimit: WHOLE_FILE,
        schema: { summary: "Take over a browser's catalog", description: "Stores the entries as they are, dates included. An id another file already has is replaced, and the answer maps each such id to its new one. Only an empty catalog accepts them.", tags, body: { type: "object", required: ["files"], properties: { files: { type: "array", items: { type: "object" } } } } },
      }, async (request, reply) => {
        const caller = me(request);
        const { workspace, user } = caller;
        const imported = new Set(request.body.files.map((file) => file.id));
        const validId = new RegExp(ID);
        if (imported.size !== request.body.files.length || request.body.files.some(({ id }) => typeof id !== "string" || !validId.test(id))) {
          throw new WorkspaceError("invalid_input", "Each file in the import needs a unique, valid id.");
        }
        if (request.body.files.some((file) => file.parentId && !imported.has(file.parentId))) {
          throw new WorkspaceError("invalid_input", "A catalog can only import files under a folder included in the import.");
        }
        for (const file of request.body.files) {
          if (file.kind !== "project") await checkCreation(caller, file.kind);
        }
        // Enforce storage quota for imported catalog bytes before writing entries (BP26).
        const byImportId = new Map(request.body.files.map((file) => [file.id, file]));
        const inImportedProject = (file: WorkspaceFile): boolean => {
          let cursor: WorkspaceFile | undefined = file;
          const seen = new Set<string>();
          while (cursor?.parentId && !seen.has(cursor.parentId)) {
            seen.add(cursor.parentId);
            const parent = byImportId.get(cursor.parentId);
            if (!parent) break;
            if (parent.kind === "project") return true;
            cursor = parent;
          }
          return false;
        };
        let personalImportBytes = 0;
        let projectImportBytes = 0;
        for (const file of request.body.files) {
          if (file.kind === "folder" || file.kind === "project" || file.source) continue;
          const bytes = typeof file.size === "number" && Number.isFinite(file.size) && file.size > 0 ? Math.round(file.size) : 0;
          if (bytes <= 0) continue;
          if (inImportedProject(file)) projectImportBytes += bytes;
          else personalImportBytes += bytes;
        }
        if (personalImportBytes > 0) {
          await checkQuota(caller, { owner: caller.user }, personalImportBytes, "write");
        }
        if (projectImportBytes > 0) {
          await checkQuota(caller, { driveId: "__catalog_import__" }, personalImportBytes + projectImportBytes, "write");
        }
        if (request.body.files.some((file) => file.kind === "project")) {
          await checkCreation(caller, "project");
        }
        // A browser makes up its ids alone, and the sample files it starts with have the same ones in every
        // browser. An id that someone's file already has is replaced here, and the answer says by what.
        const ids = new Map<string, string>();
        await repository.atomically(async (store) => {
          if ((await store.list(workspace, user)).length) throw new CatalogError("This workspace already has files.");
          for (const id of await store.taken([...imported])) ids.set(id, randomUUID());
          for (const file of request.body.files) {
            const id = ids.get(file.id) ?? file.id;
            // A browser's catalog holds files of its own only: an entry that names an outside source is stored without it.
            await putNewFile(store, caller, { ...file, id, parentId: file.parentId ? ids.get(file.parentId) ?? file.parentId : null, source: undefined });
            if (file.kind === "project") await announce(caller, teamDriveEvents.created.type, { id }, id);
            // The browser kept the stars and the openings with the files; here they are the person's marks.
            if (file.starred || file.openedAt) await store.putMark(workspace, user, id, { ...(file.starred ? { starred: true } : {}), ...(file.openedAt ? { openedAt: file.openedAt } : {}) });
          }
        });
        return reply.send({ ids: Object.fromEntries(ids) });
      });

      scope.put<WithId & { Body: unknown }>(routes.importedSnapshot(":id"), {
        preHandler: allow("write"), bodyLimit: WHOLE_FILE,
        schema: { summary: "The snapshot of an imported file", description: "Stores an editor's content for an entry that came with an imported catalog. The entry keeps its dates.", tags, params: idParams },
      }, async (request, reply) => {
        const caller = me(request);
        const file = await allowed(caller, request.params.id, "edit");
        await approvals.assertUnlocked(caller.workspace, file.id);
        await heldForReview(caller, file.id);
        await access.partsPassed(caller, file.id, "replace");
        const body = JSON.stringify(request.body);
        const contentHash = createHash("sha256").update(body).digest("hex");
        const nextBytes = Buffer.byteLength(body, "utf8");
        const prev = await repository.content(caller.workspace, file.id);
        const prevBytes = Math.max(
          file.size ?? 0,
          prev ? (prev.kind === "snapshot" ? Buffer.byteLength(prev.body ?? "", "utf8") : (prev.size ?? 0)) : 0,
        );
        await checkQuota(caller, { fileId: file.id }, Math.max(0, nextBytes - prevBytes), "write");
        const reset = await repository.atomically(async (store) => {
          await approvals.assertUnlocked(caller.workspace, file.id, store);
          await store.putContent(caller.workspace, file.id, { kind: "snapshot", body });
          return approvals.onFileEditedInTransaction(store, caller, file, { contentHash, size: nextBytes });
        });
        if (reset.resetRequestsToWithdraw.length || reset.resetApprovalIds.length) {
          await approvals.syncAfterEditReset(caller, file, reset.resetRequestsToWithdraw, reset.resetApprovalIds);
        }
        return reply.code(204).send();
      });

      // The end-to-end tests start each case from an empty workspace. The route exists only when asked for.
      if (config.testing) {
        scope.post(`${API}/testing/reset`, { preHandler: allow("write"), schema: { hide: true } }, async (request, reply) => {
          const { workspace, user } = me(request);
          const ids = (await repository.list(workspace, user)).map((file) => file.id);
          await repository.atomically((store) => store.remove(workspace, ids));
          await access.forget(workspace, ids);
          return reply.code(204).send();
        });
      }
    });

    // What programs and flows can do with the files: the capabilities of Drive. They go by the rules the page's
    // routes go by (core/files.ts), so a program can do what a person can do in Drive and nothing else. Deleting
    // for good is left to people.
    const id = { type: "string", description: "The id of the file or folder, as drive.file.list gives it." };
    const base = { version: 1, module: "drive", channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false } as const;
    const query = { ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
    const command = { ...base, kind: "command", effect: "write", requires: { scopes: ["write"] } } as const;
    const readOnly = { state: "unsupported", reason: "The store this workspace keeps its files in only reads." } as const;
    /** A capability with what its act will do resolved for a confirmation (AGP-031). */
    const confirmed = (made: Capability, confirmation: NonNullable<Capability["confirmation"]>): Capability => ({ ...made, confirmation });
    /**
     * Whom a move gives the file to, or a higher role on it (issue #481), as the authorization service counts them
     * (`access.gains`): "unlisted" where the caller may not list who has access, since then nobody can say it gives no
     * one anything. Kept for the call it was asked for (`callOf`), since the pipeline asks it for the acts and for the
     * confirmation of one call; the move holds it again inside its transaction, where it is what happens.
     */
    type Gained = AudienceGain[] | "unlisted";
    const remembered = new WeakMap<object, Map<string, Promise<Gained>>>();
    const gainedOf = (caller: Caller, id: string, folder: string | null, store?: FilesRepository): Promise<Gained> =>
      access.gains(caller, id, folder, store).catch((error: unknown) => {
        if (isWorkspaceError(error) && error.code === "forbidden") return "unlisted" as const;
        throw error;
      });
    const gained = (context: ExecutionContext, id: string, folder: string | null): Promise<Gained> => {
      // Kept for the call the pipeline admitted, never for another caller's that shares a request id or an actor.
      const call = callOf(context);
      const kept = call && (remembered.get(call) ?? remembered.set(call, new Map()).get(call)!);
      const key = `${id}\n${folder}`;
      const known = kept?.get(key);
      if (known) return known;
      const fresh = gainedOf(callerOf(context), id, folder);
      kept?.set(key, fresh);
      fresh.catch(() => kept?.delete(key));
      return fresh;
    };
    /** What is bound of whom a move gives the file to: subjects and roles, in the service's order, never names. */
    const boundGains = (gains: Gained) => gains === "unlisted" ? "unlisted"
      : gains.map(({ subject, role }) => `${subject.kind === "members" ? "members" : `${subject.kind}:${subject.id}`}=${role}`);
    /** Whom a move gives the file to, as the person is shown it: by name where the caller sees people's names. */
    const shownGains = async (workspace: string, gains: Gained) => {
      if (gains === "unlisted") return "people who have access there, whom you may not see";
      const users = gains.flatMap(({ subject }) => subject.kind === "user" ? [subject.id] : []);
      const people = new Map((users.length ? await memberships?.people(workspace, users).catch(() => []) ?? [] : []).map((entry) => [entry.id, entry.name]));
      return gains.map(({ subject, role, had }) => {
        const who = subject.kind === "members" ? "everyone in the organization" : subject.kind === "user" ? people.get(subject.id) ?? subject.id : `${subject.kind} ${subject.id}`;
        return `${who} as ${role}${had ? ` (now ${had})` : ""}`;
      }).join(", ");
    };
    /**
     * What a change to a file is made to, for its confirmation (AGP-031): the file at its revision now, and where a move
     * takes it, with whom that gives it to. A save through the content route names a digest of the snapshot it writes.
     */
    const updateAct = async (input: Record<string, unknown>, workspace: string, file: OwnedFile, folder: OwnedFile | null | undefined, gains: Gained): Promise<ConfirmedAct> => {
      const giving = gains === "unlisted" || gains.length > 0;
      const where = folder === undefined ? undefined : folder ? folder.name : "My files";
      const audience = where === undefined ? undefined : giving ? `${where}, which gives the file to ${await shownGains(workspace, gains)}` : where;
      return {
        shown: { targetVersion: `${contentRevision(file)}`, ...(audience !== undefined ? { audience } : {}) },
        bound: {
          file: file.id, name: file.name, parent: file.parentId ?? null, ...(folder !== undefined ? { gains: boundGains(gains) } : {}),
          change: { name: input.name ?? null, folder: input.folder === undefined ? "unchanged" : input.folder, starred: input.starred ?? null, content: input.content ?? null },
        },
      };
    };
    const starOnly = (input: Record<string, unknown>) => input.starred !== undefined && input.name === undefined && input.folder === undefined && input.content === undefined;
    const starAct = async (input: Record<string, unknown>, caller: Caller, store: FilesRepository) => {
      const id = String(input.id);
      const catalog = await store.catalog(caller.workspace, [id]);
      const file = catalog.find(entry => entry.id === id);
      if (!file) throw new WorkspaceError("not_found", "There is no such file.");
      const act = await updateAct(input, caller.workspace, file, undefined, []);
      return { ...act, bound: { ...act.bound, owner: file.owner, drive: driveIdOf(catalog, id) ?? null, trashed: isTrashed(catalog, file) } };
    };
    const resolvedUpdate = async (input: Record<string, unknown>, context: ExecutionContext): Promise<ConfirmedAct> => {
      const caller = callerOf(context);
      if (starOnly(input)) {
        await access.check(caller, String(input.id), "read");
        return starAct(input, caller, repository);
      }
      const file = await allowed(caller, String(input.id), "read");
      const folder = input.folder === undefined ? undefined : input.folder === null ? null : await allowed(caller, String(input.folder), "read");
      const gains = folder === undefined ? [] : await gained(context, file.id, folder?.id ?? null);
      return updateAct(input, context.workspace, file, folder, gains);
    };
    /** A move that gives anyone the file or more of it asks for `share` besides `move`; one that gives nobody does not (AGP-024, issue #481). */
    const sharingMove = (made: Capability): Capability => ({
      ...made,
      async acts(input, context) {
        // The pipeline keeps of these the acts the input selects; a person's own call names its acts for nobody.
        const declared = made.definition.acts ?? [];
        const gains = agentCall(context) && input.folder !== undefined ? await gained(context, String(input.id), input.folder === null ? null : String(input.folder)) : [];
        const sharing = gains === "unlisted" || gains.length > 0;
        return declared.filter((act) => act.act !== "share" || sharing);
      },
    });
    /** What a confirmed move throws from inside its transaction when it would give the file to others than approved. */
    class MoveGivesOtherwise extends Error {
      readonly gains: Gained;
      constructor(gains: Gained) { super("The move gives the file to others than were confirmed."); this.gains = gains; }
    }
    const capability = <Input,>(definition: CapabilityDefinition, run: Capability<Input>["run"]): Capability => ({
      definition, run,
      // Each command below returns one file entry, including creates and copies whose input has no result id.
      ...(definition.kind === "command" && { authorizeResult: async (_input: Input, context: ExecutionContext, output: unknown) => {
        const result = output as { id: string };
        await access.check(callerOf(context), result.id, "read");
      } }),
      // A store that only reads cannot do what a command would change.
      availability: () => definition.kind === "command" && repository.readOnly ? readOnly : { state: "ready" },
    } as Capability);

    const capabilities: Capability[] = [
      { ...withdrawSamples(repository, access, (store, caller, id) => changeEntry(store, caller, id, { trashedAt: Date.now() }, [])),
        availability: () => repository.readOnly ? readOnly : { state: "ready" } },
      capability<{ folder?: string; labelId?: string; labelField?: LabelFieldFilter }>({
        ...query, id: "drive.file.list",
        acts: [{ act: "reach", resource: "drive.file" }],
        description: "Lists the files the caller has: their own and those shared with them, documents, spreadsheets, presentations, uploads and the folders they are in. Optionally filters by folder id (folder) or by an organization classification label (labelId) and field value (labelField). Each has an id, a name, a kind, the id of its folder (null at the top, and for a file shared on its own), when it last changed, whether it is the caller's own, their role on it, and attached labels when present. Files in Trash are left out.",
        input: {
          type: "object",
          additionalProperties: false,
          properties: {
            folder: { type: "string", minLength: 1, description: "Filter to files directly inside this folder id." },
            labelId: { type: "string", minLength: 1, description: "Filter to files carrying this classification label id." },
            labelField: labelFieldFilterSchema,
          },
        },
        output: {
          type: "array",
          items: {
            type: "object", required: ["id", "name", "kind", "parentId", "modifiedAt", "mine", "role"],
            properties: {
              id: { type: "string" }, name: { type: "string" }, kind: { type: "string" }, parentId: { type: ["string", "null"] }, driveId: { type: "string" }, modifiedAt: { type: "number" }, mine: { type: "boolean" }, role: { enum: ["viewer", "commenter", "editor", "manager"] },
              source: fileEntrySchema.properties.source, firstDaySample: fileEntrySchema.properties.firstDaySample,
              labels: { type: "array", items: fileLabelSummarySchema, description: "Organization classification labels attached to the file." },
              lock: fileEntrySchema.properties.lock,
              aiDisclosure: fileEntrySchema.properties.aiDisclosure,
            },
          },
        },
      }, async (input, context) => {
        if (input?.labelField && !input.labelId) {
          throw new WorkspaceError("invalid_input", "Filtering by labelField requires labelId.");
        }
        const caller = callerOf(context);
        const labeled = await enrichViewsWithLabels(repository, caller.workspace, (await access.visible(caller, "listing")).views);
        const withApprovals = await approvals.enrichViews(caller.workspace, labeled);
        const views = await enrichViewsWithDisclosure(caller.workspace, withApprovals);
        const trashed = trashedIds(views);
        return views
          .filter((file) => !trashed.has(file.id) && (!input?.folder || file.parentId === input.folder) && matchesLabelFilter(file.labels, input?.labelId, input?.labelField))
          .map(({ id, name, kind, parentId, driveId, modifiedAt, owner, role, source, firstDaySample, labels, lock, aiDisclosure }) => ({
            id, name, kind, parentId, ...(driveId ? { driveId } : {}), modifiedAt, mine: owner.me, role,
            ...(source ? { source } : {}), ...(firstDaySample && { firstDaySample }),
            ...(labels?.length ? { labels } : {}),
            ...(lock?.locked ? { lock } : {}),
            ...(aiDisclosure?.containsAiGenerated ? { aiDisclosure } : {}),
          }));
      }),
      capability<FileSearchInput>({ ...query, ...fileSearchDefinition }, async (input, context) => {
        // What is searched, ordered and paged is the caller's own view of the catalog, never the catalog (GLB-048).
        const caller = callerOf(context);
        const labeled = await enrichViewsWithLabels(repository, caller.workspace, (await access.visible(caller, "listing")).views);
        const views = await enrichViewsWithDisclosure(caller.workspace, labeled);
        const source = filtersOf(input).source;
        let sentFiles: Set<string> | undefined;
        if (source) {
          const visible = new Set(views.map((file) => file.id));
          const records = (await repository.sentInApp(context.workspace, source)).filter((record) => visible.has(record.fileId));
          const readable = await readableSentPlaces(context, records, authorization, grantAllows);
          sentFiles = new Set(readable.map((record) => record.fileId));
        }
        return searchFiles(views, input, { sentFiles, locale: context.localization?.uiLocale, timeZone: context.localization?.timeZone });
      }),
      capability<{ id: string }>({
        ...query, id: "drive.file.read", acts: [{ act: "read", resource: "drive.file", target: "id", reaches: ["outside"] }],
        description: "Reads one file by the id that drive.file.list gives. An editor's file comes back as its Univer snapshot, the JSON the editor saves. An uploaded text file comes back as its text; for other uploads the answer says what the file is.",
        input: { type: "object", properties: { id }, required: ["id"] },
        output: { type: "string", description: "The snapshot as JSON text, the file's text, or a sentence about the file." },
      }, async ({ id }, context) => {
        const file = await allowed(callerOf(context), id, "read");
        if (isMounted(file)) {
          // The source is asked as the caller, now. Text is read up to what a tool takes; of anything else it says what it is.
          const caller = callerOf(context);
          const entry = await sources.stat(caller, file);
          const type = entry.mediaType ?? file.mediaType ?? "";
          if (READABLE.test(type) && (entry.size ?? Infinity) <= READABLE_SIZE) {
            const text = await textOf((await sources.open(caller, file, READABLE_SIZE)).bytes);
            await taken(caller, file.id);
            return text;
          }
          return `${file.name} is a ${type || "binary"} file of ${entry.size ?? "unknown"} bytes kept in ${sources.nameOf(file.source.provider)}. Its content is not text.`;
        }
        // A program never carries a browser's proof: a protected file is refused it with the reason (ENT-024).
        await access.guard(callerOf(context), file.id, "open");
        const stored = await repository.content(context.workspace, file.id);
        if (!stored) return `${file.name} has no content yet: it has not been opened since it was made.`;
        if (file.driveId) await access.check(callerOf(context), file.id, "download");
        // What a program reads is a copy that left, as a download is.
        if (stored.kind === "snapshot") {
          await taken(callerOf(context), file.id);
          return stored.body ?? "";
        }
        if (READABLE.test(stored.mediaType ?? "") && (stored.size ?? file.size ?? Infinity) <= READABLE_SIZE) {
          const text = await textOf(await blobs.read(blobOf(file.id, stored)!));
          await taken(callerOf(context), file.id);
          return text;
        }
        return `${file.name} is a ${stored.mediaType || "binary"} file of ${file.size ?? "unknown"} bytes. Its content is not text.`;
      }),
      capability<{ name: string; folder?: string; project?: boolean }>({
        ...command, id: "drive.folder.create", idempotent: false,
        acts: [
          { act: "create", resource: "drive.folder", target: "folder", undo: "drive.file.trash" },
          { act: "create", resource: "drive.drive", when: "project" },
        ],
        description: "Makes a folder or a shared drive. A shared drive is a top-level place for an organization's files, next to My files. Answers with the new entry.",
        input: {
          type: "object", required: ["name"],
          properties: {
            name: { type: "string", description: "What to call it.", examples: ["Plans"] },
            folder: { type: "string", description: "The id of the folder or shared drive to make it in. Left out, it is made at the top." },
            project: { type: "boolean", description: "True makes a shared drive instead of a folder. A shared drive is always at the top." },
          },
        },
        output: {
          ...fileEntrySchema,
          examples: [{ id: "folder-1", name: "Plans", kind: "folder", parentId: null, createdAt: 1767225600000, modifiedAt: 1767225600000 }],
        },
      }, async ({ name, folder, project }, context) => {
        const caller = callerOf(context);
        const made = await create(caller, { id: randomUUID(), kind: project ? "project" : "folder", name: named(name), parentId: folder ?? null });
        return described((await enrichSingleViewWithDisclosure(caller.workspace, await access.view(caller, made.id)))!);
      }),
      sharingMove(confirmed(capability<{ id: string; name?: string; folder?: string | null; starred?: boolean }>({
        ...command, id: "drive.file.update", idempotent: true,
        acts: [
          { act: "edit", resource: "drive.file", target: "id" },
          { act: "move", resource: "drive.file", target: "id", when: "folder" },
          // Moving into a folder shared with more people shares the file with them (issue #481).
          { act: "share", resource: "drive.file", target: "id", reaches: ["people"], when: "folder" },
        ],
        description: "Renames a file or folder, moves it, or stars it. Give the id and only what should change. Moving it into a folder shared with people the file is not shared with shares it with them, which asks for the share act as drive.access.grant does. Answers with the entry as it is afterwards.",
        input: {
          type: "object", required: ["id"],
          properties: {
            id,
            name: { type: "string", description: "The new name." },
            folder: { type: ["string", "null"], description: "The id of the folder or shared drive to move it into, or null for the top." },
            starred: { type: "boolean", description: "Whether it is starred." },
          },
        },
        output: fileEntrySchema,
      }, async (input, context) => {
        const { id, name, folder, starred } = input;
        const patch: FilePatch = {};
        if (name !== undefined) patch.name = named(name);
        if (folder !== undefined) patch.parentId = folder;
        if (starred !== undefined) patch.starred = starred || undefined;
        const caller = callerOf(context);
        // What the move gives, as the decision on it saw it, is what it gives inside its file transaction, or it does
        // nothing (issue #479): a confirmed move what was confirmed, and an agent's move that needed no share act
        // nobody. Whoever is given the folder after the move is shared with by whoever gives it, not by this move.
        const confirmed = confirmedActOf(context);
        const decided = folder === undefined ? undefined : confirmed ? confirmed.bound?.gains
          : agentCall(context) ? boundGains(await gained(context, id, folder)) : undefined;
        const hold = decided !== undefined && (confirmed || (Array.isArray(decided) && decided.length === 0))
          ? async (store: FilesRepository, parentId: string | null) => {
            const now = await gainedOf(caller, id, parentId, store);
            if (JSON.stringify(boundGains(now)) !== JSON.stringify(decided)) throw new MoveGivesOtherwise(now);
          } : undefined;
        try {
          const checkMark = confirmed && starOnly(input) ? async (store: FilesRepository) => holdToConfirmed(context, await starAct(input, caller, store)) : undefined;
          return described(await change(caller, id, patch, hold, checkMark));
        } catch (error) {
          if (!(error instanceof MoveGivesOtherwise)) throw error;
          // Decided as a move that shares with nobody, it is now another act: the call made again is decided as that.
          if (!confirmed) throw new WorkspaceError("conflict", "The folder came to give the file to more people while it was being moved, which shares it. Make the call again.", { retryable: true });
          const file = await allowed(caller, id, "read");
          const into = folder ? await allowed(caller, folder, "read") : null;
          throw new ConfirmedActChanged(await updateAct(input, context.workspace, file, into, error.gains));
        }
      }), resolvedUpdate)),
      capability<{ id: string }>({
        ...command, id: "drive.file.trash", idempotent: true,
        acts: [{ act: "trash", resource: "drive.file", target: "id" }],
        description: "Moves a file or a folder with everything in it to Trash. It stays there until a person deletes it for good, and drive.file.restore brings it back.",
        input: { type: "object", required: ["id"], properties: { id } },
        output: fileEntrySchema,
      }, async ({ id }, context) => described(await change(callerOf(context), id, { trashedAt: Date.now() }))),
      capability<{ id: string }>({
        ...command, id: "drive.file.restore", idempotent: true,
        acts: [{ act: "restore", resource: "drive.file", target: "id" }],
        description: "Brings a file or folder back from Trash, to where it was. If its folder is still in Trash it comes back at the top.",
        input: { type: "object", required: ["id"], properties: { id: { type: "string", description: "The id of the file or folder in Trash." } } },
        output: fileEntrySchema,
      }, async ({ id }, context) => described(await change(callerOf(context), id, { trashedAt: undefined }))),
      capability<{ id: string; name?: string; expectedKind?: string }>({
        ...command, id: "drive.file.copy", idempotent: false,
        acts: [{ act: "copy", resource: "drive.file", target: "id", undo: "drive.file.trash" }],
        description: "Makes a copy of a file, with its content, next to the original. Folders cannot be copied. Answers with the copy's entry.",
        input: {
          type: "object", required: ["id"],
          properties: {
            id: { type: "string", description: "The id of the file to copy." },
            expectedKind: { type: "string", description: "When given, the source must still have this kind when the copy is committed." },
            name: { type: "string", description: "The copy's name. Left out, it is \"Copy of\" and the original's name." },
          },
        },
        output: fileEntrySchema,
      }, async ({ id, name, expectedKind }, context) => {
        const caller = callerOf(context);
        const source = await allowed(caller, id, "duplicate");
        const made = await derive(caller, source.id,
          (all, copyId) => {
            if (expectedKind !== undefined && all.find(file => file.id === source.id)?.kind !== expectedKind) {
              throw new WorkspaceError("conflict", "The source file kind changed. Read it before copying.");
            }
            return planCopy(all, source.id, copyId, name === undefined ? `Copy of ${source.name}` : named(name), Date.now());
          });
        return described((await enrichSingleViewWithDisclosure(caller.workspace, await access.view(caller, made.id)))!);
      }),
    ];
    capabilities.push(...uploadCapabilities(uploads, repository));
    capabilities.push(...partCapabilities(parts, repository, blobs, taken));
    const fromImage: Capability<{ id: string; source: string }> = {
      definition: {
        ...command, id: "drive.file.part.fromimage", idempotent: true,
        acts: [{ act: "export", resource: "drive.file", target: "source" }, { act: "edit", resource: "drive.file", target: "id" }],
        description: "Copies an uploaded picture or an image editor file's rendered result into the destination file as a picture part. The caller must be able to export the source and edit the destination.",
        input: { type: "object", additionalProperties: false, required: ["id", "source"], properties: { id, source: id } },
        output: copiedPartSchema,
      },
      availability: () => repository.readOnly ? readOnly : { state: "ready" },
      authorizeResult: (input, context) => parts.readable(callerOf(context), input.id),
      run: async ({ id, source }, context, signal) => {
        const caller = callerOf(context);
        const entry = await docsPort.find(caller, source);
        if (entry?.kind === "image") {
          const renderer = services.find(IMAGE_RESULT);
          if (!renderer) throw new WorkspaceError("not_configured", "The image renderer is unavailable.");
          const bytes = await renderer.png(context, source, signal);
          return partOf((await parts.put(caller, id, { bytes, size: bytes.length, mediaType: "image/png" })).part);
        }
        const picture = await docsPort.bytes?.(caller, source);
        if (!picture) throw new WorkspaceError("not_found", "The source image is unavailable.");
        if (!picture.type.startsWith("image/")) throw new WorkspaceError("invalid_input", "Choose a Drive image.");
        return partOf((await parts.put(caller, id, { bytes: await blobs.read(picture.key), size: picture.size, mediaType: picture.type })).part);
      },
    };
    capabilities.push(fromImage as Capability);
    // Where a file was sent, and who cannot open files before they are sent (OD3).
    capabilities.push(...sendingCapabilities({ repository, access, authorization, memberships, directory: () => services.find(ADDRESS_BOOK_DIRECTORY),
      grantAllows }));
    capabilities.push(...spaceCapabilities(space, repository));
    capabilities.push(driveStorageSummaryCap(storageQuota, repository));
    capabilities.push(...sharedDriveGovernanceCapabilities({ repository, configuration, storageQuota }));
    // Batch cross-drive / folder move capability (BP32; DRV-BP-005).
    capabilities.push({
      definition: {
        ...command,
        id: "drive.file.move.batch",
        idempotent: true,
        audited: true,
        acts: [{ act: "move", resource: "drive.file" }],
        description: "Moves up to 100 files or folders into a destination folder or shared drive, enforcing permissions, personal-to-shared-drive policies, active legal holds, shared-drive storage quotas and hard item/depth limits on every item.",
        input: {
          type: "object",
          required: ["ids", "folder"],
          additionalProperties: false,
          properties: {
            ids: { type: "array", minItems: 1, maxItems: MAX_BATCH_MOVE_ITEMS, uniqueItems: true, items: { type: "string", minLength: 1 } },
            folder: { type: ["string", "null"], description: "Destination folder or shared drive id, or null for My files root." },
          },
        },
        output: {
          type: "object",
          required: ["moved", "failed"],
          additionalProperties: false,
          properties: {
            moved: { type: "array", items: fileEntrySchema },
            failed: {
              type: "array",
              items: {
                type: "object",
                required: ["id", "code", "message"],
                additionalProperties: false,
                properties: { id: { type: "string" }, code: { type: "string" }, message: { type: "string" } },
              },
            },
          },
        },
      },
      availability: () => repository.readOnly ? readOnly : { state: "ready" },
      async run(input: DriveBatchMoveInput, context: ExecutionContext): Promise<DriveBatchMoveResult> {
        const caller = callerOf(context);
        const moved: FileView[] = [];
        const failed: DriveBatchMoveResult["failed"] = [];
        for (const itemId of input.ids) {
          try {
            const updated = await change(caller, itemId, { parentId: input.folder });
            moved.push(described(updated) as FileView);
          } catch (error) {
            failed.push({
              id: itemId,
              code: isWorkspaceError(error) ? error.code : "conflict",
              message: error instanceof Error ? error.message : "Could not move item.",
            });
          }
        }
        return { moved, failed };
      },
    } as unknown as Capability);
    // Drive AI: PDF reading, PDF Q&A/summary, spoken PDF summary, and preview-before-apply AI organization (BP32).
    capabilities.push(...driveAiCapabilities({
      repository,
      access,
      blobs,
      announce,
      models,
      pdfPassages: () => services.find(PDF_PASSAGES),
      saveAudioFile: async (caller, sourceId, name, parentId, mediaType, bytes) => {
        const made = await docsPort.upload(caller, sourceId, { name, parentId, mediaType }, bytes, {
          previous: async () => undefined,
          created: async () => {},
        });
        const view = await access.view(caller, made.id);
        return described(view ?? (made as FileView)) as FileView;
      },
      createFolder: (caller, name, parentId) => create(caller, { id: randomUUID(), kind: "folder", name: named(name), parentId }),
      moveFile: async (caller, id, parentId) => described(await change(caller, id, { parentId })) as FileView,
      allowPersonalToSharedDrive,
      taken,
      assertUnlocked: approvals.assertUnlocked,
    }));
    // Effective document creation policy (DOCM-001) and organization classification labels (DOCM-002).
    capabilities.push(capability({
      ...query,
      id: "drive.policy.creation.get",
      acts: [{ act: "reach", resource: "drive.file" }],
      description: "Reads the effective file and document creation policy for the caller in their organization and groups: whether creating and uploading new files is enabled, which file kinds are allowed, whether shared drive creation is allowed, and the refusal reason for each disallowed kind.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: {
        type: "object",
        required: ["allowFileCreation", "allowedKinds", "allowSharedDriveCreation", "disabledKinds"],
        properties: {
          allowFileCreation: { type: "boolean" },
          allowedKinds: { type: "array", items: { type: "string" } },
          allowSharedDriveCreation: { type: "boolean" },
          reason: { type: "string" },
          disabledKinds: { type: "object", additionalProperties: { type: "string" } },
        },
      },
    }, (_input, context) => creationPolicyOf(callerOf(context))));
    capabilities.push(...labelCapabilities({ repository, access, announce, assertUnlocked: approvals.assertUnlocked }));
    // Version-bound file approvals, locking and audited unlock (BP55 Step 1).
    capabilities.push(...approvals.capabilities);
    // A move proved against what its source held (ENT-004).
    capabilities.push(moveVerification({ repository, access, blobs }).capability as Capability);
    // What a person changed, kept beside the file when a save was refused or kept failing (ENT-001, ENT-002).
    capabilities.push(...draftsOf({ repository, putNewFile, access, announce, allowed, besides, taken, checkCreation, checkQuota, blobs, release }).capabilities);
    capabilities.push(...sources.capabilities({ repository, access, announce }));
    const requests = services.find(REQUESTS);
    if (authorization) {
      capabilities.push(...links.capabilities, ...accessCapabilities(authorization, {
        addressBook: () => services.find(ADDRESS_BOOK),
        directory: () => services.find(ADDRESS_BOOK_DIRECTORY),
      }), ...adminFileCapabilities({
        repository, authorization, announce, audit, handovers: handing,
        nameOf: async (workspace, userId) => (await memberships?.people(workspace, [userId]).catch(() => []))?.[0]?.name ?? userId,
        isMember: async (workspace, userId) => !memberships || (await memberships.of(userId)).some((entry) => entry.id === workspace),
      }));
      // Asking for access one does not have, routed and answered by Drive's own rules (AGP-033, Wave 4B).
      if (requests) {
        capabilities.push(...driveAccessRequests({
          repository,
          authorization,
          requests,
          memberships,
          announce,
          get trustedDomains() { return services.find(TRUSTED_DOMAINS); },
        }));
      }
    }
    if (requests) {
      capabilities.push(...drivePublishCapabilities({
        repository,
        access,
        requests,
        announce,
        blobs,
        release,
        memberships,
      }));
    }
    // Organization data export (Takeout; BP18, ADP-050): exports Drive catalog, shared drives and file contents.
    const MAX_EXPORT_FILE_BYTES = 50 * 1024 * 1024;
    services.find(DATA_EXPORTERS)?.register({
      id: "drive",
      name: "Drive",
      description: "Drive catalog metadata, shared drives with memberships, Office document snapshots, uploaded files and the parts files own.",
      moduleId: "files",
      async export(request, writer) {
        const userFilter = request.users ? new Set(request.users) : undefined;
        const allFiles = await repository.catalog(request.workspace);
        const exportedFiles = allFiles.filter((file) => !userFilter || userFilter.has(file.owner));
        // Which files own parts at all, in one question, so that the many that own none are not asked one by one.
        const withParts = await repository.partSizes(request.workspace);
        const catalogRows = [];
        for (const file of exportedFiles) {
          if (request.signal?.aborted) throw new WorkspaceError("conflict", "Export was cancelled.");
          let contentPath: string | undefined;
          let contentSkipped: string | undefined;
          if (file.kind !== "folder" && file.kind !== "project") {
            const content = await repository.content(request.workspace, file.id);
            const safeName = sanitizeExportPathSegment(file.name, file.kind);
            if (content?.kind === "snapshot" && typeof content.body === "string") {
              const rel = `files/${file.id}-${safeName}.json`;
              writer.add(rel, content.body, "application/json");
              contentPath = `drive/${rel}`;
            } else if (content?.kind === "bytes") {
              const key = blobOf(file.id, content);
              const info = key ? await blobs.stat(key) : undefined;
              if (key && info && info.size <= MAX_EXPORT_FILE_BYTES) {
                const stream = await blobs.read(key);
                const chunks: Buffer[] = [];
                let readBytes = 0;
                for await (const chunk of stream) {
                  if (request.signal?.aborted) {
                    stream.destroy();
                    throw new WorkspaceError("conflict", "Export was cancelled.");
                  }
                  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
                  readBytes += buf.length;
                  if (readBytes > MAX_EXPORT_FILE_BYTES) {
                    stream.destroy();
                    throw new WorkspaceError("invalid_input", `File "${file.name}" exceeds single-file export limit (${MAX_EXPORT_FILE_BYTES} bytes).`);
                  }
                  chunks.push(buf);
                }
                const rel = `files/${file.id}-${safeName}`;
                writer.add(rel, Buffer.concat(chunks), content.mediaType ?? file.mediaType ?? "application/octet-stream");
                contentPath = `drive/${rel}`;
              } else if (info) {
                contentSkipped = `File exceeds single-file export limit (${MAX_EXPORT_FILE_BYTES} bytes).`;
              }
            }
          }
          // The parts a file owns leave with it (OD1): each under the file's id and its own name, held to the same limit.
          const exportedParts: (ReturnType<typeof partOf> & { path?: string; skipped?: string })[] = [];
          for (const part of withParts[file.id] !== undefined ? await repository.parts(request.workspace, file.id) : []) {
            if (request.signal?.aborted) throw new WorkspaceError("conflict", "Export was cancelled.");
            if (part.size > MAX_EXPORT_FILE_BYTES) {
              exportedParts.push({ ...partOf(part), skipped: `Part exceeds single-file export limit (${MAX_EXPORT_FILE_BYTES} bytes).` });
              continue;
            }
            const buf = await streamToBuffer(await blobs.read(part.blob)).catch(() => undefined);
            if (!buf) { exportedParts.push({ ...partOf(part), skipped: "The part's bytes are unavailable." }); continue; }
            const rel = `parts/${file.id}/${part.name}`;
            writer.add(rel, buf, part.mediaType);
            exportedParts.push({ ...partOf(part), path: `drive/${rel}` });
          }
          catalogRows.push({
            id: file.id, name: file.name, kind: file.kind, owner: file.owner, parentId: file.parentId,
            createdAt: file.createdAt, modifiedAt: file.modifiedAt,
            ...(file.savedAt !== undefined ? { savedAt: file.savedAt } : {}),
            ...(file.trashedAt !== undefined ? { trashedAt: file.trashedAt } : {}),
            ...(file.mediaType ? { mediaType: file.mediaType } : {}),
            ...(file.size !== undefined ? { size: file.size } : {}),
            ...(contentPath ? { contentPath } : {}),
            ...(contentSkipped ? { contentSkipped } : {}),
            ...(exportedParts.length ? { parts: exportedParts } : {}),
          });
        }
        writer.addJson("catalog.json", { workspace: request.workspace, count: catalogRows.length, files: catalogRows });

        const drives = await repository.teamDrives(request.workspace, "");
        const sharedDrives = await Promise.all(drives.map(async (drive) => {
          const members = await repository.teamDriveMembers(request.workspace, drive.id);
          return {
            id: drive.id, name: drive.name,
            ...(drive.trashedAt !== undefined ? { trashedAt: drive.trashedAt } : {}),
            settings: drive.settings,
            members: members.map((entry) => ({ userId: entry.userId, name: entry.name, role: entry.role })),
          };
        }));
        const filteredDrives = userFilter
          ? sharedDrives.filter((drive) => drive.members.some((entry) => userFilter.has(entry.userId)))
          : sharedDrives;
        writer.addJson("shared-drives.json", { workspace: request.workspace, count: filteredDrives.length, sharedDrives: filteredDrives });
      },
    });
    return {
      status: (): ModuleStatus["files"] => ({ ready: true }), capabilities,
      async close() {
        clearInterval(sweeping);
        clearTimeout(firstSweep);
      },
    };
  },
};


// The legacy files module keeps its setting and event names. Drive owns the W15 namespace and uses
// the same project creation port, so existing files-only deployments can keep their module selection.
export const teamDrives: ServerModule = {
  manifest: {
    id: "drive", version: "0.1.0", platform: 1, essential: true,
    requires: [FILES_REPOSITORY, CREATE_TEAM_DRIVE, AUTHORIZATION], optional: [EVENTS, MEMBERSHIPS, TRUSTED_DOMAINS, SERVICE_ACCOUNTS, SERVER_SKILLS, CONFIGURATION, REQUESTS],
    configuration: translateSettings(driveApprovalSettings, { "zh-CN": driveSettingsZhCN }),
    events: [...Object.values(teamDriveEvents), ...Object.values(teamDriveGovernanceEvents), ...Object.values(driveLabelEvents), ...Object.values(driveAiEvents), ...Object.values(driveApprovalEvents)],
    models: [...driveModelUses],
    aiFeatures: translateFeatures(driveModelFeatures, { "zh-CN": featuresZhCN }),
    attentionKinds: [
      {
        id: "drive.approval.pending",
        defaultLevel: "P1",
        decision: true,
        defaultActions: ["drive.approval.decide"],
        p0Criteria: "Document approval due today blocking an external or compliance release.",
        description: "A version-bound Drive file approval waiting for review.",
      },
      {
        id: "drive.file.shared",
        defaultLevel: "P3",
        decision: false,
        p0Criteria: "Never P0; informational sharing notice.",
        description: "Notice that a Drive file or folder was shared with the caller.",
      },
    ],
    privileges: [
      {
        id: "drive.sharing.manage",
        name: "Drive sharing, approvals & file governance",
        description: "Searches organization files, manages Drive sharing and file approval policies and access grants, transfers file ownership, and ensures starter files.",
        acts: ["read", "reach", "share", "revoke", "manage_access", "transfer_ownership", "create", "edit", "approve", "cancel"],
        resourceKinds: ["drive.file", "drive.approval", "organization.member"],
        settingPrefixes: ["files.", "drive.", "authorization."],
        departmentScopable: false,
      },
      {
        id: "drive.drives.manage",
        name: "Shared drives administration",
        description: "Lists and manages shared drives, shared drive memberships, roles, and access settings.",
        acts: ["read", "reach", "add_member", "remove_member", "change_role", "manage_access"],
        resourceKinds: ["drive.drive"],
        departmentScopable: false,
      },
      {
        id: "drive.labels.manage",
        name: "Drive classification labels",
        description: "Creates, edits, and archives Drive classification and sensitivity label definitions.",
        acts: ["create", "edit", "delete"],
        resourceKinds: ["drive.label"],
        departmentScopable: false,
      },
    ],
    resourceRoles: [
      {
        resourceKind: "drive.drive",
        label: "Shared Drive",
        roles: [
          { role: "viewer", coreRole: "viewer", description: "Reads files and folders in the Shared Drive." },
          { role: "commenter", coreRole: "commenter", description: "Reads and comments on files in the Shared Drive." },
          { role: "editor", coreRole: "editor", description: "Creates, edits, and organizes files in the Shared Drive." },
          { role: "manager", coreRole: "manager", description: "Manages Shared Drive members, settings, moves, and deletion." },
        ],
      },
      {
        resourceKind: "drive.folder",
        label: "Drive folder",
        roles: [
          { role: "viewer", coreRole: "viewer" },
          { role: "commenter", coreRole: "commenter" },
          { role: "editor", coreRole: "editor" },
          { role: "manager", coreRole: "manager" },
        ],
      },
      {
        resourceKind: "drive.file",
        label: "Drive file / Office document",
        roles: [
          { role: "viewer", coreRole: "viewer", description: "Opens and reads the file." },
          { role: "commenter", coreRole: "commenter", description: "Reads and comments on the file." },
          { role: "editor", coreRole: "editor", description: "Edits file content and history." },
          { role: "manager", coreRole: "manager", description: "Manages file access, sharing, moves, trash, and deletion." },
        ],
        notes: "Smart-table record and field permissions restrict editing only; read access is governed by the file grant.",
      },
      { resourceKind: "drive.draft", label: "Drive draft", roles: [{ role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "drive.source", label: "External Drive source", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "drive.upload", label: "Resumable Drive upload", roles: [{ role: "editor", coreRole: "editor" }] },
      { resourceKind: "drive.label", label: "Classification label", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "drive.approval", label: "Drive file approval", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "commenter", coreRole: "commenter" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "drive.storage", label: "Drive storage summary", roles: [{ role: "viewer", coreRole: "viewer" }] },
    ],
  },
  start(_context, services) {
    // Its runbooks for administrators' agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
    services.find(SERVER_SKILLS)?.add("drive", new URL("../skills/", import.meta.url));
    const events = services.find(EVENTS);
    const configuration = services.find(CONFIGURATION);
    return {
      capabilities: teamDriveCapabilities({
        repository: services.get(FILES_REPOSITORY),
        create: services.get(CREATE_TEAM_DRIVE),
        memberships: services.find(MEMBERSHIPS),
        serviceAccounts: services.find(SERVICE_ACCOUNTS),
        trustedDomains: services.find(TRUSTED_DOMAINS),
        requests: services.find(REQUESTS),
        maxMembers: async (workspace) => (await readSharedDriveLimits(configuration, workspace)).maxMembers,
        announce: async (caller, type, data, subject) => {
          if (events && caller.context) await events.publish(caller.context, type, data, { subject });
        },
      }),
    };
  },
};
