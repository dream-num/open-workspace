import type { WorkspaceFile } from "@open-workspace/core/files";
import { defaultTeamDriveSettings, type TeamDrive, type TeamDriveMember } from "@open-workspace/core/team-drives";
import type { FileMark, FilesRepository, StoredConnection, StoredContent, StoredUpload } from "./repository.ts";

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
  let uploads = new Map<string, StoredUpload & { workspace: string }>();
  let connections = new Map<string, StoredConnection & { workspace: string }>();
  let marks = new Map<string, FileMark>();
  let drives = new Map<string, Pick<TeamDrive, "settings" | "locks" | "settingsVersion">>();
  let members = new Map<string, Map<string, TeamDriveMember["role"] | null>>();
  const hasDrive = (workspace: string, id: string) => drives.has(id) && files.get(id)?.workspace === workspace;
  const markKey = (workspace: string, user: string, file: string) => [workspace, user, file].join("\u0000");
  // A star and an opening are a person's mark, not the entry's.
  const unmarked = ({ starred: _starred, openedAt: _openedAt, ...file }: WorkspaceFile): WorkspaceFile => file;
  const pause = options.pause ?? (async () => {});
  const writing = () => {
    if (options.readOnly) throw new Error("This store only reads.");
  };
  const store: FilesRepository = {
    readOnly: options.readOnly,
    async createTeamDrive(workspace, id, creator) {
      writing();
      await pause();
      if (files.get(id)?.workspace !== workspace || drives.has(id)) throw new Error("The Drive cannot be registered.");
      drives.set(id, { settings: { ...defaultTeamDriveSettings }, locks: {}, settingsVersion: 0 });
      members.set(id, new Map([[creator, "manager"]]));
    },
    async teamDrives(workspace, user) {
      await pause();
      return [...drives].filter(([id]) => hasDrive(workspace, id)).map(([id, policy]) => {
        const { name, trashedAt } = files.get(id)!.file;
        const role = members.get(id)?.get(user);
        return { id, name, trashedAt, ...structuredClone(policy), ...(role ? { role } : {}), removed: role === null };
      });
    },
    async teamDriveMembers(workspace, id) {
      await pause();
      if (!hasDrive(workspace, id)) return [];
      return [...members.get(id)!].flatMap(([userId, role]) => role ? [{ userId, role }] : []);
    },
    async putTeamDriveMember(workspace, id, user, role) {
      writing();
      await pause();
      if (!hasDrive(workspace, id)) throw new Error("There is no such Drive in the organization.");
      members.set(id, new Map(members.get(id)).set(user, role));
    },
    async putTeamDriveSettings(workspace, { id, settings, locks, settingsVersion }) {
      writing();
      await pause();
      if (!hasDrive(workspace, id) || drives.get(id)?.settingsVersion !== settingsVersion) return false;
      drives.set(id, { settings: structuredClone(settings), locks: structuredClone(locks), settingsVersion: settingsVersion + 1 });
      return true;
    },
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
      files.set(id, { ...there, owner });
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
        for (const [key, upload] of uploads) if (upload.fileId === id) uploads.delete(key);
        drives.delete(id);
        members.delete(id);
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
    async putUpload(workspace, upload) {
      writing();
      await pause();
      if (files.get(upload.fileId)?.workspace !== workspace) return;
      uploads.set(upload.id, { ...structuredClone(upload), workspace });
    },
    async upload(workspace, id) {
      await pause();
      const found = uploads.get(id);
      if (!found || found.workspace !== workspace || !files.has(found.fileId)) return undefined;
      const { workspace: _workspace, ...upload } = structuredClone(found);
      return upload;
    },
    async advanceUpload(workspace, id, from, offset, state) {
      writing();
      await pause();
      const found = uploads.get(id);
      if (!found || found.workspace !== workspace || found.offset !== from) return false;
      uploads.set(id, { ...found, offset, state: structuredClone(state) });
      return true;
    },
    async removeUpload(workspace, id) {
      writing();
      await pause();
      if (uploads.get(id)?.workspace === workspace) uploads.delete(id);
    },
    async expiredUploads(before) {
      await pause();
      return [...uploads.values()].filter((upload) => upload.expiresAt < before || !files.has(upload.fileId)).map((upload) => structuredClone(upload));
    },
    async connections(workspace, user) {
      await pause();
      return [...connections.values()].filter((entry) => entry.workspace === workspace && entry.user === user)
        .sort((a, b) => a.createdAt - b.createdAt).map(({ workspace: _workspace, ...entry }) => structuredClone(entry));
    },
    async putConnection(workspace, connection) {
      writing();
      await pause();
      connections.set(connection.id, { ...structuredClone(connection), workspace });
    },
    async removeConnection(workspace, user, id) {
      writing();
      await pause();
      const found = connections.get(id);
      if (!found || found.workspace !== workspace || found.user !== user) return false;
      connections.delete(id);
      return true;
    },
    async referencedBlobs(keys) {
      await pause();
      const named = new Set([...contents.entries()].filter(([, stored]) => stored.kind === "bytes").map(([id, stored]) => stored.blob ?? id));
      return keys.filter((key) => named.has(key));
    },
    // All or nothing: what the change stored is put back when it fails.
    async atomically(change) {
      const before = { files: new Map(files), contents: new Map(contents), marks: new Map(marks), drives: new Map(drives), members: new Map(members), uploads: new Map(uploads), connections: new Map(connections) };
      try {
        return await change(store);
      } catch (error) {
        files = before.files;
        contents = before.contents;
        marks = before.marks;
        drives = before.drives;
        members = before.members;
        uploads = before.uploads;
        connections = before.connections;
        throw error;
      }
    },
  };
  return store;
}
