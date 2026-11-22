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
  const pending = new Map<string, { key: string; chunks: Buffer[]; begunAt: number }>();
  const facts = (bytes: Buffer): BlobFacts => ({ size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  function handle(id: string): PendingBlob {
    const entry = () => {
      const found = pending.get(id);
      if (!found) throw new WorkspaceError("not_found", "The upload is gone.");
      return found;
    };
    // What was last known of it stays readable after it is committed or given up.
    let last: PendingState = { key: entry().key, offset: entry().chunks.reduce((sum, chunk) => sum + chunk.length, 0), store: { id } };
    return {
      get state() { return last; },
      async write(bytes) {
        const target = entry();
        // What arrived before a write broke off is kept: the state says how much.
        for await (const chunk of bytes) {
          target.chunks.push(Buffer.from(chunk));
          last = { ...last, offset: last.offset + chunk.length };
        }
        return last;
      },
      async commit(expect) {
        const { key, chunks } = entry();
        const bytes = Buffer.concat(chunks);
        pending.delete(id);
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
      pending.set(id, { key: checkedKey(key), chunks: [], begunAt: Date.now() });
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
      return Readable.from([range ? found.bytes.subarray(range.start, range.end === undefined ? undefined : range.end + 1) : found.bytes]);
    },
    async stat(key) {
      const found = objects.get(checkedKey(key));
      return found && { key, size: found.bytes.length, modifiedAt: found.modifiedAt };
    },
    async copy(from, to) {
      const found = objects.get(checkedKey(from));
      if (!found) return undefined;
      const modifiedAt = Date.now();
      objects.set(checkedKey(to), { bytes: found.bytes, modifiedAt });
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
