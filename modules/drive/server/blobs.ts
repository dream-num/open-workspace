import { type Hash, randomUUID } from "node:crypto";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { FilesRepository, StoredContent } from "./repository.ts";

/*
 * The bytes of files in the deployment's store of bytes (N1, DRV-03, DRV-09). A file's bytes are written once under a
 * key of their own, made from the file's id, and become its content only when a row names that key, in the
 * transaction of the change. The parts a file owns (parts.ts) are kept the same way, each under a key of its own.
 * What a row stops naming, because new bytes or a snapshot replaced them or the file was
 * deleted for good, is removed once that transaction has committed; what a process left behind when it ended at the
 * wrong moment is removed by the sweep, a day later, and only when no row names it. A failed or repeated try writes
 * under a new key, so it never touches bytes a row names.
 */

/** Where a file's bytes are: their key, or the file's id for content stored before N1. */
export const blobOf = (id: string, content: StoredContent | undefined) => content?.kind === "bytes" ? content.blob ?? id : undefined;

/** A key never used before, for new bytes of a file. */
export const newBlobKey = (id: string) => `${id}.${randomUUID()}`;

/** How long bytes nothing names are left before the sweep takes them: a day, longer than any change takes to commit. */
export const SWEEP_GRACE = 24 * 60 * 60 * 1000;

/** How long an upload begun and not finished can be taken up again: a week, as Google Drive keeps a resumable upload's session. */
export const UPLOAD_LIFETIME = 7 * 24 * 60 * 60 * 1000;

/**
 * Passes bytes on until there are more than `limit`, and then lets the rest go by unwritten, so that the request still
 * ends and can be answered with the reason: breaking it off would leave the browser with a closed connection.
 * `counted` says how many arrived.
 */
export async function* capped(source: AsyncIterable<Uint8Array>, limit: number, counted: { bytes: number; hash: Hash }) {
  for await (const chunk of source) {
    counted.bytes += chunk.length;
    if (counted.bytes <= limit) {
      counted.hash.update(chunk);
      yield chunk;
    }
  }
}

/** The one range of bytes a `Range` header asks for, as RFC 9110 reads it; `undefined` for the whole. */
export function byteRange(header: string | undefined, size: number | undefined): { start: number; end: number } | "unsatisfiable" | undefined {
  const asked = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (!asked || size === undefined || (!asked[1] && !asked[2])) return undefined;
  const [start, end] = asked[1]
    ? [Number(asked[1]), asked[2] ? Math.min(Number(asked[2]), size - 1) : size - 1]
    : [Math.max(0, size - Number(asked[2])), size - 1];
  return start > end || start >= size ? "unsatisfiable" : { start, end };
}

/** A stream's bytes as text. */
export async function textOf(stream: AsyncIterable<Uint8Array>) {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The repository, with the bytes a change stops naming removed after the change: once its transaction committed, or
 * at once outside of one. A transaction that fails removes nothing, since its rows still name what they named.
 */
export function releasing(repository: FilesRepository, release: (keys: string[]) => Promise<void>): FilesRepository {
  const wrap = (store: FilesRepository, freed: string[] | undefined): FilesRepository => {
    const settle = async (keys: string[]) => { if (freed) freed.push(...keys); else if (keys.length) await release(keys); };
    async function transaction<T>(begin: FilesRepository["atomically"], change: (store: FilesRepository) => Promise<T>) {
      // Bytes released by a nested save wait for the outer transaction to commit.
      if (freed) return begin(inside => change(wrap(inside, freed)));
      const mine: string[] = [];
      const result = await begin(inside => change(wrap(inside, mine)));
      if (mine.length) await release(mine);
      return result;
    }
    return {
      ...store,
      async putContent(workspace, id, content) {
        const before = blobOf(id, await store.content(workspace, id));
        await store.putContent(workspace, id, content);
        await settle(before && before !== blobOf(id, await store.content(workspace, id)) ? [before] : []);
      },
      async remove(workspace, ids) {
        const named: string[] = [];
        for (const id of ids) {
          const key = blobOf(id, await store.content(workspace, id));
          if (key) named.push(key);
          // A file's parts go with it, and their bytes with them (OD1).
          for (const part of await store.parts(workspace, id)) named.push(part.blob);
          // So do the bytes of parts whose freeing has not ended yet (OD2).
          for (const part of await store.freedParts(workspace, id)) if (part.blob) named.push(part.blob);
        }
        await store.remove(workspace, ids);
        await settle(named);
      },
      // Parts someone freed (OD2): their bytes go once the freeing has ended and committed.
      async settleFreedParts(workspace, fileId, names, back) {
        const settled = await store.settleFreedParts(workspace, fileId, names, back);
        await settle(settled.released);
        return settled;
      },
      atomically: change => transaction(store.atomically.bind(store), change),
      checklistTransaction: store.checklistTransaction && (change => transaction(store.checklistTransaction!.bind(store), change)),
    };
  };
  return wrap(repository, undefined);
}

/**
 * Removes the bytes no row names that were written before `now - grace`, and what pending uploads begun before
 * `pendingBefore` left behind. Answers how many of each it removed.
 */
export async function sweepBlobs(options: { repository: FilesRepository; blobs: BlobStorage; now: number; grace?: number; pendingBefore?: number }) {
  const { repository, blobs, now } = options;
  const before = now - (options.grace ?? SWEEP_GRACE);
  let removed = 0;
  let batch: string[] = [];
  const settle = async () => {
    const named = new Set(await repository.referencedBlobs(batch));
    for (const key of batch) {
      if (named.has(key)) continue;
      await blobs.remove(key);
      removed += 1;
    }
    batch = [];
  };
  for await (const { key, modifiedAt } of blobs.list()) {
    if (modifiedAt >= before) continue;
    batch.push(key);
    if (batch.length >= 500) await settle();
  }
  if (batch.length) await settle();
  const abandoned = options.pendingBefore === undefined ? 0 : await blobs.abandon(options.pendingBefore);
  return { removed, abandoned };
}
