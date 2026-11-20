import { openDB, type DBSchema } from "idb";
import { CatalogError, planConversion, planCopy, planCreate, planRemoval, planSave, planUpdate, type WorkspaceFile } from "../model";
import type { FileStore } from "./store";

/*
 * The browser's own database. It holds the covers, which are this browser's cache of pictures whichever way
 * the files are kept, and the catalog and content of a page that runs without a workspace server.
 */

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

export const readCover = async (id: string) => (await database()).get("covers", id);
export const saveCover = async (id: string, cover: Cover) => { await (await database()).put("covers", cover, id); };
/** A copy has the same content as its source, so the source's cover is right for it. */
export async function copyCover(from: string, to: WorkspaceFile) {
  const db = await database();
  const cover = await db.get("covers", from);
  if (cover) await db.put("covers", { ...cover, revision: to.savedAt ?? to.createdAt }, to.id);
}
export async function dropCovers(ids: string[]) {
  const tx = (await database()).transaction("covers", "readwrite");
  await Promise.all(ids.map((id) => tx.store.delete(id)));
  await tx.done;
}

export const local: FileStore = {
  list: async () => (await database()).getAll("files"),
  content: async (id) => (await database()).get("content", id),
  async create(input, bytes) {
    const tx = (await database()).transaction(["files", "content"], "readwrite");
    const files = tx.objectStore("files");
    const file = planCreate(await files.getAll(), { ...input, id: crypto.randomUUID() }, Date.now());
    await files.add(file);
    if (bytes) await tx.objectStore("content").add(bytes, file.id);
    await tx.done;
    return file;
  },
  async update(id, patch) {
    const tx = (await database()).transaction("files", "readwrite");
    await tx.store.put(planUpdate(await tx.store.getAll(), id, patch, Date.now()));
    await tx.done;
  },
  async save(id, content, preview) {
    const tx = (await database()).transaction(["files", "content"], "readwrite");
    const files = tx.objectStore("files");
    const file = planSave(await files.getAll(), id, preview, Date.now());
    await tx.objectStore("content").put(content, id);
    await files.put(file);
    await tx.done;
  },
  async copy(id, name) {
    const tx = (await database()).transaction(["files", "content"], "readwrite");
    const files = tx.objectStore("files");
    const copy = planCopy(await files.getAll(), id, crypto.randomUUID(), name, Date.now());
    const content = await tx.objectStore("content").get(id);
    await files.add(copy);
    if (content !== undefined) await tx.objectStore("content").add(content, copy.id);
    await tx.done;
    return copy;
  },
  async convert(id, kind) {
    const tx = (await database()).transaction(["files", "content"], "readwrite");
    const files = tx.objectStore("files");
    const converted = planConversion(await files.getAll(), id, crypto.randomUUID(), kind, Date.now());
    const content = await tx.objectStore("content").get(id);
    if (!(content instanceof Blob)) throw new CatalogError("The uploaded file is unavailable.");
    await files.add(converted);
    await tx.objectStore("content").add(content, converted.id);
    await tx.done;
    return converted;
  },
  async remove(id) {
    const tx = (await database()).transaction(["files", "content"], "readwrite");
    const files = tx.objectStore("files");
    const ids = planRemoval(await files.getAll(), id);
    for (const gone of ids) {
      await tx.objectStore("content").delete(gone);
      await files.delete(gone);
    }
    await tx.done;
    return ids;
  },
};
