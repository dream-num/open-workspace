import type { FilePart } from "@open-workspace/core/file-parts";
import { draftOperations, type DraftReason, type FileDraft } from "@open-workspace/core/files";
import { describe, kindById } from "./apps";
import { clearFileOffline } from "./home/offline";
import { callCapability } from "./capabilities";
import type { FilePatch, Kind, WorkspaceFile } from "./model";
import { routes, serverStatus } from "./server";
import { copyCover, dropCovers, local } from "./storage/local";
import { moveIn, remote, remoteUpload, type NewIds } from "./storage/remote";
import type { NewPartOptions } from "./storage/parts";
import type { ConvertOptions } from "./storage/store";
import type { FileStore } from "./storage/store";

export { readCover, saveCover, setStarterFiles, type Cover } from "./storage/local";

/*
 * The files of the workspace, for every part of the page. Where they are kept is decided once per visit:
 *
 *  - The workspace server keeps them when it runs its files module. That is the usual case: every browser,
 *    and every program with permission, then sees the same workspace.
 *  - A page without a server keeps them in the browser, as it always did.
 *
 * The first time a browser meets a server that has no files, it hands over its own, so nothing is left behind
 * in the move. From then on that browser does not fall back to its own copy when the server is away: an older
 * set of files shown as if it were the workspace would be worse than saying that the server is not running.
 */

const MOVED = "open-workspace:files-on-server";
// A browser that forbids storage simply asks again on the next visit; the server keeps what it was given.
const recall = () => { try { return localStorage.getItem(MOVED); } catch { return null; } };
const remember = (state: string) => { try { localStorage.setItem(MOVED, state); } catch { /* see above */ } };
// While a move is under way: the ids the server gave to files whose own were taken.
const NEW_IDS = "open-workspace:moved-ids";
const newIds: NewIds = {
  read() { try { return JSON.parse(localStorage.getItem(NEW_IDS) ?? "{}") as Record<string, string>; } catch { return {}; } },
  write(ids) { try { localStorage.setItem(NEW_IDS, JSON.stringify(ids)); } catch { /* see above */ } },
};

let chosen: Promise<FileStore> | undefined;
let onServer = false;
function store() {
  return chosen ??= (async () => {
    const moved = recall();
    if ((await serverStatus(Boolean(moved)))?.modules.files?.ready) {
      if (moved !== "done") {
        remember("moving");
        await moveIn(local, moved === "moving", newIds);
        remember("done");
        try { localStorage.removeItem(NEW_IDS); } catch { /* see above */ }
      }
      onServer = true;
      return remote;
    }
    if (moved) throw new Error("The workspace server is not running. Start it and reload this page.");
    return local;
  })().catch((error: unknown) => { chosen = undefined; throw error; });
}

// Without a server, the tabs of this browser tell each other of their changes. With one, every change reaches every
// page over the live channel instead (live.ts, used by workspace.tsx).
const changes = new BroadcastChannel("open-workspace");
const listeners = new Set<() => void>();
const tell = () => listeners.forEach((listener) => listener());
changes.onmessage = () => { if (!onServer) tell(); };
// Another browser may have changed the server's files while this tab was in the background.
document.addEventListener("visibilitychange", () => { if (onServer && document.visibilityState === "visible") tell(); });

function notify() {
  tell();
  if (!onServer) changes.postMessage(null);
}

/**
 * How the interface says where the files are: on the save badge, in the drawer and wherever it explains
 * what working offline means here. Asked after the catalog was first read, which is when it is known.
 */
/**
 * Opens an editor's file for collaboration on the workspace server (W8): its unit is made from what the server keeps,
 * or from `initial` for a file with nothing yet. Answers the unit's newest revision.
 */
export async function openForCollaboration(id: string, initial?: unknown): Promise<{ revision: number; presentedSlides?: unknown }> {
  const response = await fetch(window.location.origin + routes.fileUnit(id), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(initial === undefined ? {} : { initial }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof body.message === "string" ? body.message : `The workspace server answered ${response.status}.`);
  return body;
}

/** The file as the server shows it to this person now, or `null` once they have no access to it. */
export async function fileAsNow(id: string): Promise<WorkspaceFile | null> {
  const response = await fetch(window.location.origin + routes.file(id), { cache: "no-store" });
  if (response.status === 404 || response.status === 403) return null;
  if (!response.ok) throw new Error(`The workspace server answered ${response.status}.`);
  return response.json();
}

/** Whether files may be shared here: they are on the workspace server, where other people are too. */
export const sharingHere = () => onServer;

/** Says that the catalog may have changed for reasons the page did not cause itself, such as a share. */
export const filesChanged = () => notify();

export const filesPlace = () => onServer
  ? { saved: "workspace.place.server.saved", name: "workspace.place.server.name", kept: "workspace.place.server.kept", note: "workspace.place.server.note" }
  : { saved: "workspace.place.local.saved", name: "workspace.place.local.name", kept: "workspace.place.local.kept", note: "workspace.place.local.note" };

/** Calls `listener` whenever the catalog may have changed: in this tab, and without a server in another tab of this browser. */
export function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const listFiles = async () => (await store()).list();
export const readFile = async (id: string) => (await listFiles()).find((file) => file.id === id);
export const readContent = async (id: string) => (await store()).content(id);

/** Uploaded bytes, or undefined while the server has an entry awaiting its first upload. */
export async function readUpload(id: string): Promise<Blob | undefined> {
  const selected = await store();
  if (selected === remote) return remoteUpload(id);
  const bytes = await selected.content(id);
  if (!(bytes instanceof Blob)) throw new Error("The uploaded file is unavailable.");
  return bytes;
}

/*
 * The parts of a file (OD1, decision 0093): named bytes a file owns beside its content, such as a picture placed in a
 * document or the source of an image file. They are read and written under the file's own access, written once under
 * the SHA-256 of their bytes, copied with the file and gone with it. Only the workspace server keeps parts.
 */

/**
 * Whether files own parts here: they are on the workspace server. A page without a server keeps such bytes in a
 * file's content instead. Asked after the catalog was first read, which is when it is known.
 */
export const partsHere = () => onServer;

async function partsStore() {
  const parts = (await store()).parts;
  if (!parts) throw new Error("Files own parts only on the workspace server.");
  return parts;
}

/** The parts a file owns, the oldest first. */
export const listFileParts = async (id: string): Promise<FilePart[]> => (await partsStore()).list(id);

/** A part's bytes, with its media type. */
export const readFilePart = async (id: string, name: string): Promise<Blob> => (await partsStore()).read(id, name);

/**
 * Adds bytes to a file as a part and answers it: its `name` is what the file's content keeps to find the bytes again.
 * Bytes the file already has answer the part there is.
 */
export const putFilePart = async (id: string, bytes: Blob, options?: NewPartOptions): Promise<FilePart> => (await partsStore()).put(id, bytes, options);

/**
 * The address of a part's bytes, for an element that loads them itself, such as an image. The server answers it only
 * to whoever may read the file, and no cache keeps the answer.
 */
export const filePartUrl = (id: string, name: string) => window.location.origin + routes.filePart(id, encodeURIComponent(name));

export async function createFile(kind: Kind, parentId: string | null, options: {
  name?: string; templateId?: string; blob?: File; preview?: string;
  /** With `blob` for an editor file: the Office file's name; the editor converts the bytes on first open. */
  importName?: string;
} = {}) {
  const customCreate = !options.blob ? kindById(kind)?.create : undefined;
  if (customCreate) {
    const file = await customCreate({
      parentId,
      name: options.name?.trim() || describe(kind).title,
      ...(options.templateId ? { templateId: options.templateId } : {}),
    });
    notify();
    return file;
  }
  const file = await (await store()).create({
    kind, parentId, name: options.name?.trim() || describe(kind).title, templateId: options.templateId,
    preview: options.preview, importName: options.importName,
    ...(kind === "upload" ? { mediaType: options.blob?.type, size: options.blob?.size } : {}),
  }, options.blob);
  notify();
  return file;
}

export async function updateFile(id: string, patch: FilePatch) {
  await (await store()).update(id, patch);
  notify();
}

export async function saveContent(id: string, snapshot: unknown, preview: string) {
  await (await store()).save(id, snapshot, preview);
  notify();
}

/** Copies a file and its content. The editors rewrite the snapshot's unit ID to the new file ID when it opens. */
export async function duplicateFile(id: string, name: string) {
  const copy = await (await store()).copy(id, name);
  await copyCover(id, copy);
  notify();
  return copy;
}

/**
 * One-shot in-memory snapshot handoff from Drive's read-only Office preview to the full editor when a person
 * chooses "Create copy & edit": avoids converting the exact same original Office binary a second time.
 */
const stashedSnapshots = new Map<string, unknown>();

export function stashPreviewSnapshot(fileId: string, snapshot: unknown) {
  if (snapshot === undefined) return;
  if (stashedSnapshots.size >= 8) {
    const oldest = stashedSnapshots.keys().next().value;
    if (oldest !== undefined) stashedSnapshots.delete(oldest);
  }
  stashedSnapshots.set(fileId, snapshot);
}

export function takePreviewSnapshot(fileId: string): unknown | undefined {
  const snapshot = stashedSnapshots.get(fileId);
  if (snapshot !== undefined) stashedSnapshots.delete(fileId);
  return snapshot;
}

/**
 * Opens an uploaded Office or PDF file with an editor: a new file of that product appears next to the upload,
 * holding the upload's bytes until the editor converts them on first open. The upload itself stays as it is.
 * When `name` is provided, the newly created copy is renamed cleanly while leaving the original untouched.
 * An editor that keeps the bytes as a part of the file says `asPart`, and is refused before there is a file it could not
 * fill.
 */
export async function createFromUpload(id: string, kind: Kind, name?: string, options?: ConvertOptions) {
  const converted = await (await store()).convert(id, kind, options);
  const trimmed = name?.trim();
  if (trimmed && trimmed !== converted.name) {
    await (await store()).update(converted.id, { name: trimmed });
    notify();
    return { ...converted, name: trimmed };
  }
  notify();
  return converted;
}

export async function deleteFile(id: string) {
  const removed = await (await store()).remove(id);
  for (const gone of removed) clearFileOffline(gone);
  await dropCovers(removed);
  notify();
}

/**
 * Tracks files just created from Blank or a template so leaving the editor before any real edit or file
 * action cleans up the untouched copy instead of leaving duplicates behind on every open and close.
 */
const freshFiles = new Set<string>();
export function markFreshFile(id: string) { freshFiles.add(id); }
export function isFreshFile(id: string) { return freshFiles.has(id); }
export function keepFreshFile(id: string) { freshFiles.delete(id); }
export async function discardFreshFile(id: string): Promise<boolean> {
  if (!freshFiles.delete(id)) return false;
  clearFileOffline(id);
  const selected = await store();
  // Both Drive and the local catalog require a file to be trashed before permanent removal.
  await selected.update(id, { trashedAt: Date.now() }).catch(() => undefined);
  await dropCovers(await selected.remove(id).catch(() => []));
  notify();
  return true;
}

/*
 * Drafts kept on a conflict (EN1; ENT-001, ENT-002): what an editor held when its save was refused or kept failing,
 * kept by the workspace server beside the file for the person alone (modules/drive/server/drafts.ts). Never in the
 * browser's storage: a protected file keeps none anywhere (ENT-025), and an ordinary one is kept where every browser of
 * the person finds it. Without a server there is nowhere else to keep one, and the page offers to download it instead.
 */
export const keepDraft = (id: string, content: unknown, preview: string, reason: DraftReason, base?: number) =>
  callCapability<FileDraft>(draftOperations.keep, { id, content, preview: preview.slice(0, 1000), reason, ...(base === undefined ? {} : { base }) });
/** The person's draft of a file, without its content, or `undefined`. */
export async function draftOf(id: string): Promise<FileDraft | undefined> {
  if (!onServer) return undefined;
  return (await callCapability<FileDraft[]>(draftOperations.list, { id }))[0];
}
export const readDraft = (id: string) => callCapability<FileDraft>(draftOperations.get, { id });
export const discardDraft = (id: string) => callCapability<{ removed: boolean }>(draftOperations.discard, { id });
export async function draftAsCopy(id: string, name?: string) {
  const copy = await callCapability<WorkspaceFile>(draftOperations.copy, { id, ...(name ? { name } : {}) });
  notify();
  return copy;
}
