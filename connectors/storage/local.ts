import { createHash, randomUUID, type Hash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { BlobFacts, BlobStorage, BlobStores, PendingBlob, PendingState, StoredBlob } from "@open-workspace/server-core/storage";
import { checkedKey, verify } from "@open-workspace/server-core/storage/memory";

/*
 * Bytes in a directory the application owns (NAS-01): one folder per area inside the data directory, one file per
 * key. A pending object is a file of `.pending` named by the upload, renamed to its key once it is verified, so a
 * key never names half a file. The folders a module had before this store keep their place: Drive's bytes stay in
 * `.data/blobs`. Nothing outside the workspace is meant to change these files (NAS-03).
 */

const PENDING = ".pending";
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

/** The SHA-256 of a file, read through once. */
async function hashOf(path: string): Promise<BlobFacts> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
    size += (chunk as Buffer).length;
  }
  return { size, sha256: hash.digest("hex") };
}

export function localBlobStores(directory: string): BlobStores {
  const root = resolve(directory);
  return {
    kind: "local",
    where: root,
    area: (name) => localArea(resolve(root, checkedKey(name))),
    async ping() {
      await mkdir(root, { recursive: true });
    },
    async close() {},
  };
}

function localArea(folder: string): BlobStorage {
  const pendingFolder = resolve(folder, PENDING);
  const at = (key: string) => resolve(folder, checkedKey(key));
  const pendingAt = (id: string) => resolve(pendingFolder, checkedKey(id));

  /**
   * A pending file. `hash` holds the SHA-256 of what was written while this handle was open from the first byte;
   * a handle picked up again from a recorded state has none, and the file is read through at the commit instead.
   */
  function handle(key: string, id: string, offset: number, hash: Hash | undefined): PendingBlob {
    let state: PendingState = { key, offset, store: { id } };
    return {
      get state() { return state; },
      async write(bytes) {
        const file = await open(pendingAt(id), "a").catch((error: unknown) => {
          if (isMissing(error)) throw new WorkspaceError("not_found", "The upload is gone.");
          throw error;
        });
        try {
          // One chunk at a time, so that the offset and the hash count exactly what reached the file.
          for await (const chunk of bytes) {
            await file.write(chunk);
            hash?.update(chunk);
            state = { ...state, offset: state.offset + chunk.length };
          }
        } finally {
          await file.close();
        }
        return state;
      },
      async commit(expect) {
        const path = pendingAt(id);
        let facts: BlobFacts;
        try {
          facts = hash ? { size: state.offset, sha256: hash.digest("hex") } : await hashOf(path);
        } catch (error) {
          if (isMissing(error)) throw new WorkspaceError("not_found", "The upload is gone.");
          throw error;
        }
        hash = undefined;
        try {
          verify(facts, expect);
        } catch (error) {
          await rm(path, { force: true });
          throw error;
        }
        await rename(path, at(key));
        return facts;
      },
      async abort() {
        await rm(pendingAt(id), { force: true });
      },
    };
  }

  return {
    granularity: 1,
    async begin(key) {
      checkedKey(key);
      const id = randomUUID();
      await mkdir(pendingFolder, { recursive: true });
      await (await open(pendingAt(id), "wx")).close();
      return handle(key, id, 0, createHash("sha256"));
    },
    async resume(state) {
      const id = String(state.store.id ?? "");
      // The file says what was kept: more than recorded when the process ended between a write and its record.
      const found = await stat(pendingAt(id)).catch((error: unknown) => {
        if (isMissing(error)) throw new WorkspaceError("not_found", "The upload is gone.");
        throw error;
      });
      return handle(checkedKey(state.key), id, found.size, undefined);
    },
    async read(key, range) {
      const path = at(key);
      const found = await stat(path).catch((error: unknown) => {
        if (isMissing(error)) throw new WorkspaceError("not_found", `There are no bytes under ${key}.`);
        throw error;
      });
      if (!found.isFile()) throw new WorkspaceError("not_found", `There are no bytes under ${key}.`);
      return createReadStream(path, range ? { start: range.start, ...(range.end === undefined ? {} : { end: range.end }) } : {});
    },
    async stat(key) {
      const found = await stat(at(key)).catch((error: unknown) => { if (isMissing(error)) return undefined; throw error; });
      return found?.isFile() ? { key, size: found.size, modifiedAt: found.mtimeMs } : undefined;
    },
    async copy(from, to) {
      const source = at(from);
      const target = at(to);
      try {
        await copyFile(source, target);
      } catch (error) {
        if (isMissing(error)) return undefined;
        throw error;
      }
      const found = await stat(target);
      return { key: to, size: found.size, modifiedAt: found.mtimeMs };
    },
    async remove(key) {
      await rm(at(key), { force: true });
    },
    async *list(): AsyncIterable<StoredBlob> {
      const names = await readdir(folder).catch((error: unknown) => { if (isMissing(error)) return [] as string[]; throw error; });
      for (const name of names.sort()) {
        if (name.startsWith(".")) continue;
        const found = await stat(resolve(folder, name)).catch(() => undefined);
        // A file that went between the listing and now is not listed; a folder is not an object.
        if (found?.isFile()) yield { key: name, size: found.size, modifiedAt: found.mtimeMs };
      }
    },
    async abandon(before) {
      const names = await readdir(pendingFolder).catch((error: unknown) => { if (isMissing(error)) return [] as string[]; throw error; });
      let count = 0;
      for (const name of names) {
        const found = await stat(resolve(pendingFolder, name)).catch(() => undefined);
        if (found && found.mtimeMs < before) {
          await rm(resolve(pendingFolder, name), { force: true });
          count += 1;
        }
      }
      return count;
    },
  };
}
