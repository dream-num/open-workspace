/*
 * The file catalog: what a file is, and the rules for changing the catalog. The page keeps a catalog in the
 * browser when it has no server, and the workspace server keeps one in its database; both follow the rules
 * here, so a move that one refuses the other refuses too. The functions are pure: they are given the catalog
 * as it is and answer with the entry to store, or throw a `CatalogError` that says what is wrong.
 */
import type { FileCapabilities, Role } from "./access.ts";
import { fileAiDisclosureSummarySchema, type FileAiDisclosureSummary } from "./ai-disclosure.ts";
import type { FileLabelSummary } from "./document-management.ts";
import type { FileLockSummary } from "./drive-approvals.ts";
import type { EventDefinition } from "./event.ts";
import type { ResourceRef } from "./resource.ts";

/** The same reference identifies a file in its picker, permission checks and program interfaces. */
export const FILE_RESOURCE_TYPE = "drive.file";
export const fileRef = (workspace: string, id: string): ResourceRef => ({ workspace, type: FILE_RESOURCE_TYPE, id });

export const folderItemAdded = "files.folder.item.added";
export const folderItemEdited = "files.folder.item.edited";
export const isFolderItemEvent = (type: unknown) => type === folderItemAdded || type === folderItemEdited;

/** Only a person's own completed binary upload can serve as a first-hour source for their agent (SET-024). */
export const fileSavedEvent = {
  type: "files.file.saved", version: 1, resource: FILE_RESOURCE_TYPE,
  description: "A file's content was saved, by an editor, an upload or a program. revision is the content's new revision. personalUpload is present only when verified bytes of an ordinary upload were committed for a signed-in person acting directly.",
  data: {
    type: "object", required: ["id", "kind", "revision"],
    properties: { id: { type: "string" }, kind: { type: "string" }, revision: { type: "number" }, personalUpload: { const: true } },
    dependencies: { personalUpload: { properties: { kind: { const: "upload" } } } },
  },
} as const satisfies EventDefinition;

/**
 * What a file is. `folder`, `project` and `upload` belong to the catalog itself; every other kind is declared
 * by an installed app (platform/client-core/src/apps.ts), which is also what opens it. The server stores a kind as it is
 * given and does not need to know the apps.
 */
export type Kind = string;

/** SDK version shared by portable snapshots and Office conversion records. */
export const UNIVER_RELEASE = "1.7.0-insiders.20261213-e3d4541";

/** The portable Univer snapshot downloaded by the editor or shared as an explicitly authorized file copy. */
export function portableSnapshot(kind: string, name: string, data: unknown) {
  return JSON.stringify({ sdk: UNIVER_RELEASE, kind, name, data }, null, 2);
}

/** Folders and shared drives hold other files. No app opens them: a file list shows what is inside. */
export const containers = {
  folder: { label: "Folder", plural: "Folders", title: "Untitled folder", color: "#826429" },
  // The project kind is the catalog entry for a shared drive.
  project: { label: "Shared drive", plural: "Shared drives", title: "Untitled shared drive", color: "#5f6368" },
} as const;

/**
 * Where a mounted file is kept (architecture, section 9): the outside source a connector reaches, and the file there.
 * The source stays the authority on the file's identity, content and permissions; the entry is how the workspace
 * finds it again. Set when the file is mounted and never changed afterwards.
 */
export interface FileSource {
  /** The connector that reaches it, by its id: `nextcloud`. */
  provider: string;
  /** The file's id at the source, which renaming and moving there do not change. */
  id: string;
  /** Where the file was at the source when it was mounted. */
  path?: string;
}

export interface WorkspaceFile {
  id: string;
  name: string;
  kind: Kind;
  parentId: string | null;
  /** The shared drive that owns this entry, when it is in one. A shared drive root carries its own id. */
  driveId?: string;
  createdAt: number;
  modifiedAt: number;
  openedAt?: number;
  trashedAt?: number;
  starred?: boolean;
  templateId?: string;
  /** Text of the display watermark, for editors that support one. */
  watermark?: string;
  /**
   * The name of the Office or PDF file this file is converted from. While it is set, the stored content is
   * that file's bytes; the editor converts them the first time the file opens.
   */
  importName?: string;
  preview?: string;
  /** When the content was last saved. A cover is current while it was drawn from this save. */
  savedAt?: number;
  mediaType?: string;
  size?: number;
  /** Set for a file mounted from an outside source: its content and permissions are the source's, and it only reads here. */
  source?: FileSource;
  /**
   * Under a protected place (EN2, decision 0044): its content opens only in an approved browser, and lists show its
   * name without a preview or a cover.
   */
  protected?: boolean;
  /** Organization classification labels attached to this file (BP30, DOCM-002). */
  labels?: FileLabelSummary[];
  /** Present when the file is currently locked for or after approval (BP55 Step 1). */
  lock?: FileLockSummary;
  /** Present when the file carries AI-generated provenance or was detected with C2PA/GB 45438 metadata (BP65 Requirement W). */
  aiDisclosure?: FileAiDisclosureSummary;
}

/** The version of a file's content, for anything derived from it. Renaming or moving a file does not change it. */
export const contentRevision = (file: WorkspaceFile) => file.savedAt ?? file.createdAt;

export const isContainer = (kind: Kind) => Object.hasOwn(containers, kind);
/** A file an app makes and opens, as opposed to a container or the bytes someone uploaded. */
export const isDocument = (kind: Kind) => !isContainer(kind) && kind !== "upload";

export function ancestry(files: WorkspaceFile[], file: WorkspaceFile) {
  const parents: WorkspaceFile[] = [];
  const seen = new Set([file.id]);
  let parentId = file.parentId;
  while (parentId !== null && !seen.has(parentId)) {
    const parent = files.find((candidate) => candidate.id === parentId);
    if (!parent) break;
    parents.unshift(parent);
    seen.add(parent.id);
    parentId = parent.parentId;
  }
  return parents;
}

export function isTrashed(files: WorkspaceFile[], file: WorkspaceFile) {
  return Boolean(file.trashedAt || ancestry(files, file).some((parent) => parent.trashedAt));
}

/** Ids of every entry in `files` that is trashed directly or under a trashed ancestor, in O(N) time. */
export function trashedIds(files: readonly WorkspaceFile[]): Set<string> {
  const byId = new Map<string, WorkspaceFile>();
  for (const file of files) byId.set(file.id, file);
  const cache = new Map<string, boolean>();
  const trashed = new Set<string>();
  for (const file of files) {
    let result = cache.get(file.id);
    if (result === undefined) {
      if (file.trashedAt) {
        result = true;
        cache.set(file.id, true);
      } else {
        result = false;
        const seen = new Set([file.id]);
        let parentId = file.parentId;
        while (parentId !== null && !seen.has(parentId)) {
          const parent = byId.get(parentId);
          if (!parent) break;
          const known = cache.get(parent.id);
          if (known !== undefined) {
            result = known;
            break;
          }
          if (parent.trashedAt) {
            result = true;
            break;
          }
          seen.add(parent.id);
          parentId = parent.parentId;
        }
        for (const id of seen) cache.set(id, result);
      }
    }
    if (result) trashed.add(file.id);
  }
  return trashed;
}

/**
 * A file as a server shows it to one person (W5): their own star and opening, whose it is, their role and what
 * they may do with it. A workspace kept in the browser alone has no one else, and shows plain entries.
 */
export interface FileAccess {
  /** An enrolled first-day original that belongs to this caller in their personal Drive (SET-023). */
  firstDaySample?: true;
  owner: { id: string; name?: string; me: boolean };
  role: Role;
  capabilities: FileCapabilities;
  /** Reached through being shared rather than through a folder the person sees: it belongs under "Shared with me". */
  shared?: boolean;
}
export type FileView = WorkspaceFile & FileAccess;

/** A change the catalog refuses, in words for the person who asked for it. */
export class CatalogError extends Error {}

/** What a file is created from. `id` and `now` come from whoever stores the file. */
export interface NewFile {
  id: string;
  kind: Kind;
  parentId: string | null;
  name: string;
  templateId?: string;
  preview?: string;
  /** For an editor file made from an Office file: that file's name. Its bytes are the content until converted. */
  importName?: string;
  /** For an upload: what its bytes are. */
  mediaType?: string;
  size?: number;
}

/** The fields of a file that can be changed after it exists. */
export type FilePatch = Partial<Pick<WorkspaceFile,
  "name" | "parentId" | "starred" | "openedAt" | "trashedAt" | "watermark" | "kind" | "importName">>;

function requireFolder(files: WorkspaceFile[], parentId: string | null) {
  if (parentId === null) return;
  const folder = files.find((file) => file.id === parentId && isContainer(file.kind));
  if (!folder || isTrashed(files, folder)) throw new CatalogError("The destination folder is unavailable.");
}

export function planCreate(files: WorkspaceFile[], input: NewFile, now: number): WorkspaceFile {
  // Shared drives sit next to My files and cannot be nested.
  if (input.kind === "project" && input.parentId !== null) throw new CatalogError("A shared drive stays at the top level.");
  requireFolder(files, input.parentId);
  return {
    id: input.id, kind: input.kind, parentId: input.parentId, name: input.name,
    templateId: input.templateId, createdAt: now, modifiedAt: now,
    // Only an upload describes its bytes; an editor file holding bytes is waiting to be converted.
    ...(input.kind === "upload" ? { mediaType: input.mediaType, size: input.size } : { importName: input.importName }),
    preview: input.preview,
  };
}

export function planUpdate(files: WorkspaceFile[], id: string, patch: FilePatch, now: number): WorkspaceFile {
  const file = files.find((candidate) => candidate.id === id);
  if (!file) throw new CatalogError("The file is unavailable.");
  if ("parentId" in patch && patch.parentId !== undefined) {
    if (file.kind === "project" && patch.parentId !== null) throw new CatalogError("A shared drive stays at the top level.");
    requireFolder(files, patch.parentId);
    const destination = files.find((candidate) => candidate.id === patch.parentId);
    if (destination && (destination.id === id || ancestry(files, destination).some((parent) => parent.id === id))) {
      throw new CatalogError("A folder cannot be moved into itself.");
    }
  }
  // A file restored from a folder that is still in Trash comes back at the top, where it can be seen.
  if ("trashedAt" in patch && patch.trashedAt === undefined && ancestry(files, file).some((parent) => parent.trashedAt)) {
    patch = { ...patch, parentId: null };
  }
  return { ...file, ...patch, modifiedAt: patch.name || "parentId" in patch ? now : file.modifiedAt };
}

/** What an editor is told when it saves over content it never loaded. */
export const CHANGED_ELSEWHERE = "This file was changed somewhere else since it was opened here. Reload to see the changes. What was done here since then is not saved.";

/**
 * The entry of a file whose content was just saved. `base` is the revision of the content the save was made
 * from (`contentRevision`): when the file has moved on since, another editor or a program saved in between,
 * and saving over that would lose it without a word.
 */
export function planSave(files: WorkspaceFile[], id: string, preview: string, now: number, base?: number): WorkspaceFile {
  const file = files.find((entry) => entry.id === id);
  if (!file || isTrashed(files, file)) throw new CatalogError("The file is unavailable.");
  if (base !== undefined && base !== contentRevision(file)) throw new CatalogError(CHANGED_ELSEWHERE);
  // Two saves within one millisecond are still two revisions.
  const savedAt = Math.max(now, contentRevision(file) + 1);
  return { ...file, preview, modifiedAt: savedAt, savedAt };
}

/** The entry of a copy. Its content is the source's; an editor rewrites the unit ID inside when it opens it. */
export function planCopy(files: WorkspaceFile[], id: string, copyId: string, name: string, now: number): WorkspaceFile {
  const source = files.find((entry) => entry.id === id);
  if (!source || source.kind === "folder" || isTrashed(files, source)) throw new CatalogError("The file is unavailable.");
  // A copy is the workspace's own file, wherever the original is kept.
  return { ...source, id: copyId, name, createdAt: now, modifiedAt: now, openedAt: undefined, starred: false, source: undefined };
}

/**
 * The entry of an editor file made from an uploaded Office or PDF file. It appears next to the upload and holds
 * the upload's bytes until its editor converts them on first open. The upload itself stays as it is.
 */
export function planConversion(files: WorkspaceFile[], id: string, newId: string, kind: Kind, now: number): WorkspaceFile {
  const source = files.find((entry) => entry.id === id);
  if (!source || source.kind !== "upload" || isTrashed(files, source)) throw new CatalogError("The uploaded file is unavailable.");
  return {
    id: newId, kind, parentId: source.parentId, name: source.name.replace(/\.[^.]+$/, "") || source.name,
    importName: source.name, createdAt: now, modifiedAt: now,
  };
}

/** The files that go when one is deleted for good: the file, and everything inside it. */
export function planRemoval(files: WorkspaceFile[], id: string): string[] {
  const file = files.find((candidate) => candidate.id === id);
  if (!file?.trashedAt) throw new CatalogError("Move the file to Trash first.");
  return files.filter((candidate) => candidate.id === id || ancestry(files, candidate).some((parent) => parent.id === id))
    .map((candidate) => candidate.id);
}

/**
 * A file's entry as programs receive it, as a JSON Schema. The capabilities of Drive and Office answer with it;
 * `preview` comes only with a file that was just made from content.
 */
export const fileEntrySchema = {
  type: "object",
  description: "A file, folder or shared drive as Drive keeps it.",
  properties: {
    id: { type: "string", description: "The id the other capabilities take." },
    name: { type: "string" },
    kind: { type: "string", description: "folder, project (a shared drive), upload, or the kind of an app's file: sheet, doc, smartdoc, slide, base, board, pdf, flow." },
    parentId: { type: ["string", "null"], description: "The folder or shared drive it is in, or null at the top." },
    driveId: { type: "string", description: "The shared drive that owns the entry, when it is in one." },
    createdAt: { type: "number", description: "Milliseconds since 1970." },
    modifiedAt: { type: "number" },
    openedAt: { type: "number" },
    trashedAt: { type: "number", description: "Set while it is in Trash." },
    savedAt: { type: "number", description: "When its content was last saved." },
    starred: { type: "boolean" },
    templateId: { type: "string" },
    watermark: { type: "string" },
    importName: { type: "string", description: "The Office or PDF file it is converted from, until its editor has opened it." },
    mediaType: { type: "string" },
    size: { type: "number", description: "Bytes, for an upload." },
    source: {
      type: "object", description: "Set for a file mounted from an outside source, such as Nextcloud: the source keeps it, and it only reads here.",
      properties: { provider: { type: "string", description: "The connector that reaches it." }, id: { type: "string", description: "The file's id at the source." }, path: { type: "string", description: "Where it was at the source when it was mounted." } },
    },
    preview: { type: "string", description: "A few lines of its text." },
    firstDaySample: { const: true, description: "An enrolled first-day original in the caller’s personal Drive." },
    owner: { type: "object", description: "Whose it is: their id and name, and whether it is the caller.", properties: { id: { type: "string" }, name: { type: "string" }, me: { type: "boolean" } } },
    role: { enum: ["viewer", "commenter", "editor", "manager"], description: "The caller's role on it." },
    capabilities: { type: "object", description: "What the caller may do with it, as canEdit, canShare and the like." },
    shared: { type: "boolean", description: "Shared with the caller on its own, rather than through a folder they see." },
    labels: {
      type: "array",
      description: "Organization classification labels attached to this file.",
      items: {
        type: "object",
        required: ["labelId", "labelName", "state", "values", "updatedAt", "updatedBy"],
        properties: {
          labelId: { type: "string" },
          labelName: { type: "string" },
          color: { type: "string" },
          state: { enum: ["active", "archived"] },
          values: { type: "object" },
          updatedAt: { type: "number" },
          updatedBy: { type: "string" },
        },
      },
    },
    lock: {
      type: "object",
      description: "Present when the file is locked for or after approval.",
      properties: {
        locked: { type: "boolean" },
        lockReason: { enum: ["pending_approval", "approved", "manual"] },
        lockedBy: { type: "string" },
        lockedByName: { type: "string" },
        lockedAt: { type: "number" },
        lockedForApprovalId: { type: "string" },
        note: { type: "string" },
      },
    },
    aiDisclosure: fileAiDisclosureSummarySchema,
  },
  required: ["id", "name", "kind", "parentId", "createdAt", "modifiedAt"],
} as const;

/*
 * Drafts kept on a conflict (EN1; ENT-001, ENT-002). When an editor's save is refused because the file moved on, in
 * another tab or by another person, or saving keeps failing, what the person changed is kept beside the file as their
 * draft: one per person and file, which only they see. They compare it with the file, keep theirs (the draft goes),
 * keep theirs as a copy (a new file next to the original, with the draft as its content), or take it out as a file when
 * the file's settings let them download it. A protected file keeps no draft (ENT-025).
 */

/** Why a draft was kept: the editor's conflict with the server, or saving that kept failing. */
export type DraftReason = "conflict" | "failed";

/** A person's draft of a file, as Drive describes it. `content` comes only when the draft is read. */
export interface FileDraft {
  /** The file it is a draft of. */
  fileId: string;
  /** The file's name. */
  name: string;
  kind: Kind;
  reason: DraftReason;
  /** The revision of the file's content the changes were made from, when the editor knew it. */
  base?: number;
  /** When it was kept, in milliseconds since 1970. */
  keptAt: number;
  /** The characters of its content, as kept. */
  size: number;
  /** A few lines of its text, for a card. */
  preview?: string;
  /** The editor's content, as it was when the draft was kept: a Univer snapshot for the Office editors. */
  content?: unknown;
}

export const DRAFT_REASONS = ["conflict", "failed"] as const satisfies readonly DraftReason[];

/** A draft as programs receive it, as a JSON Schema. */
export const fileDraftSchema = {
  type: "object",
  description: "A person's unsaved changes to a file, kept beside it after a conflict or a failed save.",
  properties: {
    fileId: { type: "string", description: "The file it is a draft of." },
    name: { type: "string", description: "The file's name." },
    kind: { type: "string", description: "The file's kind: sheet, doc, slide and so on." },
    reason: { enum: DRAFT_REASONS, description: "conflict: the file moved on while the changes were made; failed: saving kept failing." },
    base: { type: "number", description: "The revision of the file's content the changes were made from, when known." },
    keptAt: { type: "number", description: "When it was kept, in milliseconds since 1970." },
    size: { type: "number", description: "The characters of its content." },
    preview: { type: "string", description: "A few lines of its text." },
    content: { description: "The editor's content as kept, a Univer snapshot for the Office editors; only when one draft is read." },
  },
  required: ["fileId", "name", "kind", "reason", "keptAt", "size"],
} as const;

/** The capabilities of drafts, served over HTTP, MCP, the command line and flows. */
export const draftOperations = {
  keep: "drive.draft.keep",
  list: "drive.draft.list",
  get: "drive.draft.get",
  discard: "drive.draft.discard",
  copy: "drive.draft.copy",
} as const;

/** What a protected file's editor is told when it would keep a draft (ENT-025). */
export const PROTECTED_DRAFT = "protected: a protected file keeps no draft, in the browser or on the server";
