import { openDB, type DBSchema } from "idb";
import { describe } from "./apps";
import { ancestry, isContainer, isTrashed, type Kind, type WorkspaceFile } from "./model";

/** A picture of a file's first page, with the content revision it was drawn from and the color at its edge. */
export interface Cover { blob: Blob; revision: number; width: number; height: number; edge: string }

interface WorkspaceDB extends DBSchema {
  files: { key: string; value: WorkspaceFile };
  content: { key: string; value: unknown };
  covers: { key: string; value: Cover };
}

// The sample files of a workspace that is opened for the first time. The platform has none of its own.
let starter: () => WorkspaceFile[] = () => [];
/** Says what a new workspace starts with. Called before the catalog is first read. */
export function setStarterFiles(files: () => WorkspaceFile[]) { starter = files; }

const open = () => openDB<WorkspaceDB>("open-workspace", 2, {
  upgrade(db, oldVersion) {
    if (oldVersion < 1) {
      const files = db.createObjectStore("files", { keyPath: "id" });
      db.createObjectStore("content");
      for (const file of starter()) void files.put(file);
    }
    // Version 2 adds covers. They are kept apart from the catalog, which every page reads whole.
    if (oldVersion < 2) db.createObjectStore("covers");
  },
  // A tab running a newer build cannot upgrade the database while this one holds it open. Reloading lets go of
  // it the way any reload does, pending save included, and brings this tab to the same build.
  blocking() { window.location.reload(); },
});
// Opened on first use, once the apps have said what a new workspace starts with.
let connection: ReturnType<typeof open> | undefined;
const database = () => connection ??= open();

const changes = new BroadcastChannel("open-workspace");
const listeners = new Set<() => void>();
changes.onmessage = () => listeners.forEach((listener) => listener());

function notify() {
  listeners.forEach((listener) => listener());
  changes.postMessage(null);
}

export function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const listFiles = async () => (await database()).getAll("files");
export const readFile = async (id: string) => (await database()).get("files", id);
export const readContent = async (id: string) => (await database()).get("content", id);
export const readCover = async (id: string) => (await database()).get("covers", id);
export const saveCover = async (id: string, cover: Cover) => { await (await database()).put("covers", cover, id); };

function requireFolder(files: WorkspaceFile[], parentId: string | null) {
  if (parentId === null) return;
  const folder = files.find((file) => file.id === parentId && isContainer(file.kind));
  if (!folder || isTrashed(files, folder)) throw new Error("The destination folder is unavailable.");
}

export async function createFile(kind: Kind, parentId: string | null, options: {
  name?: string; templateId?: string; blob?: File; preview?: string;
  /** With `blob` for an editor file: the Office file's name; the editor converts the bytes on first open. */
  importName?: string;
} = {}) {
  // Projects sit next to My files; they are never inside a folder or another project.
  if (kind === "project" && parentId !== null) throw new Error("A project stays at the top level.");
  const now = Date.now();
  const file: WorkspaceFile = {
    id: crypto.randomUUID(), kind, parentId, name: options.name?.trim() || describe(kind).title,
    templateId: options.templateId, createdAt: now, modifiedAt: now,
    // Only an upload describes its bytes; an editor file holding bytes is waiting to be converted.
    ...(kind === "upload" ? { mediaType: options.blob?.type, size: options.blob?.size } : { importName: options.importName }),
    preview: options.preview,
  };
  const tx = (await database()).transaction(["files", "content"], "readwrite");
  const files = tx.objectStore("files");
  requireFolder(await files.getAll(), parentId);
  await files.add(file);
  if (options.blob) await tx.objectStore("content").add(options.blob, file.id);
  await tx.done;
  notify();
  return file;
}

export async function updateFile(id: string, patch: Partial<Pick<WorkspaceFile,
  "name" | "parentId" | "starred" | "openedAt" | "trashedAt" | "watermark" | "kind" | "importName">>) {
  const tx = (await database()).transaction("files", "readwrite");
  const files = await tx.store.getAll();
  const file = files.find((candidate) => candidate.id === id);
  if (!file) throw new Error("The file is unavailable.");
  if ("parentId" in patch && patch.parentId !== undefined) {
    if (file.kind === "project" && patch.parentId !== null) throw new Error("A project stays at the top level.");
    requireFolder(files, patch.parentId);
    const destination = files.find((candidate) => candidate.id === patch.parentId);
    if (destination && (destination.id === id || ancestry(files, destination).some((parent) => parent.id === id))) {
      throw new Error("A folder cannot be moved into itself.");
    }
  }
  if ("trashedAt" in patch && patch.trashedAt === undefined && ancestry(files, file).some((parent) => parent.trashedAt)) {
    patch = { ...patch, parentId: null };
  }
  await tx.store.put({ ...file, ...patch, modifiedAt: patch.name || "parentId" in patch ? Date.now() : file.modifiedAt });
  await tx.done;
  notify();
}

export async function saveContent(id: string, snapshot: unknown, preview: string) {
  const tx = (await database()).transaction(["files", "content"], "readwrite");
  const files = tx.objectStore("files");
  const entries = await files.getAll();
  const file = entries.find((entry) => entry.id === id);
  if (!file || isTrashed(entries, file)) throw new Error("The file is unavailable.");
  await tx.objectStore("content").put(snapshot, id);
  const now = Date.now();
  await files.put({ ...file, preview, modifiedAt: now, savedAt: now });
  await tx.done;
  notify();
}

/** Copies a file and its content. The editors rewrite the snapshot's unit ID to the new file ID when it opens. */
export async function duplicateFile(id: string, name: string) {
  const tx = (await database()).transaction(["files", "content", "covers"], "readwrite");
  const files = tx.objectStore("files");
  const entries = await files.getAll();
  const source = entries.find((entry) => entry.id === id);
  if (!source || source.kind === "folder" || isTrashed(entries, source)) throw new Error("The file is unavailable.");
  const now = Date.now();
  const copy: WorkspaceFile = {
    ...source, id: crypto.randomUUID(), name, createdAt: now, modifiedAt: now, openedAt: undefined, starred: false,
  };
  const content = await tx.objectStore("content").get(id);
  await files.add(copy);
  if (content !== undefined) await tx.objectStore("content").add(content, copy.id);
  // The copy has the same content, so the cover is still right for it.
  const cover = await tx.objectStore("covers").get(id);
  if (cover) await tx.objectStore("covers").add({ ...cover, revision: copy.savedAt ?? copy.createdAt }, copy.id);
  await tx.done;
  notify();
  return copy;
}

/**
 * Opens an uploaded Office or PDF file with an editor: a new file of that product appears next to the upload,
 * holding the upload's bytes until the editor converts them on first open. The upload itself stays as it is.
 */
export async function createFromUpload(id: string, kind: Kind) {
  const tx = (await database()).transaction(["files", "content"], "readwrite");
  const files = tx.objectStore("files");
  const entries = await files.getAll();
  const source = entries.find((entry) => entry.id === id);
  const content = await tx.objectStore("content").get(id);
  if (!source || source.kind !== "upload" || isTrashed(entries, source) || !(content instanceof Blob)) {
    throw new Error("The uploaded file is unavailable.");
  }
  const now = Date.now();
  const converted: WorkspaceFile = {
    id: crypto.randomUUID(), kind, parentId: source.parentId, name: source.name.replace(/\.[^.]+$/, "") || source.name,
    importName: source.name, createdAt: now, modifiedAt: now,
  };
  await files.add(converted);
  await tx.objectStore("content").add(content, converted.id);
  await tx.done;
  notify();
  return converted;
}

export async function deleteFile(id: string) {
  const tx = (await database()).transaction(["files", "content", "covers"], "readwrite");
  const entries = tx.objectStore("files");
  const files = await entries.getAll();
  const file = files.find((candidate) => candidate.id === id);
  if (!file?.trashedAt) throw new Error("Move the file to Trash first.");
  for (const candidate of files) {
    if (candidate.id === id || ancestry(files, candidate).some((parent) => parent.id === id)) {
      await tx.objectStore("content").delete(candidate.id);
      await tx.objectStore("covers").delete(candidate.id);
      await entries.delete(candidate.id);
    }
  }
  await tx.done;
  notify();
}
