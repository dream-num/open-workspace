import type { ContentKind } from "@open-workspace/core/api";
import type { LabelDefinition, LabelFieldValue } from "@open-workspace/core/document-management";
import type { DriveOrganizePlan } from "@open-workspace/core/drive-ai";
import type {
  FileApprovalHistoryKind, FileApprovalMemberDecision, FileApprovalMode, FileApprovalStatus,
  FileApprovalStepDecision, FileApprovalTargetKind, FileLockReason,
} from "@open-workspace/core/drive-approvals";
import type { DrivePublishStatus, DrivePublishSubmission, TeamDrive, TeamDriveGovernance, TeamDriveMember } from "@open-workspace/core/team-drives";
import type { DraftReason, WorkspaceFile } from "@open-workspace/core/files";
import { token } from "@open-workspace/server-core/module";
import type { PendingState } from "@open-workspace/server-core/storage";

/*
 * What the files module asks of a database. The module's rules and routes use only this; the SQL that answers
 * it lives with each database (platform/database/src/sqlite/files.ts), so another database is another implementation of
 * this interface and nothing else changes. Every answer is a promise: SQLite could answer at once, and a
 * database across a network cannot.
 */

/**
 * What is stored for a file's content. A snapshot is kept as text. Bytes are kept in the deployment's store of bytes
 * (`BlobStorage`), under `blob`, with their size and SHA-256 as they were counted on arrival (DRV-03, DRV-09); content
 * stored before N1 names no key, and its bytes are under the file's id.
 */
export interface StoredContent { kind: ContentKind; body?: string; mediaType?: string; blob?: string; size?: number; sha256?: string }

/**
 * A part of a file as it is stored (OD1, decision 0093): named bytes the file owns beside its content. The bytes are
 * in the store of bytes under `blob`, a key of this part's alone; the name is one in its file and is written once.
 */
export interface StoredFilePart {
  fileId: string;
  name: string;
  sha256: string;
  size: number;
  mediaType: string;
  fileName?: string;
  blob: string;
  createdBy: string;
  createdAt: number;
  /** Since when no kept version of the file's content names it (OD2); absent on a part in use or never judged. */
  unusedSince?: number;
}

/**
 * What a file's content has declared of the parts it uses (OD2): one per file whose content ever said so. The names
 * themselves are `partUses`. A file without one has never declared, and none of its parts is ever removed for being
 * unused.
 */
export interface StoredPartDeclaration {
  fileId: string;
  /**
   * The content revision the latest declaration was made for. The file's content may have been saved since without
   * one; -1 when content was written since without moving the revision (`UNKNOWN_REVISION`, unused-parts.ts).
   */
  revision: number;
  /** The oldest content revision whose names are still kept: `revision` itself when no earlier version is kept. */
  keptFrom: number;
  /** Whether the module that owns the content keeps earlier versions it can restore, as it said with its last save. */
  keepsVersions: boolean;
  declaredBy: string;
  declaredAt: number;
}

/** A name a kept version of a file's content uses, with the latest declared revision that names it (OD2). */
export interface StoredPartUse { name: string; revision: number }

/** One app's place a file was sent in, by one person, as it is stored (OD3). */
export interface StoredSentPlace {
  fileId: string;
  app: string;
  place: string;
  /** The type of resource the place is to the authorization service, which says who may read the record. */
  resource: string;
  name?: string;
  by: string;
  firstAt: number;
  lastAt: number;
  times: number;
}

/** An entry of an organization's catalog with whose it is. */
export type OwnedFile = WorkspaceFile & { owner: string; ownerName?: string };

/** One person's own marks on a file, which nobody else sees (W5). */
export interface FileMark { starred?: boolean; openedAt?: number }

/** The Drive's policy and the queried user's membership, including an explicit removal. */
export type StoredTeamDrive = Omit<TeamDrive, "members"> & { trashedAt?: number; removed: boolean };

/** The entry a resumable upload makes once its bytes are verified (K4). */
/** A positive provenance mark is private to the upload session. A program's writer permanently clears it. */
export interface UploadEntry { personalUpload?: true; kind: string; name: string; parentId: string | null; mediaType?: string; importName?: string; preview?: string }

/**
 * A resumable upload (K4): one caller's, in one organization, until it expires. `pending` is what the store of bytes
 * recorded of the object being written; `received` is the offset last acknowledged. A writer holds the upload while it
 * writes (`writer`, until `writingUntil`), so that two requests never append to it at once.
 */
export interface StoredUpload {
  id: string;
  workspace: string;
  owner: string;
  /** The file it makes, under this id, or whose bytes it replaces. */
  fileId: string;
  /** For a new file: the entry to make. Absent when the upload replaces the bytes of `fileId`. */
  entry?: UploadEntry;
  size: number;
  sha256: string;
  received: number;
  pending: PendingState;
  createdAt: number;
  expiresAt: number;
  writer?: string;
  writingUntil?: number;
  /** When its bytes became the file's, once. */
  finishedAt?: number;
}

/**
 * A person's draft of a file (EN1; ENT-001, ENT-002): what they changed when a save was refused or kept failing, kept
 * beside the file for them alone. One per person and file; a newer one replaces it. It goes with the file.
 */
export interface StoredDraft {
  fileId: string;
  owner: string;
  /** The editor's content as JSON text. */
  body: string;
  preview: string;
  reason: DraftReason;
  /** The revision of the file's content the changes were made from, when the editor knew it. */
  base?: number;
  keptAt: number;
}

export interface FirstDayPair { guide: string; checklist: string }

/** A classification label attached to a Drive file (BP30, DOCM-002). */
export interface StoredFileLabel {
  fileId: string;
  labelId: string;
  values: Record<string, LabelFieldValue>;
  updatedAt: number;
  updatedBy: string;
}

/** A pending or applied AI Drive organization preview plan (BP32, DRV-BP-003). */
export interface StoredOrganizePlan {
  id: string;
  userId: string;
  status: "pending" | "applied" | "cancelled";
  plan: DriveOrganizePlan;
  createdAt: number;
  expiresAt: number;
  appliedAt?: number;
}

/** One recorded version of a Drive file (BP55 Step 1). */
export interface StoredFileVersion {
  id: string;
  fileId: string;
  versionNumber: number;
  contentRevision: number;
  contentHash?: string;
  size?: number;
  createdBy: string;
  createdAt: number;
  note?: string;
}

/** Per-file approval/manual lock state and most recent audited unlock metadata (BP55 Step 1). */
export interface StoredFileLock {
  fileId: string;
  locked: boolean;
  lockedBy?: string;
  lockedAt?: number;
  lockReason?: FileLockReason;
  lockedForApprovalId?: string;
  note?: string;
  unlockedBy?: string;
  unlockedAt?: number;
  unlockReason?: string;
}

/** One file approval request stored in the database (BP55 Step 1). */
export interface StoredFileApproval {
  id: string;
  fileId: string;
  status: FileApprovalStatus;
  mode: FileApprovalMode;
  versionNumber: number;
  versionId: string;
  contentRevision: number;
  contentHash?: string;
  requestedBy: string;
  message?: string;
  dueAt?: number;
  lockOnRequest: boolean;
  requestId?: string;
  resetCount: number;
  approvalSummary?: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

/** One approver step of a file approval request (BP55 Step 1). */
export interface StoredFileApprovalStep {
  id: string;
  approvalId: string;
  stepOrder: number;
  targetKind: FileApprovalTargetKind;
  targetId?: string;
  targetLabel?: string;
  requireAll: boolean;
  resolvedUserIds: string[];
  decision: FileApprovalStepDecision;
  comment?: string;
  decidedBy?: string;
  decidedAt?: number;
  requestId?: string;
  memberDecisions: FileApprovalMemberDecision[];
}

/** One immutable audit history record for a Drive file approval or lock event (BP55 Step 1). */
export interface StoredFileApprovalHistory {
  id: string;
  approvalId?: string;
  fileId: string;
  versionNumber: number;
  eventKind: FileApprovalHistoryKind;
  actorId: string;
  detail?: Record<string, unknown>;
  createdAt: number;
}

export interface FilesRepository {
  firstDayOwners(workspace: string, after: string, limit: number): Promise<string[]>;
  firstDayWithdrawn(workspace: string, user: string): Promise<boolean>;
  withdrawFirstDay(workspace: string, user: string): Promise<void>;
  minutesDocument(workspace: string, user: string, summary: string, revision: number): Promise<string | undefined>;
  rememberMinutesDocument(workspace: string, user: string, summary: string, revision: number, file: string): Promise<void>;
  firstDayPair(workspace: string, user: string): Promise<FirstDayPair | undefined>;
  /** The first pair for this person wins. File deletion does not release its ids for adoption. */
  claimFirstDayPair(workspace: string, user: string, pair: FirstDayPair): Promise<boolean>;
  /** Registers a newly created project and appoints its first manager in the same transaction. */
  createTeamDrive(workspace: string, id: string, creator: string): Promise<void>;
  /** Each Drive of the organization, with the queried user's role and removal state. */
  teamDrives(workspace: string, user: string): Promise<StoredTeamDrive[]>;
  teamDriveMembers(workspace: string, id: string): Promise<TeamDriveMember[]>;
  /** A removed member is kept without a role, so inherited grants cannot silently let them back in. */
  putTeamDriveMember(workspace: string, id: string, user: string, role: TeamDriveMember["role"] | null): Promise<void>;
  /** Advances the version only if the caller used the current settings. */
  putTeamDriveSettings(workspace: string, drive: Pick<TeamDrive, "id" | "settings" | "locks" | "settingsVersion">): Promise<boolean>;
  /** Updates a shared drive's governance policy when `expectedVersion` matches `settings_version`, advancing the version. */
  putTeamDriveGovernance(workspace: string, driveId: string, governance: TeamDriveGovernance, expectedVersion: number): Promise<boolean>;
  /** Looks up any file in the deployment by its globally unique id, returning its workspace and entry (for cross-organization access checks). */
  findFileWorkspace(fileId: string): Promise<{ workspace: string; file: OwnedFile } | undefined>;
  /** Controlled publishing submissions into governed shared drives (migration 701). */
  putPublishSubmission(submission: DrivePublishSubmission): Promise<void>;
  publishSubmission(workspace: string, id: string): Promise<DrivePublishSubmission | undefined>;
  publishSubmissionByRequest(workspace: string, requestId: string): Promise<DrivePublishSubmission | undefined>;
  publishSubmissions(
    workspace: string,
    filter?: { targetDriveId?: string; status?: DrivePublishStatus; submitterId?: string; limit?: number },
  ): Promise<DrivePublishSubmission[]>;
  updatePublishSubmission(
    workspace: string,
    id: string,
    patch: Partial<Pick<DrivePublishSubmission, "status" | "approvedCount" | "publishedFileId" | "decidedAt" | "updatedAt">>,
  ): Promise<DrivePublishSubmission | undefined>;
  /** One person's own files in one organization. */
  list(workspace: string, owner: string): Promise<WorkspaceFile[]>;
  /** Files with their owners. Supplying ids selects just those files and their ancestors in the organization. */
  catalog(workspace: string, ids?: string[]): Promise<OwnedFile[]>;
  /** Keyset page of source IDs for a background scan, without materializing file metadata or their owners. */
  catalogIds(workspace: string, after: string, limit: number): Promise<string[]>;
  /**
   * Adds an entry, as `owner`'s, or replaces the one with the same id in the organization, which keeps its owner.
   * Another organization's entry is never replaced. Stars and openings are not the entry's: they are marks.
   */
  put(workspace: string, owner: string, file: WorkspaceFile): Promise<void>;
  /** Hands a file of the organization to another owner (W13); answers whether the organization has the file. */
  setOwner(workspace: string, id: string, owner: string): Promise<boolean>;
  /** Which of these ids already name a file, in any organization. An id names one file in the whole deployment. */
  taken(ids: string[]): Promise<string[]>;
  /** Removes an organization's entries, what is stored of their content and everyone's marks on them. */
  remove(workspace: string, ids: string[]): Promise<void>;
  /** A person's marks on the files of an organization, by file. */
  marks(workspace: string, user: string): Promise<Record<string, FileMark>>;
  /** Sets what is given of a person's mark on a file, which must be the organization's. */
  putMark(workspace: string, user: string, file: string, mark: FileMark): Promise<void>;
  /** A file's content, when the file is the organization's. */
  content(workspace: string, id: string): Promise<StoredContent | undefined>;
  putContent(workspace: string, id: string, content: StoredContent): Promise<void>;
  /**
   * Which of these keys of the store of bytes a file's content or one of its parts names, in any organization: the
   * cleanup removes the others (DRV-09). A key without a dot is a file's id, which content stored before N1 names by
   * having no key.
   */
  referencedBlobs(keys: string[]): Promise<string[]>;
  /** The parts a file of the organization owns, the oldest first, then by name (OD1). */
  parts(workspace: string, fileId: string): Promise<StoredFilePart[]>;
  /** One part of a file of the organization, by its name. */
  part(workspace: string, fileId: string, name: string): Promise<StoredFilePart | undefined>;
  /**
   * Adds a part to a file of the organization, once: a name the file already has is left as it is. Answers whether
   * the part was added; a file of another organization, or none, takes no part. Parts go with their file (`remove`).
   */
  putPart(workspace: string, part: StoredFilePart): Promise<boolean>;
  /** How many parts a file owns and how many bytes they hold together. */
  partTotals(workspace: string, fileId: string): Promise<{ count: number; bytes: number }>;
  /** The bytes of each file's parts in the organization, by file, for the storage each file counts in (OD1, BP26). */
  partSizes(workspace: string): Promise<Record<string, number>>;
  /**
   * The folder a person keeps for uploads from an app's place (OD3, decision 0093): `place` is the place, or `""` for
   * the app's own folder the places' are in. Chat's folders made before OD3 are found here as the app `chat`.
   */
  uploadFolder(workspace: string, user: string, app: string, place: string): Promise<string | undefined>;
  /**
   * Keeps `folder` as that place's folder: when `previous` is undefined only if there is none yet, otherwise only if it
   * is still `previous`. Answers whether it was kept, so that of two calls at once one wins and the other reads it.
   */
  claimUploadFolder(workspace: string, user: string, app: string, place: string, folder: string, previous?: string): Promise<boolean>;
  /**
   * Records that `by` sent a file of the organization in an app's place at `at` (OD3): a new record the first time,
   * otherwise the place's name, the last time and one more time. A file of another organization, or none, records
   * nothing; answers whether it recorded. The records go with their file.
   */
  recordSent(workspace: string, fileId: string, sent: { app: string; place: string; resource: string; name?: string; by: string; at: number }): Promise<boolean>;
  /** Where a file of the organization was sent, the most recent first. */
  sentPlaces(workspace: string, fileId: string): Promise<StoredSentPlace[]>;
  /** What a file of the organization has declared of the parts its content uses, when it ever did (OD2). */
  partDeclaration(workspace: string, fileId: string): Promise<StoredPartDeclaration | undefined>;
  /** Keeps a file's declaration, replacing the one it had. A file of another organization, or none, keeps nothing. */
  putPartDeclaration(workspace: string, declaration: StoredPartDeclaration): Promise<void>;
  /** The names the kept versions of a file's content use, by name. */
  partUses(workspace: string, fileId: string): Promise<StoredPartUse[]>;
  /** Records that the version of `revision` uses these names: each is kept with the latest revision that names it. */
  usePartNames(workspace: string, fileId: string, revision: number, names: readonly string[]): Promise<void>;
  /** Forgets the names last used by a version saved before `before`: those versions are no longer kept. */
  releasePartUses(workspace: string, fileId: string, before: number): Promise<void>;
  /**
   * Brings the marks of a file's parts in line with what its kept versions name: a part some version names loses its
   * mark, and a part none names is marked as unused since `at` unless it is marked already. `again` marks since
   * `at` what is marked already: `true` every unused part, for when any could have been in use until now without
   * Drive knowing; a list of names those parts, for when their bytes were just handed in again.
   */
  markUnusedParts(workspace: string, fileId: string, at: number, again?: boolean | readonly string[]): Promise<void>;
  /**
   * Removes these parts of a file of the organization and answers the ones that were there. Their bytes are released
   * by the repository the module works with (blobs.ts, `releasing`).
   */
  removeParts(workspace: string, fileId: string, names: readonly string[]): Promise<StoredFilePart[]>;
  /** The organizations that have a part marked as unused, for the removal after the period of grace. */
  workspacesWithUnusedParts(): Promise<string[]>;
  /**
   * The files of the organization with a part marked as unused at or before `before` that can be judged now, at most
   * `limit`, by id after `after`: declared for their current content, not in Trash themselves, with no draft kept and
   * not locked. The removal asks all of it again, and what only it can ask (a folder in Trash, a legal hold).
   */
  filesWithUnusedParts(workspace: string, before: number, limit: number, after?: string): Promise<string[]>;
  /** Records a new resumable upload (K4). */
  putUpload(upload: StoredUpload): Promise<void>;
  /** An upload of the organization, finished or not, expired or not. */
  upload(workspace: string, id: string): Promise<StoredUpload | undefined>;
  /**
   * Holds an unfinished upload for `writer` until `until`: when nobody holds it, its holder's time ran out before `now`,
   * or `writer` already holds it, which renews it. Answers whether `writer` holds it.
   */
  claimUpload(workspace: string, id: string, writer: string, now: number, until: number, clearPersonalUpload?: boolean): Promise<boolean>;
  /** Records what `writer` kept and lets the upload go. Answers whether `writer` still held it. */
  recordUpload(workspace: string, id: string, writer: string, kept: { received: number; pending: PendingState }): Promise<boolean>;
  /** Marks the upload `writer` holds as finished at `at`, once. Answers whether it was. */
  finishUpload(workspace: string, id: string, writer: string, at: number): Promise<boolean>;
  removeUpload(workspace: string, id: string): Promise<void>;
  /** Uploads of every organization that expire before `now`, at most `limit` of them, the oldest first. */
  expiredUploads(now: number, limit: number): Promise<StoredUpload[]>;
  /** Keeps a person's draft of a file of the organization, replacing theirs of the same file; refuses another's file. */
  putDraft(workspace: string, draft: StoredDraft): Promise<void>;
  /** A person's draft of a file, when they have one. */
  draft(workspace: string, fileId: string, owner: string): Promise<StoredDraft | undefined>;
  /** A person's drafts in the organization, the newest first. */
  drafts(workspace: string, owner: string): Promise<StoredDraft[]>;
  /** Removes a person's draft of a file; answers whether there was one. */
  removeDraft(workspace: string, fileId: string, owner: string): Promise<boolean>;
  /** Whether anyone keeps a draft of a file of the organization: its content, which may name any of the file's parts (OD2). */
  draftKept(workspace: string, fileId: string): Promise<boolean>;
  /** Every person's draft of a file of the organization, the oldest first: what the file's content module reads the parts they use in (OD2). */
  fileDrafts(workspace: string, fileId: string): Promise<StoredDraft[]>;
  /** Organization classification label definitions (BP30, DOCM-002). */
  labelDefinitions(workspace: string, includeArchived?: boolean): Promise<LabelDefinition[]>;
  labelDefinition(workspace: string, id: string): Promise<LabelDefinition | undefined>;
  createLabelDefinition(workspace: string, definition: LabelDefinition): Promise<void>;
  updateLabelDefinition(workspace: string, definition: LabelDefinition, expectedVersion: number): Promise<boolean>;
  /** Classification labels attached to one file or all files in the organization. */
  fileLabels(workspace: string, fileId: string): Promise<StoredFileLabel[]>;
  allFileLabels(workspace: string): Promise<StoredFileLabel[]>;
  putFileLabel(workspace: string, record: StoredFileLabel): Promise<void>;
  removeFileLabel(workspace: string, fileId: string, labelId: string): Promise<boolean>;
  /** Exact byte size per file_id in file_contents (bytes size or UTF-8 snapshot length), for pooled storage accounting. */
  contentSizes(workspace: string): Promise<Record<string, number>>;
  /** Total count, total UTF-8 bytes and per-owner bytes of saved conflict/recovery drafts in the workspace. */
  draftSizes(workspace: string): Promise<{ count: number; totalBytes: number; byUser: Record<string, number> }>;
  /** AI Drive organization preview plans (BP32). */
  putOrganizePlan(workspace: string, plan: StoredOrganizePlan): Promise<void>;
  organizePlan(workspace: string, id: string): Promise<StoredOrganizePlan | undefined>;
  updateOrganizePlanStatus(
    workspace: string,
    id: string,
    userId: string,
    fromStatus: StoredOrganizePlan["status"],
    toStatus: StoredOrganizePlan["status"],
    now: number,
    appliedAt?: number,
  ): Promise<boolean>;
  /** Drive file versions, locks, approval requests, steps and immutable history (BP55 Step 1). */
  fileVersions(workspace: string, fileId: string): Promise<StoredFileVersion[]>;
  latestFileVersion(workspace: string, fileId: string): Promise<StoredFileVersion | undefined>;
  putFileVersion(workspace: string, version: StoredFileVersion): Promise<void>;
  fileLock(workspace: string, fileId: string): Promise<StoredFileLock | undefined>;
  allLockedFiles(workspace: string): Promise<StoredFileLock[]>;
  putFileLock(workspace: string, lock: StoredFileLock): Promise<void>;
  fileApprovals(workspace: string, filter?: { fileId?: string; status?: FileApprovalStatus; limit?: number }): Promise<StoredFileApproval[]>;
  fileApproval(workspace: string, id: string): Promise<StoredFileApproval | undefined>;
  putFileApproval(workspace: string, approval: StoredFileApproval): Promise<void>;
  fileApprovalSteps(workspace: string, approvalId: string): Promise<StoredFileApprovalStep[]>;
  allFileApprovalSteps(workspace: string, approvalIds: string[]): Promise<StoredFileApprovalStep[]>;
  putFileApprovalStep(workspace: string, step: StoredFileApprovalStep): Promise<void>;
  fileApprovalHistory(workspace: string, filter: { fileId?: string; approvalId?: string }): Promise<StoredFileApprovalHistory[]>;
  addFileApprovalHistory(workspace: string, entry: StoredFileApprovalHistory): Promise<void>;
  /**
   * Set by a store that only reads, such as an outside drive shared without write permission. What would
   * change it is then not offered: the capabilities that write say they are unsupported (AT-32).
   */
  readonly readOnly?: boolean;
  /**
   * Runs `change` so that either all of what it stores is kept or none of it. `change` reads and writes
   * through the repository it is handed, which works inside the transaction. The one outside does not.
   */
  /** Holds the catalog and also the source stores used by an authorized setup checklist. Only supported by transactional adapters. */
  /** The Drive write and Minutes, Transcription, Recording and identity reads share a bounded fence. */
  minutesDocumentTransaction?<T>(change: (store: FilesRepository) => Promise<T>): Promise<T>;
  checklistTransaction?<T>(change: (store: FilesRepository) => Promise<T>): Promise<T>;
  atomically<T>(change: (store: FilesRepository) => Promise<T>): Promise<T>;
}

/** The file catalog's store. The server entry binds the database layer's answer to it. */
export const FILES_REPOSITORY = token<FilesRepository>("drive.files-repository", "the store of the file catalog");
