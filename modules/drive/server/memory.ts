import type { WorkspaceFile } from "@open-workspace/core/files";
import type { FilesRepository, StoredContent } from "./repository.ts";

/*
 * The file catalog's store kept in memory: a second implementation of the repository, for tests and for trying
 * a module without a database. It keeps the same contract as the database's (testing.ts checks both).
 */
export interface MemoryOptions {
  /** A store that only reads: what would change it is refused, and Drive's commands are not offered. */
  readOnly?: boolean;
  /** Waits inside every call, so that a test can let other calls run in between. */
  pause?: () => Promise<void>;
}

export function memoryFiles(options: MemoryOptions = {}): FilesRepository {
  let files = new Map<string, { workspace: string; owner: string; file: WorkspaceFile }>();
  let contents = new Map<string, StoredContent>();
  const pause = options.pause ?? (async () => {});
  const writing = () => {
    if (options.readOnly) throw new Error("This store only reads.");
  };
  const store: FilesRepository = {
    readOnly: options.readOnly,
    async list(workspace, owner) {
      await pause();
      return [...files.values()].filter((entry) => entry.workspace === workspace && entry.owner === owner).map((entry) => structuredClone(entry.file));
    },
    async put(workspace, owner, file) {
      writing();
      await pause();
      const there = files.get(file.id);
      // An id names one file in the whole deployment: someone else's entry, or another organization's, is not replaced.
      if (there && (there.owner !== owner || there.workspace !== workspace)) return;
      files.set(file.id, { workspace, owner, file: structuredClone(file) });
    },
    async taken(ids) {
      await pause();
      return ids.filter((id) => files.has(id));
    },
    async remove(workspace, owner, ids) {
      writing();
      await pause();
      for (const id of ids) {
        const there = files.get(id);
        if (there?.owner !== owner || there.workspace !== workspace) continue;
        files.delete(id);
        contents.delete(id);
      }
    },
    async content(workspace, id) {
      await pause();
      const stored = files.get(id)?.workspace === workspace ? contents.get(id) : undefined;
      return stored && structuredClone(stored);
    },
    async putContent(workspace, id, content) {
      writing();
      await pause();
      if (files.get(id)?.workspace !== workspace) return;
      contents.set(id, structuredClone(content));
    },
    // All or nothing: what the change stored is put back when it fails.
    async atomically(change) {
      const before = { files: new Map(files), contents: new Map(contents) };
      try {
        return await change(store);
      } catch (error) {
        files = before.files;
        contents = before.contents;
        throw error;
      }
    },
  };
  return store;
}
