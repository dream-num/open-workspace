import { createHash } from "node:crypto";
import { buffer } from "node:stream/consumers";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { CoverImageType, RenderedCover } from "./client.ts";

/*
 * Persistent server-side cover store (DS2).
 *
 * Every key in `BLOB_STORAGE` is write-once (`platform/server-core/src/storage.ts`). Each rendered cover is
 * therefore stored under immutable revision-scoped keys in `BLOB_STORAGE.area("covers")`:
 *  - `c-<hash>-<revision>.webp` (or `.png`): rendered cover bytes
 *  - `c-<hash>-<revision>.crop`: optional `left,top,width,height` crop box (written BEFORE the image)
 *
 * Because keys are immutable per `(workspace, fileId, revision)`, concurrent writers across cluster nodes are
 * idempotent (a `conflict` error means the exact revision was already committed), `read` is O(1) with zero
 * pointer contention, older revisions are swept monotonically on write, and `sweepStale()` cleans up any
 * older revisions left across process restarts in one linear pass.
 */

export interface StoredCover extends RenderedCover {
  revision: number;
}

export interface CoverStore {
  /** Returns true when any persisted cover exists for `(workspace, fileId)`. */
  has(workspace: string, fileId: string): Promise<boolean>;
  /** Reads the persisted cover for `(workspace, fileId, expectedRevision)`. */
  read(workspace: string, fileId: string, expectedRevision: number, kind?: string): Promise<StoredCover | undefined>;
  /** Persists a newly rendered cover for `(workspace, fileId, revision)` and removes any previous revision's blobs. */
  write(workspace: string, fileId: string, revision: number, cover: RenderedCover, kind?: string): Promise<void>;
  /** Removes all persisted cover blobs for `(workspace, fileId)`. */
  remove(workspace: string, fileId: string): Promise<void>;
  /** Removes stale older revisions left across restarts, keeping only the highest revision per file hash. */
  sweepStale(): Promise<number>;
}

function hashOf(workspace: string, fileId: string): string {
  return createHash("sha256").update(`${workspace}\0${fileId}`).digest("hex").slice(0, 24);
}

const prefixOf = (hash: string) => `c-${hash}-`;
const extOf = (contentType: CoverImageType) => (contentType === "image/webp" ? "webp" : "png");
const imageKey = (hash: string, revision: number, ext: "webp" | "png") => `c-${hash}-${Math.max(0, Math.trunc(revision))}.${ext}`;
const cropKey = (hash: string, revision: number) => `c-${hash}-${Math.max(0, Math.trunc(revision))}.crop`;

// A saved form's revision stays the same when its renderer gains headers. Keep the file prefix for purges.
const layoutKey = (hash: string, kind?: string) => kind === "form" ? hash + "-form2" : hash;
const COVER_KEY_PATTERN = /^c-([0-9a-f]{24})-(?:form2-)?(\d+)\.(webp|png|crop)$/;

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
      async sweepStale() { return 0; },
    };
  }

  // Tracks the highest revision seen in this process so old revisions are removed in O(1) without listing.
  const latestRev = new Map<string, number>();

  return {
    async has(workspace, fileId) {
      const hash = hashOf(workspace, fileId);
      const prefix = prefixOf(hash);
      for await (const item of area.list()) {
        if (item.key.startsWith(prefix) && (item.key.endsWith(".webp") || item.key.endsWith(".png"))) return true;
      }
      latestRev.delete(hash);
      latestRev.delete(layoutKey(hash, "form"));
      return false;
    },
    async read(workspace, fileId, expectedRevision, kind) {
      const hash = layoutKey(hashOf(workspace, fileId), kind);
      const rev = Math.max(0, Math.trunc(expectedRevision));
      let bytes: Buffer | undefined;
      let contentType: CoverImageType = "image/png";
      // Prefer WebP when present, falling back to PNG for native Univer covers and pre-existing cached covers.
      for (const candidate of [["webp", "image/webp"], ["png", "image/png"]] as const) {
        try {
          bytes = await buffer(await area.read(imageKey(hash, rev, candidate[0])));
          contentType = candidate[1];
          break;
        } catch { /* try next format */ }
      }
      if (!bytes) return undefined;
      let crop: string | undefined;
      try {
        const rawCrop = (await buffer(await area.read(cropKey(hash, rev)))).toString("utf8").trim();
        if (/^\d+,\d+,[1-9]\d*,[1-9]\d*$/.test(rawCrop)) crop = rawCrop;
      } catch { /* no crop sidecar */ }
      const previous = latestRev.get(hash);
      if (previous === undefined || rev > previous) latestRev.set(hash, rev);
      return { bytes, contentType, revision: rev, ...(crop ? { crop } : {}) };
    },
    async write(workspace, fileId, revision, cover, kind) {
      const fileHash = hashOf(workspace, fileId);
      const hash = layoutKey(fileHash, kind);
      const rev = Math.max(0, Math.trunc(revision));
      const previous = latestRev.get(hash);
      // Write optional crop sidecar BEFORE the image so the image acts as the atomic visibility marker.
      if (cover.crop) {
        await writeOnceBlob(area, cropKey(hash, rev), Buffer.from(cover.crop, "utf8"));
      }
      await writeOnceBlob(area, imageKey(hash, rev, extOf(cover.contentType)), cover.bytes);
      if (kind === "form" && previous === undefined) await area.remove(imageKey(fileHash, rev, "webp")).catch(() => undefined);
      // Advance `latestRev` monotonically so an out-of-order older render never deletes a newer revision.
      if (previous === undefined || rev > previous) {
        latestRev.set(hash, rev);
        if (previous !== undefined) {
          await area.remove(imageKey(hash, previous, "webp")).catch(() => undefined);
          await area.remove(imageKey(hash, previous, "png")).catch(() => undefined);
          await area.remove(cropKey(hash, previous)).catch(() => undefined);
        }
      }
    },
    async remove(workspace, fileId) {
      const hash = hashOf(workspace, fileId);
      latestRev.delete(hash);
      latestRev.delete(layoutKey(hash, "form"));
      const prefix = prefixOf(hash);
      const toDelete: string[] = [];
      for await (const item of area.list()) {
        if (item.key.startsWith(prefix)) toDelete.push(item.key);
      }
      await Promise.all(toDelete.map((key) => area.remove(key).catch(() => undefined)));
    },
    async sweepStale() {
      const maxByHash = new Map<string, number>();
      const entries: { key: string; hash: string; rev: number }[] = [];
      for await (const item of area.list()) {
        const match = COVER_KEY_PATTERN.exec(item.key);
        if (!match) continue;
        const hash = match[1]!;
        const rev = Number(match[2]);
        const ext = match[3]!;
        entries.push({ key: item.key, hash, rev });
        // Only actual images advance the latest revision watermark for a file.
        if (ext === "webp" || ext === "png") {
          const current = maxByHash.get(hash);
          if (current === undefined || rev > current) maxByHash.set(hash, rev);
        }
      }
      let removed = 0;
      for (const entry of entries) {
        const latest = maxByHash.get(entry.hash);
        if (latest !== undefined && entry.rev < latest) {
          try {
            await area.remove(entry.key);
            removed++;
          } catch { /* ignore concurrent removal */ }
        }
      }
      return removed;
    },
  };
}
