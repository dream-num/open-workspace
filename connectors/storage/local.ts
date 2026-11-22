import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, link, lstat, mkdir, open, readdir, rm, stat, utimes } from "node:fs/promises";
import { resolve } from "node:path";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { BlobFacts, BlobStorage, BlobStores, PendingBlob, PendingState, StoredBlob } from "@open-workspace/server-core/storage";
import { checkedKey, checkedRange, verify } from "@open-workspace/server-core/storage/memory";

/*
 * Bytes in a directory the application owns (NAS-01): one folder per area inside the data directory, one file per
 * key. A pending object is a file of `.pending` named by the upload, linked to its key once it is verified, so a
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
  const pendingAt = (key: string, id: string) => resolve(pendingFolder, `${checkedKey(id)}-${checkedKey(key)}`);

  async function publish(snapshot: string, key: string) {
    // The sweep grace interval starts at publication, even if the original bytes are old.
    const now = new Date();
    await utimes(snapshot, now, now);
    try { await link(snapshot, at(key)); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new WorkspaceError("conflict", "This object key has already been committed.");
      throw error;
    }
  }
  function handle(key: string, id: string, offset: number): PendingBlob {
    let state: PendingState = { key, offset, store: { id } };
    return {
      get state() { return state; },
      async write(bytes) {
        const file = await open(pendingAt(key, id), constants.O_APPEND | constants.O_WRONLY).catch((error: unknown) => {
          if (isMissing(error)) throw new WorkspaceError("not_found", "The upload is gone.");
          throw error;
        });
        try {
          // FileHandle.write may accept only a prefix. Advance the reported offset by exactly what it wrote.
          for await (const chunk of bytes) {
            let used = 0;
            while (used < chunk.length) {
              const { bytesWritten } = await file.write(chunk, used, chunk.length - used);
              used += bytesWritten;
              state = { ...state, offset: state.offset + bytesWritten };
            }
          }
        } finally {
          await file.close();
        }
        return state;
      },
      async commit(expect) {
        const path = pendingAt(key, id);
        // Freeze a separate inode: another handle that was already appending must never mutate committed bytes.
        const snapshot = resolve(pendingFolder, randomUUID());
        try {
          await copyFile(path, snapshot, constants.COPYFILE_EXCL);
          const facts = verify(await hashOf(snapshot), expect);
          await publish(snapshot, key);
          return facts;
        } catch (error) {
          if (isMissing(error)) throw new WorkspaceError("not_found", "The upload is gone.");
          throw error;
        } finally {
          await rm(snapshot, { force: true });
          await rm(path, { force: true });
        }
      },
      async abort() {
        await rm(pendingAt(key, id), { force: true });
      },
    };
  }

  return {
    granularity: 1,
    async begin(key) {
      checkedKey(key);
      const id = randomUUID();
      await mkdir(pendingFolder, { recursive: true });
      await (await open(pendingAt(key, id), "wx")).close();
      return handle(key, id, 0);
    },
    async resume(state) {
      const key = checkedKey(state.key);
      const id = String(state.store.id ?? "");
      // The file says what was kept: more than recorded when the process ended between a write and its record.
      const found = await stat(pendingAt(key, id)).catch((error: unknown) => {
        if (isMissing(error)) throw new WorkspaceError("not_found", "The upload is gone.");
        throw error;
      });
      return handle(key, id, found.size);
    },
    async read(key, range) {
      const path = at(key);
      if (range) checkedRange(range);
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error: unknown) => {
        if (isMissing(error) || (error as NodeJS.ErrnoException).code === "ELOOP") throw new WorkspaceError("not_found", `There are no bytes under ${key}.`);
        throw error;
      });
      try {
        const found = await file.stat();
        if (!found.isFile()) throw new WorkspaceError("not_found", `There are no bytes under ${key}.`);
        if (range && range.start >= found.size) throw new WorkspaceError("invalid_input", "The byte range starts beyond the last byte.");
        return file.createReadStream(range);
      } catch (error) {
        await file.close();
        throw error;
      }
    },
    async stat(key) {
      const found = await lstat(at(key)).catch((error: unknown) => { if (isMissing(error)) return undefined; throw error; });
      return found?.isFile() ? { key, size: found.size, modifiedAt: found.mtimeMs } : undefined;
    },
    async copy(from, to) {
      const source = at(from);
      const target = at(to);
      const snapshot = resolve(pendingFolder, randomUUID());
      try {
        if (!(await lstat(source)).isFile()) return undefined;
        await mkdir(pendingFolder, { recursive: true });
        await copyFile(source, snapshot, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        await publish(snapshot, to);
      } catch (error) {
        if (isMissing(error)) return undefined;
        throw error;
      } finally {
        await rm(snapshot, { force: true });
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
        const found = await lstat(resolve(folder, name)).catch((error: unknown) => { if (!isMissing(error)) throw error; return undefined; });
        // A file that went between the listing and now is not listed; a folder is not an object.
        if (found?.isFile()) yield { key: name, size: found.size, modifiedAt: found.mtimeMs };
      }
    },
    async abandon(before) {
      const names = await readdir(pendingFolder).catch((error: unknown) => { if (isMissing(error)) return [] as string[]; throw error; });
      let count = 0;
      for (const name of names) {
        const found = await lstat(resolve(pendingFolder, name)).catch((error: unknown) => { if (!isMissing(error)) throw error; return undefined; });
        if (found && found.mtimeMs < before) {
          await rm(resolve(pendingFolder, name), { force: true });
          count += 1;
        }
      }
      return count;
    },
  };
}
