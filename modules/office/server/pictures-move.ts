import { setTimeout as wait } from "node:timers/promises";
import { FileSource, type FileRecord, type IFileBlobStore, type IFileDatabaseAdapter } from "@univerjs-pro/collaboration-file-service";
import type { Documents } from "@open-workspace/server-core/documents";

/*
 * The pictures the Univer SDK's file service kept before pictures were parts move onto parts of their documents' Drive
 * files (OD2, decision 0093; decision 0075: stored data moves forward on both databases and nobody repairs a file by
 * hand). Each record of `FileSource.UnitEmbedded` becomes a part of the file its unit is, under the record's id, which
 * is what the document's content already names: no document is rewritten.
 *
 * - It runs where the worker runs, in the background, each time the server starts (exchange.ts), and can be run again
 *   at any time: a record whose part is there already is passed over without its bytes being read, and a part written
 *   again from the same bytes answers the part there is. A pass that moved or found every record leaves a mark in the
 *   SDK's own store (`MOVE_DONE`, a record of no source, which nothing lists or sweeps) that says where its last page
 *   began, and later starts go on from there: the records come the oldest first, so one page is looked at again, and
 *   with it whatever a server of an older version kept since, in a rolling upgrade or after a rollback. A server that
 *   runs without Drive's parts takes the mark away.
 * - Until a record is moved, and after, the SDK's own adapters still answer it (embedded-parts.ts): pictures render
 *   before, during and after the move.
 * - The SDK's records and their bytes are left where they are, read-only: a copy of a document made before parts names
 *   the original's pictures, which nothing but the SDK's record holds for it, and is answered from there as before,
 *   under the original's access. Removing the records waits for a way to give such copies their own parts (Open in
 *   Office's design).
 * - The records live with the SDK's other data: on PostgreSQL in its schema, on SQLite in `collaboration.sqlite` beside
 *   the workspace's database, which is why this is no SQL migration; their bytes are in the data directory's `files`
 *   folder or the object store's `univer/files`.
 */

export interface PicturesMoveOptions {
  /** The SDK's own adapters, as the deployment binds them (storage.ts). */
  legacy: { database: IFileDatabaseAdapter; blobStore: IFileBlobStore };
  documents: Pick<Documents, "partEntry" | "adoptPart" | "freedPart">;
  /** The organization a unit's file is in, from the unit the SDK keeps; `undefined` for a unit no file has. */
  workspaceOf(unit: string): Promise<string | undefined>;
  /** Records read at once. */
  pageSize?: number;
  /** A pause between pages, so that the move leaves room for people's work. */
  gapMs?: number;
  /** Stops the move between two records, as the server closes. */
  signal?: AbortSignal;
  onError?(error: unknown, record: FileRecord): void;
}

export interface PicturesMoved {
  /** Whether an earlier pass had finished, so that only its last page and what came after it were read. */
  resumed?: true;
  /** Records read. */
  scanned: number;
  /** Records whose bytes became a part now. */
  moved: number;
  /** Records whose part was there already. */
  present: number;
  /** Records whose unit or file is gone: nothing names them any more. */
  orphans: number;
  /** Records that could not be moved this time; the next run tries again. */
  failed: number;
}

/** The actor a moved part is written by: the workspace itself, as the collaboration service's own reads are. */
export const MOVED_BY = "workspace";

/** The id of the mark a finished pass leaves in the SDK's store; its name is the cursor its last page was read with. */
export const MOVE_DONE = "open-workspace.pictures-moved.v2";
const markContext = { userID: MOVED_BY, customData: { trusted: true }, request: { fileID: MOVE_DONE } };

/** Takes the mark of a finished pass away: for a server that keeps pictures the old way, without Drive's parts. */
export async function forgetPicturesMoved(database: IFileDatabaseAdapter): Promise<void> {
  await database.delete(MOVE_DONE, markContext);
}

/** Moves every picture the SDK kept before parts onto a part of its document's file, once. */
export async function movePictures(options: PicturesMoveOptions): Promise<PicturesMoved> {
  const { legacy, documents, workspaceOf, signal } = options;
  const done: PicturesMoved = { scanned: 0, moved: 0, present: 0, orphans: 0, failed: 0 };
  if (!documents.partEntry || !documents.adoptPart) return done;
  const limit = options.pageSize ?? 100;
  const context = { userID: MOVED_BY, customData: { trusted: true }, request: {} };
  const mark = await legacy.database.get(MOVE_DONE, markContext);
  if (mark) done.resumed = true;
  let cursor = mark?.name || undefined;
  for (;;) {
    if (signal?.aborted) return done;
    const page = await legacy.database.list({ source: FileSource.UnitEmbedded, limit, ...(cursor ? { cursor } : {}) }, { ...context, request: { source: FileSource.UnitEmbedded, limit } });
    for (const record of page.records) {
      if (signal?.aborted) return done;
      done.scanned += 1;
      try {
        const workspace = await workspaceOf(record.assign);
        if (!workspace) { done.orphans += 1; continue; }
        // A part someone freed since (OD2) was moved too, and does not come back from here.
        if (await documents.partEntry(workspace, record.assign, record.fileID)
          || await documents.freedPart?.(workspace, record.assign, record.fileID)) { done.present += 1; continue; }
        const content = await legacy.blobStore.open(record.blobKey, { ...context, request: { fileID: record.fileID } });
        const part = await documents.adoptPart(workspace, record.assign, {
          bytes: content, mediaType: record.contentType, name: record.fileID, fileName: record.name, by: MOVED_BY, createdAt: record.createdAt,
        });
        if (part) done.moved += 1; else done.orphans += 1;
      } catch (error) {
        done.failed += 1;
        options.onError?.(error, record);
      }
    }
    if (page.nextCursor === null) {
      // Every record is on parts, or has no file to be on: later starts go on from this page. An installation that never
      // had such a record gets no mark, so its store stays empty.
      if (!done.failed && done.scanned && !signal?.aborted && !(mark && mark.name === (cursor ?? ""))) {
        if (mark) await legacy.database.delete(MOVE_DONE, markContext);
        await legacy.database.create({
          fileID: MOVE_DONE, name: cursor ?? "", size: 0, contentType: "application/octet-stream",
          source: FileSource.Undefined, assign: MOVED_BY, blobKey: "", createdAt: Date.now(),
        }, markContext).catch((error: unknown) => options.onError?.(error, { fileID: MOVE_DONE } as FileRecord));
      }
      return done;
    }
    cursor = page.nextCursor;
    if (options.gapMs) await wait(options.gapMs, undefined, { signal }).catch(() => undefined);
  }
}
