import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { WorkspaceError } from "@open-workspace/core/errors";
import { BLOB_KEY, type BlobFacts, type BlobStorage, type BlobStores, type PendingBlob, type PendingState } from "./storage.ts";

/*
 * A store of bytes held in memory, for tests of the modules that keep bytes: it passes the same contract as the
 * data directory and the object store (storage.testing.ts), and keeps nothing once the process ends.
 */

export function checkedKey(key: string) {
  if (!BLOB_KEY.test(key)) throw new WorkspaceError("invalid_input", `${JSON.stringify(key)} is not a key a store keeps.`);
  return key;
}

/** Byte ranges are inclusive. A store clips the end at EOF and refuses a start beyond the last byte. */
export function checkedRange(range: { start: number; end?: number }) {
  if (!Number.isSafeInteger(range.start) || range.start < 0 ||
    (range.end !== undefined && (!Number.isSafeInteger(range.end) || range.end < range.start))) {
    throw new WorkspaceError("invalid_input", "The byte range is invalid.");
  }
}

/** Refuses a commit whose bytes are not the ones announced. */
export function verify(facts: BlobFacts, expect: Partial<BlobFacts> = {}) {
  if (expect.size !== undefined && facts.size !== expect.size) {
    throw new WorkspaceError("invalid_input", `${facts.size} bytes arrived where ${expect.size} were announced.`);
  }
  if (expect.sha256 !== undefined && facts.sha256 !== expect.sha256.toLowerCase()) {
    throw new WorkspaceError("invalid_input", "The bytes that arrived are not the ones announced: their SHA-256 differs.");
  }
  return facts;
}

const missing = (key: string) => new WorkspaceError("not_found", `There are no bytes under ${key}.`);

export function memoryBlobStores(): BlobStores {
  const areas = new Map<string, BlobStorage>();
  return {
    kind: "local",
    where: "memory",
    area(name) {
      checkedKey(name);
      let area = areas.get(name);
      if (!area) areas.set(name, area = memoryArea());
      return area;
    },
    async ping() {},
    async close() {},
  };
}

function memoryArea(): BlobStorage {
  const objects = new Map<string, { bytes: Buffer; modifiedAt: number }>();
  const pending = new Map<string, { key: string; chunks: Buffer[]; begunAt: number; offset: number; writing: boolean }>();
  const facts = (bytes: Buffer): BlobFacts => ({ size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  function handle(id: string): PendingBlob {
    const entry = () => {
      const found = pending.get(id);
      if (!found) throw new WorkspaceError("not_found", "The upload is gone.");
      return found;
    };
    const upload = entry();
    const state = (): PendingState => ({ key: upload.key, offset: upload.offset, store: { id } });
    const idle = () => {
      const target = entry();
      if (target.writing) throw new WorkspaceError("conflict", "A write to this upload is in progress.");
      return target;
    };
    return {
      get state() { return state(); },
      async write(bytes) {
        const target = idle();
        target.writing = true;
        try {
          for await (const chunk of bytes) {
            entry();
            target.chunks.push(Buffer.from(chunk));
            target.offset += chunk.length;
          }
          entry();
          return state();
        } finally {
          target.writing = false;
        }
      },
      async commit(expect) {
        const { key, chunks } = idle();
        pending.delete(id);
        if (objects.has(key)) throw new WorkspaceError("conflict", "The destination already contains a committed object.");
        const bytes = Buffer.concat(chunks);
        const made = verify(facts(bytes), expect);
        objects.set(key, { bytes, modifiedAt: Date.now() });
        return made;
      },
      async abort() { pending.delete(id); },
    };
  }
  return {
    granularity: 1,
    async begin(key) {
      const id = randomUUID();
      pending.set(id, { key: checkedKey(key), chunks: [], begunAt: Date.now(), offset: 0, writing: false });
      return handle(id);
    },
    async resume(state) {
      const id = String(state.store.id);
      if (pending.get(id)?.key !== state.key) throw new WorkspaceError("not_found", "The upload is gone.");
      return handle(id);
    },
    async read(key, range) {
      const found = objects.get(checkedKey(key));
      if (!found) throw missing(key);
      if (range) {
        checkedRange(range);
        if (range.start >= found.bytes.length) throw new WorkspaceError("invalid_input", "The byte range starts beyond the last byte.");
      }
      const bytes = range ? found.bytes.subarray(range.start, range.end === undefined ? undefined : range.end + 1) : found.bytes;
      return Readable.from([Buffer.from(bytes)]);
    },
    async stat(key) {
      const found = objects.get(checkedKey(key));
      return found && { key, size: found.bytes.length, modifiedAt: found.modifiedAt };
    },
    async copy(from, to) {
      checkedKey(to);
      const found = objects.get(checkedKey(from));
      if (!found) return undefined;
      const modifiedAt = Date.now();
      if (objects.has(to)) throw new WorkspaceError("conflict", "The destination already contains a committed object.");
      objects.set(to, { bytes: found.bytes, modifiedAt });
      return { key: to, size: found.bytes.length, modifiedAt };
    },
    async remove(key) { objects.delete(checkedKey(key)); },
    async *list() {
      for (const [key, { bytes, modifiedAt }] of objects) yield { key, size: bytes.length, modifiedAt };
    },
    async abandon(before) {
      let count = 0;
      for (const [id, entry] of pending) if (entry.begunAt < before) { pending.delete(id); count += 1; }
      return count;
    },
  };
}
