/*
 * The file catalog: what a file is, and the rules for changing the catalog. The page keeps a catalog in the
 * browser when it has no server, and the workspace server keeps one in its database; both follow the rules
 * here, so a move that one refuses the other refuses too. The functions are pure: they are given the catalog
 * as it is and answer with the entry to store, or throw a `CatalogError` that says what is wrong.
 */
import type { FileCapabilities, Role } from "./access.ts";

/**
 * What a file is. `folder`, `project` and `upload` belong to the catalog itself; every other kind is declared
 * by an installed app (platform/client-core/src/apps.ts), which is also what opens it. The server stores a kind as it is
 * given and does not need to know the apps.
 */
export type Kind = string;

/** Folders and projects hold other files. No app opens them: a file list shows what is inside. */
export const containers = {
  folder: { label: "Folder", plural: "Folders", title: "Untitled folder", color: "#826429" },
  // A project is a top-level container next to My files, like a shared drive in Google Drive.
  project: { label: "Project", plural: "Projects", title: "Untitled project", color: "#5f6368" },
} as const;

export interface WorkspaceFile {
  id: string;
  name: string;
  kind: Kind;
  parentId: string | null;
  /** The team Drive that owns this entry, when it is in one. A Drive's root carries its own id. */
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
}

/** The version of a file's content, for anything derived from it. Renaming or moving a file does not change it. */
export const contentRevision = (file: WorkspaceFile) => file.savedAt ?? file.createdAt;

export const isContainer = (kind: Kind) => Object.hasOwn(containers, kind);
/** A file an app makes and opens, as opposed to a container or the bytes someone uploaded. */
export const isDocument = (kind: Kind) => !isContainer(kind) && kind !== "upload";

export function ancestry(files: WorkspaceFile[], file: WorkspaceFile) {
  const parents: WorkspaceFile[] = [];
  const seen = new Set([file.id]);
  let parent = files.find((candidate) => candidate.id === file.parentId);
  while (parent && !seen.has(parent.id)) {
    parents.unshift(parent);
    seen.add(parent.id);
    const nextId = parent.parentId;
    parent = files.find((candidate) => candidate.id === nextId);
  }
  return parents;
}

export function isTrashed(files: WorkspaceFile[], file: WorkspaceFile) {
  return Boolean(file.trashedAt || ancestry(files, file).some((parent) => parent.trashedAt));
}

/**
 * A file as a server shows it to one person (W5): their own star and opening, whose it is, their role and what
 * they may do with it. A workspace kept in the browser alone has no one else, and shows plain entries.
 */
export interface FileAccess {
  owner: { id: string; name?: string; me: boolean };
  role: Role;
  capabilities: FileCapabilities;
  /** Reached through being shared rather than through a folder the person sees: it belongs under "Shared with me". */
  shared?: boolean;
}
export type FileView = WorkspaceFile & FileAccess;

/**
 * A resumable upload of a file's bytes (K4), as Google Drive's uploader sends a file: in parts, each answered with how
 * much the server has kept, so that one broken off goes on from there rather than from the start.
 */
export interface UploadSession {
  id: string;
  fileId: string;
  /** The whole file, in bytes. */
  size: number;
  /** How many bytes the server has kept: the next part starts here. */
  offset: number;
  /** The size of the parts to send: each but the last a whole one. A part of another size may be kept only in part. */
  chunkSize: number;
  /** Until when the upload can go on; after that it is given up and its bytes removed. */
  expiresAt: number;
  /** Once the last part arrived: the file with its bytes. */
  file?: FileView;
}
/** The header a part names its bytes with: `bytes <first>-<last>/<size>`, as RFC 9110 writes a range. */
export const UPLOAD_RANGE = "Content-Range";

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
  // Projects sit next to My files; they are never inside a folder or another project.
  if (input.kind === "project" && input.parentId !== null) throw new CatalogError("A project stays at the top level.");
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
    if (file.kind === "project" && patch.parentId !== null) throw new CatalogError("A project stays at the top level.");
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
  return { ...source, id: copyId, name, createdAt: now, modifiedAt: now, openedAt: undefined, starred: false };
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
  description: "A file, folder or project as Drive keeps it.",
  properties: {
    id: { type: "string", description: "The id the other capabilities take." },
    name: { type: "string" },
    kind: { type: "string", description: "folder, project, upload, or the kind of an editor's file: sheet, doc, smartdoc, slide, base, board, pdf." },
    parentId: { type: ["string", "null"], description: "The folder or project it is in, or null at the top." },
    driveId: { type: "string", description: "The team Drive that owns the entry, when it is in one." },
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
    preview: { type: "string", description: "A few lines of its text." },
    owner: { type: "object", description: "Whose it is: their id and name, and whether it is the caller.", properties: { id: { type: "string" }, name: { type: "string" }, me: { type: "boolean" } } },
    role: { enum: ["viewer", "commenter", "editor", "manager"], description: "The caller's role on it." },
    capabilities: { type: "object", description: "What the caller may do with it, as canEdit, canShare and the like." },
    shared: { type: "boolean", description: "Shared with the caller on its own, rather than through a folder they see." },
  },
  required: ["id", "name", "kind", "parentId", "createdAt", "modifiedAt"],
} as const;
