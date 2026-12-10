import { createHash } from "node:crypto";
import { buffer } from "node:stream/consumers";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { RenderedCover } from "./client.ts";

/*
 * Persistent server-side cover store (DS2).
 *
 * Each file's latest rendered cover lives in `BLOB_STORAGE.area("covers")` under two deterministic keys:
 *  - `c-<hash>-<revision>.png`: the rendered PNG bytes
 *  - `m-<hash>.json`: tiny pointer metadata `{ revision, key, crop, updatedAt }`
 *
 * Storing covers in `BLOB_STORAGE` means every device, user, search result, Product Home, and Chat link card
 * shares one server-side artifact without a database migration, across both local disk and S3 deployments.
 * Writing a new revision atomically commits the new PNG, swaps the pointer, and removes the previous PNG.
 */

export interface StoredCover extends RenderedCover {
  revision: number;
}

interface CoverMeta {
  revision: number;
  key: string;
  crop?: string;
  updatedAt: number;
}

export interface CoverStore {
  /** Returns true when any persisted cover exists for `(workspace, fileId)`. */
  has(workspace: string, fileId: string): Promise<boolean>;
  /** Reads the persisted cover if its stored revision matches `expectedRevision` (or any revision when omitted). */
  read(workspace: string, fileId: string, expectedRevision?: number): Promise<StoredCover | undefined>;
  /** Persists a newly rendered cover for `(workspace, fileId, revision)` and cleans up the previous revision blob. */
  write(workspace: string, fileId: string, revision: number, cover: RenderedCover): Promise<void>;
  /** Removes the persisted cover and pointer metadata for `(workspace, fileId)`. */
  remove(workspace: string, fileId: string): Promise<void>;
}

function hashOf(workspace: string, fileId: string): string {
  return createHash("sha256").update(`${workspace}\0${fileId}`).digest("hex").slice(0, 24);
}

const metaKey = (hash: string) => `m-${hash}.json`;
const imageKey = (hash: string, revision: number) => `c-${hash}-${Math.max(0, Math.trunc(revision))}.png`;

async function writeBlob(area: BlobStorage, key: string, bytes: Uint8Array): Promise<void> {
  const pending = await area.begin(key);
  try {
    await pending.write([bytes], { final: true });
    await pending.commit({
      size: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  } catch (error) {
    await pending.abort().catch(() => undefined);
    throw error;
  }
}

async function readMeta(area: BlobStorage, hash: string): Promise<CoverMeta | undefined> {
  try {
    const raw = await buffer(await area.read(metaKey(hash)));
    const parsed = JSON.parse(raw.toString("utf8")) as Partial<CoverMeta>;
    if (typeof parsed.revision === "number" && typeof parsed.key === "string") {
      return {
        revision: parsed.revision,
        key: parsed.key,
        ...(typeof parsed.crop === "string" ? { crop: parsed.crop } : {}),
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      };
    }
  } catch { /* missing or unreadable pointer */ }
  return undefined;
}

/** Persistent cover store backed by `BLOB_STORAGE.area("covers")`, or an in-memory fallback when no store is bound. */
export function createCoverStore(area?: BlobStorage): CoverStore {
  if (!area) {
    const memory = new Map<string, StoredCover>();
    return {
      async has(workspace, fileId) { return memory.has(hashOf(workspace, fileId)); },
      async read(workspace, fileId, expectedRevision) {
        const hit = memory.get(hashOf(workspace, fileId));
        if (!hit) return undefined;
        if (expectedRevision !== undefined && hit.revision !== expectedRevision) return undefined;
        return hit;
      },
      async write(workspace, fileId, revision, cover) {
        memory.set(hashOf(workspace, fileId), { ...cover, revision });
      },
      async remove(workspace, fileId) { memory.delete(hashOf(workspace, fileId)); },
    };
  }

  return {
    async has(workspace, fileId) {
      return Boolean(await area.stat(metaKey(hashOf(workspace, fileId))).catch(() => undefined));
    },
    async read(workspace, fileId, expectedRevision) {
      const hash = hashOf(workspace, fileId);
      const meta = await readMeta(area, hash);
      if (!meta) return undefined;
      if (expectedRevision !== undefined && meta.revision !== expectedRevision) return undefined;
      try {
        const bytes = await buffer(await area.read(meta.key));
        return { bytes, revision: meta.revision, ...(meta.crop ? { crop: meta.crop } : {}) };
      } catch {
        return undefined;
      }
    },
    async write(workspace, fileId, revision, cover) {
      const hash = hashOf(workspace, fileId);
      const previous = await readMeta(area, hash);
      const key = imageKey(hash, revision);
      await writeBlob(area, key, cover.bytes);
      const next: CoverMeta = {
        revision,
        key,
        ...(cover.crop ? { crop: cover.crop } : {}),
        updatedAt: Date.now(),
      };
      await writeBlob(area, metaKey(hash), Buffer.from(JSON.stringify(next), "utf8"));
      if (previous && previous.key !== key) {
        await area.remove(previous.key).catch(() => undefined);
      }
    },
    async remove(workspace, fileId) {
      const hash = hashOf(workspace, fileId);
      const meta = await readMeta(area, hash);
      await area.remove(metaKey(hash)).catch(() => undefined);
      if (meta?.key) await area.remove(meta.key).catch(() => undefined);
    },
  };
}
