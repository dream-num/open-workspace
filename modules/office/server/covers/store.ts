import { createHash } from "node:crypto";
import { buffer } from "node:stream/consumers";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { RenderedCover } from "./client.ts";

/*
 * Persistent server-side cover store (DS2).
 *
 * Every key in `BLOB_STORAGE` is write-once (`platform/server-core/src/storage.ts`). Each rendered cover is
 * therefore stored under immutable revision-scoped keys in `BLOB_STORAGE.area("covers")`:
 *  - `c-<hash>-<revision>.png`: rendered PNG bytes
 *  - `c-<hash>-<revision>.crop`: optional `left,top,width,height` crop box (present only when cropped)
 *
 * Because keys are immutable per `(workspace, fileId, revision)`, concurrent writers on multiple nodes are
 * idempotent (a `conflict` error means the exact revision was already committed), `read` is O(1) with zero
 * pointer file contention, older revisions are swept on subsequent writes, and `remove` cleans up all keys
 * for a deleted or newly protected file.
 */

export interface StoredCover extends RenderedCover {
  revision: number;
}

export interface CoverStore {
  /** Returns true when any persisted cover exists for `(workspace, fileId)`. */
  has(workspace: string, fileId: string): Promise<boolean>;
  /** Reads the persisted cover for `(workspace, fileId, expectedRevision)`. */
  read(workspace: string, fileId: string, expectedRevision: number): Promise<StoredCover | undefined>;
  /** Persists a newly rendered cover for `(workspace, fileId, revision)` and removes any previous revision's blobs. */
  write(workspace: string, fileId: string, revision: number, cover: RenderedCover): Promise<void>;
  /** Removes all persisted cover blobs for `(workspace, fileId)`. */
  remove(workspace: string, fileId: string): Promise<void>;
}

function hashOf(workspace: string, fileId: string): string {
  return createHash("sha256").update(`${workspace}\0${fileId}`).digest("hex").slice(0, 24);
}

const prefixOf = (hash: string) => `c-${hash}-`;
const imageKey = (hash: string, revision: number) => `c-${hash}-${Math.max(0, Math.trunc(revision))}.png`;
const cropKey = (hash: string, revision: number) => `c-${hash}-${Math.max(0, Math.trunc(revision))}.crop`;

async function writeOnceBlob(area: BlobStorage, key: string, bytes: Uint8Array): Promise<void> {
  const pending = await area.begin(key);
  try {
    await pending.write([bytes], { final: true });
    await pending.commit({
      size: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  } catch (error) {
    await pending.abort().catch(() => undefined);
    // Write-once idempotency: another worker committed the exact same revision concurrently.
    if (error instanceof WorkspaceError && error.code === "conflict") return;
    throw error;
  }
}

/** Persistent cover store backed by `BLOB_STORAGE.area("covers")`, or an in-memory fallback when no store is bound. */
export function createCoverStore(area?: BlobStorage): CoverStore {
  if (!area) {
    const memory = new Map<string, StoredCover>();
    return {
      async has(workspace, fileId) { return memory.has(hashOf(workspace, fileId)); },
      async read(workspace, fileId, expectedRevision) {
        const hit = memory.get(hashOf(workspace, fileId));
        if (!hit || hit.revision !== expectedRevision) return undefined;
        return hit;
      },
      async write(workspace, fileId, revision, cover) {
        memory.set(hashOf(workspace, fileId), { ...cover, revision });
      },
      async remove(workspace, fileId) { memory.delete(hashOf(workspace, fileId)); },
    };
  }

  // Tracks the latest revision written in this process so old revisions are cleaned up in O(1) without listing.
  const latestRev = new Map<string, number>();

  return {
    async has(workspace, fileId) {
      const hash = hashOf(workspace, fileId);
      if (latestRev.has(hash)) return true;
      const prefix = prefixOf(hash);
      for await (const item of area.list()) {
        if (item.key.startsWith(prefix) && item.key.endsWith(".png")) return true;
      }
      return false;
    },
    async read(workspace, fileId, expectedRevision) {
      const hash = hashOf(workspace, fileId);
      const rev = Math.max(0, Math.trunc(expectedRevision));
      let bytes: Buffer;
      try {
        bytes = await buffer(await area.read(imageKey(hash, rev)));
      } catch {
        return undefined;
      }
      let crop: string | undefined;
      try {
        const rawCrop = (await buffer(await area.read(cropKey(hash, rev)))).toString("utf8").trim();
        if (/^\d+,\d+,[1-9]\d*,[1-9]\d*$/.test(rawCrop)) crop = rawCrop;
      } catch { /* no crop sidecar */ }
      const previous = latestRev.get(hash);
      if (previous === undefined || rev > previous) latestRev.set(hash, rev);
      return { bytes, revision: rev, ...(crop ? { crop } : {}) };
    },
    async write(workspace, fileId, revision, cover) {
      const hash = hashOf(workspace, fileId);
      const rev = Math.max(0, Math.trunc(revision));
      const previous = latestRev.get(hash);
      // Write optional crop sidecar BEFORE the PNG so `.png` acts as the atomic visibility marker.
      if (cover.crop) {
        await writeOnceBlob(area, cropKey(hash, rev), Buffer.from(cover.crop, "utf8"));
      }
      await writeOnceBlob(area, imageKey(hash, rev), cover.bytes);
      // Only advance `latestRev` and sweep `previous` monotonically so an out-of-order older render never deletes a newer one.
      if (previous === undefined || rev > previous) {
        latestRev.set(hash, rev);
        if (previous !== undefined) {
          await area.remove(imageKey(hash, previous)).catch(() => undefined);
          await area.remove(cropKey(hash, previous)).catch(() => undefined);
        }
      }
    },
    async remove(workspace, fileId) {
      const hash = hashOf(workspace, fileId);
      latestRev.delete(hash);
      const prefix = prefixOf(hash);
      const toDelete: string[] = [];
      for await (const item of area.list()) {
        if (item.key.startsWith(prefix)) toDelete.push(item.key);
      }
      await Promise.all(toDelete.map((key) => area.remove(key).catch(() => undefined)));
    },
  };
}
