import type { WorkspaceFile } from "@open-workspace/core/files";
import type { FileMark, FilesRepository, StoredContent } from "./repository.ts";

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
  let marks = new Map<string, FileMark>();
  const markKey = (workspace: string, user: string, file: string) => [workspace, user, file].join("\u0000");
  // A star and an opening are a person's mark, not the entry's.
  const unmarked = ({ starred: _starred, openedAt: _openedAt, ...file }: WorkspaceFile): WorkspaceFile => file;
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
    async catalog(workspace) {
      await pause();
      return [...files.values()].filter((entry) => entry.workspace === workspace).map((entry) => ({ ...structuredClone(entry.file), owner: entry.owner }));
    },
    async put(workspace, owner, file) {
      writing();
      await pause();
      const there = files.get(file.id);
      // An id names one file in the whole deployment: another organization's entry is not replaced.
      if (there && there.workspace !== workspace) return;
      const { owner: _owner, ownerName: _name, ...entry } = file as WorkspaceFile & { owner?: string; ownerName?: string };
      files.set(file.id, { workspace, owner: there?.owner ?? owner, file: structuredClone(unmarked(entry)) });
    },
    async setOwner(workspace, id, owner) {
      writing();
      await pause();
      const there = files.get(id);
      if (!there || there.workspace !== workspace) return false;
      there.owner = owner;
      return true;
    },
    async taken(ids) {
      await pause();
      return ids.filter((id) => files.has(id));
    },
    async remove(workspace, ids) {
      writing();
      await pause();
      for (const id of ids) {
        if (files.get(id)?.workspace !== workspace) continue;
        files.delete(id);
        contents.delete(id);
        for (const key of marks.keys()) if (key.startsWith(`${workspace}\u0000`) && key.endsWith(`\u0000${id}`)) marks.delete(key);
      }
    },
    async marks(workspace, user) {
      await pause();
      const found: Record<string, FileMark> = {};
      for (const [key, mark] of marks) {
        const [inWorkspace, of, file] = key.split("\u0000");
        if (inWorkspace === workspace && of === user) found[file] = structuredClone(mark);
      }
      return found;
    },
    async putMark(workspace, user, file, mark) {
      writing();
      await pause();
      if (files.get(file)?.workspace !== workspace) return;
      const key = markKey(workspace, user, file);
      const merged = { ...marks.get(key), ...mark };
      marks.set(key, Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined && value !== false)) as FileMark);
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
      const before = { files: new Map(files), contents: new Map(contents), marks: new Map(marks) };
      try {
        return await change(store);
      } catch (error) {
        files = before.files;
        contents = before.contents;
        marks = before.marks;
        throw error;
      }
    },
  };
  return store;
}
