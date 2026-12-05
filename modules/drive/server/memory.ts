import type { LabelDefinition } from "@open-workspace/core/document-management";
import type { WorkspaceFile } from "@open-workspace/core/files";
import { defaultTeamDriveSettings, type TeamDrive, type TeamDriveMember } from "@open-workspace/core/team-drives";
import type { FileMark, FilesRepository, StoredContent, StoredDraft, StoredFileLabel, StoredOrganizePlan, StoredUpload } from "./repository.ts";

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
  let firstDayWithdrawals = new Set<string>();
  let minutesDocuments = new Map<string, string>();
  let firstDayPairs = new Map<string, { guide: string; checklist: string }>();
  const pairKey = (workspace: string, user: string) => JSON.stringify([workspace, user]);
  let files = new Map<string, { workspace: string; owner: string; file: WorkspaceFile }>();
  let contents = new Map<string, StoredContent>();
  let marks = new Map<string, FileMark>();
  let drives = new Map<string, Pick<TeamDrive, "settings" | "locks" | "settingsVersion">>();
  let members = new Map<string, Map<string, TeamDriveMember["role"] | null>>();
  let uploads = new Map<string, StoredUpload>();
  let drafts = new Map<string, StoredDraft & { workspace: string }>();
  let labelDefs = new Map<string, LabelDefinition & { workspace: string }>();
  let fileLabelMap = new Map<string, StoredFileLabel & { workspace: string }>();
  let organizePlans = new Map<string, StoredOrganizePlan & { workspace: string }>();
  const organizePlanKey = (workspace: string, id: string) => [workspace, id].join("\u0000");
  const labelDefKey = (workspace: string, id: string) => [workspace, id].join("\u0000");
  const fileLabelKey = (workspace: string, fileId: string, labelId: string) => [workspace, fileId, labelId].join("\u0000");
  const draftKey = (workspace: string, file: string, owner: string) => [workspace, file, owner].join("\u0000");
  const uploadOf = (workspace: string, id: string) => uploads.get(id)?.workspace === workspace ? uploads.get(id) : undefined;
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
    async firstDayOwners(workspace, after, limit) {
      return [...firstDayPairs.keys()].filter(key => !firstDayWithdrawals.has(key))
        .map(key => JSON.parse(key) as [string, string]).filter(([org, user]) => org === workspace && user > after)
        .map(([, user]) => user).sort().slice(0, limit);
    },
    async firstDayWithdrawn(workspace, user) {
      return firstDayWithdrawals.has(pairKey(workspace, user));
    },
    async withdrawFirstDay(workspace, user) {
      writing();
      firstDayWithdrawals.add(pairKey(workspace, user));
    },
    async minutesDocument(workspace, user, summary, revision) {
      return minutesDocuments.get(JSON.stringify([workspace, user, summary, revision]));
    },
    async rememberMinutesDocument(workspace, user, summary, revision, file) {
      writing();
      const key = JSON.stringify([workspace, user, summary, revision]);
      if (minutesDocuments.has(key) || [...minutesDocuments.values()].includes(file)) throw new Error("This minutes document is already associated.");
      minutesDocuments.set(key, file);
    },
    async firstDayPair(workspace, user) {
      return firstDayPairs.get(pairKey(workspace, user));
    },
    async claimFirstDayPair(workspace, user, pair) {
      writing();
      const key = pairKey(workspace, user);
      if (firstDayWithdrawals.has(key) || firstDayPairs.has(key)) return false;
      firstDayPairs.set(key, { ...pair });
      return true;
    },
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
    async catalogIds(workspace, after, limit) {
      await pause();
      return [...files.values()].filter(entry => entry.workspace === workspace && entry.file.id > after).map(entry => entry.file.id).sort().slice(0, limit);
    },
    async catalog(workspace, ids) {
      await pause();
      const included = new Set<string>();
      for (const id of ids ?? []) {
        for (let current: string | null = id; current !== null && !included.has(current);) {
          const entry = files.get(current);
          if (entry?.workspace !== workspace) break;
          included.add(current);
          current = entry.file.parentId;
        }
      }
      return [...files.values()].filter(entry => entry.workspace === workspace && (!ids || included.has(entry.file.id)))
        .map(entry => ({ ...structuredClone(entry.file), owner: entry.owner }));
    },
    async put(workspace, owner, file) {
      writing();
      await pause();
      const there = files.get(file.id);
      // An id names one file in the whole deployment: another organization's entry is not replaced.
      if (there && there.workspace !== workspace) return;
      const { owner: _owner, ownerName: _name, ...entry } = file as WorkspaceFile & { owner?: string; ownerName?: string };
      // Where a mounted file is kept is written with the entry and never changed by a later one.
      const { source: given, ...kept } = unmarked(entry);
      const source = there ? there.file.source : given;
      files.set(file.id, { workspace, owner: there?.owner ?? owner, file: structuredClone({ ...kept, ...(source ? { source } : {}) }) });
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
      const reserved = new Set([...firstDayPairs.values()].flatMap(({ guide, checklist }) => [guide, checklist]));
      for (const file of minutesDocuments.values()) reserved.add(file);
      return ids.filter((id) => files.has(id) || reserved.has(id));
    },
    async remove(workspace, ids) {
      writing();
      await pause();
      for (const id of ids) {
        if (files.get(id)?.workspace !== workspace) continue;
        files.delete(id);
        contents.delete(id);
        drives.delete(id);
        members.delete(id);
        for (const key of marks.keys()) if (key.startsWith(`${workspace}\u0000`) && key.endsWith(`\u0000${id}`)) marks.delete(key);
        for (const [key, draft] of drafts) if (draft.workspace === workspace && draft.fileId === id) drafts.delete(key);
        for (const [key, assigned] of fileLabelMap) if (assigned.workspace === workspace && assigned.fileId === id) fileLabelMap.delete(key);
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
    async referencedBlobs(keys) {
      await pause();
      const named = new Set([...contents.entries()].filter(([, stored]) => stored.kind === "bytes").map(([id, stored]) => stored.blob ?? id));
      return keys.filter((key) => named.has(key));
    },
    async putUpload(upload) {
      writing();
      await pause();
      if (uploads.has(upload.id)) throw new Error("There is already an upload with this id.");
      uploads.set(upload.id, structuredClone(upload));
    },
    async upload(workspace, id) {
      await pause();
      const found = uploadOf(workspace, id);
      return found && structuredClone(found);
    },
    async claimUpload(workspace, id, writer, now, until, clearPersonalUpload) {
      writing();
      await pause();
      const found = uploadOf(workspace, id);
      if (!found || found.finishedAt !== undefined) return false;
      if (found.writer && found.writer !== writer && (found.writingUntil ?? 0) > now) return false;
      const entry = found.entry && { ...found.entry };
      if (entry && clearPersonalUpload) delete entry.personalUpload;
      uploads.set(id, { ...found, ...(entry ? { entry } : {}), writer, writingUntil: until });
      return true;
    },
    async recordUpload(workspace, id, writer, kept) {
      writing();
      await pause();
      const found = uploadOf(workspace, id);
      if (!found || found.writer !== writer) return false;
      const { writer: _writer, writingUntil: _until, ...rest } = found;
      uploads.set(id, { ...rest, received: kept.received, pending: structuredClone(kept.pending) });
      return true;
    },
    async finishUpload(workspace, id, writer, at) {
      writing();
      await pause();
      const found = uploadOf(workspace, id);
      if (!found || found.writer !== writer || found.finishedAt !== undefined) return false;
      const { writer: _writer, writingUntil: _until, ...rest } = found;
      uploads.set(id, { ...rest, received: found.size, finishedAt: at });
      return true;
    },
    async removeUpload(workspace, id) {
      writing();
      await pause();
      if (uploadOf(workspace, id)) uploads.delete(id);
    },
    async expiredUploads(now, limit) {
      await pause();
      return [...uploads.values()].filter((upload) => upload.expiresAt < now)
        .sort((a, b) => a.expiresAt - b.expiresAt || (a.id < b.id ? -1 : 1)).slice(0, limit).map((upload) => structuredClone(upload));
    },
    async putDraft(workspace, draft) {
      writing();
      await pause();
      if (files.get(draft.fileId)?.workspace !== workspace) throw new Error("There is no such file in the organization.");
      drafts.set(draftKey(workspace, draft.fileId, draft.owner), { ...structuredClone(draft), workspace });
    },
    async draft(workspace, fileId, owner) {
      await pause();
      const found = drafts.get(draftKey(workspace, fileId, owner));
      if (!found) return undefined;
      const { workspace: _workspace, ...draft } = structuredClone(found);
      return draft;
    },
    async drafts(workspace, owner) {
      await pause();
      return [...drafts.values()].filter((draft) => draft.workspace === workspace && draft.owner === owner)
        .sort((a, b) => b.keptAt - a.keptAt || (a.fileId < b.fileId ? -1 : 1))
        .map(({ workspace: _workspace, ...draft }) => structuredClone(draft));
    },
    async removeDraft(workspace, fileId, owner) {
      writing();
      await pause();
      return drafts.delete(draftKey(workspace, fileId, owner));
    },
    async contentSizes(workspace) {
      await pause();
      const result: Record<string, number> = {};
      for (const [id, entry] of files) {
        if (entry.workspace !== workspace) continue;
        const stored = contents.get(id);
        if (!stored) continue;
        result[id] = stored.kind === "bytes"
          ? (stored.size ?? entry.file.size ?? 0)
          : Buffer.byteLength(stored.body ?? "", "utf8");
      }
      return result;
    },
    async draftSizes(workspace) {
      await pause();
      let count = 0;
      let totalBytes = 0;
      const byUser: Record<string, number> = {};
      for (const draft of drafts.values()) {
        if (draft.workspace !== workspace) continue;
        const bytes = Buffer.byteLength(draft.body ?? "", "utf8");
        count += 1;
        totalBytes += bytes;
        byUser[draft.owner] = (byUser[draft.owner] ?? 0) + bytes;
      }
      return { count, totalBytes, byUser };
    },
    async labelDefinitions(workspace, includeArchived = false) {
      await pause();
      return [...labelDefs.values()]
        .filter((entry) => entry.workspace === workspace && (includeArchived || entry.state === "active"))
        .sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1))
        .map(({ workspace: _workspace, ...def }) => structuredClone(def));
    },
    async labelDefinition(workspace, id) {
      await pause();
      const found = labelDefs.get(labelDefKey(workspace, id));
      if (!found) return undefined;
      const { workspace: _workspace, ...def } = structuredClone(found);
      return def;
    },
    async createLabelDefinition(workspace, definition) {
      writing();
      await pause();
      const key = labelDefKey(workspace, definition.id);
      if (labelDefs.has(key)) throw new Error("A label with this id already exists.");
      labelDefs.set(key, { ...structuredClone(definition), workspace });
    },
    async updateLabelDefinition(workspace, definition, expectedVersion) {
      writing();
      await pause();
      const key = labelDefKey(workspace, definition.id);
      const current = labelDefs.get(key);
      if (!current || current.version !== expectedVersion) return false;
      labelDefs.set(key, { ...structuredClone(definition), workspace });
      return true;
    },
    async fileLabels(workspace, fileId) {
      await pause();
      return [...fileLabelMap.values()]
        .filter((entry) => entry.workspace === workspace && entry.fileId === fileId)
        .sort((a, b) => a.labelId.localeCompare(b.labelId))
        .map(({ workspace: _workspace, ...record }) => structuredClone(record));
    },
    async allFileLabels(workspace) {
      await pause();
      return [...fileLabelMap.values()]
        .filter((entry) => entry.workspace === workspace)
        .sort((a, b) => a.fileId.localeCompare(b.fileId) || a.labelId.localeCompare(b.labelId))
        .map(({ workspace: _workspace, ...record }) => structuredClone(record));
    },
    async putFileLabel(workspace, record) {
      writing();
      await pause();
      if (files.get(record.fileId)?.workspace !== workspace) throw new Error("There is no such file in the organization.");
      if (!labelDefs.has(labelDefKey(workspace, record.labelId))) throw new Error("There is no such label in the organization.");
      fileLabelMap.set(fileLabelKey(workspace, record.fileId, record.labelId), { ...structuredClone(record), workspace });
    },
    async removeFileLabel(workspace, fileId, labelId) {
      writing();
      await pause();
      return fileLabelMap.delete(fileLabelKey(workspace, fileId, labelId));
    },
    async putOrganizePlan(workspace, plan) {
      writing();
      await pause();
      organizePlans.set(organizePlanKey(workspace, plan.id), { ...structuredClone(plan), workspace });
    },
    async organizePlan(workspace, id) {
      await pause();
      const found = organizePlans.get(organizePlanKey(workspace, id));
      if (!found) return undefined;
      const { workspace: _workspace, ...plan } = structuredClone(found);
      return plan;
    },
    async updateOrganizePlanStatus(workspace, id, userId, fromStatus, toStatus, now, appliedAt) {
      writing();
      await pause();
      const key = organizePlanKey(workspace, id);
      const found = organizePlans.get(key);
      if (!found || found.userId !== userId || found.status !== fromStatus || found.expiresAt <= now) return false;
      organizePlans.set(key, { ...found, status: toStatus, ...(appliedAt !== undefined ? { appliedAt } : {}) });
      return true;
    },
    // All or nothing: what the change stored is put back when it fails.
    async atomically(change) {
      const before = { minutesDocuments: new Map(minutesDocuments), firstDayWithdrawals: new Set(firstDayWithdrawals), firstDayPairs: new Map(firstDayPairs), files: new Map(files), contents: new Map(contents), marks: new Map(marks), drives: new Map(drives), members: new Map(members), uploads: new Map(uploads), drafts: new Map(drafts), labelDefs: new Map(labelDefs), fileLabelMap: new Map(fileLabelMap), organizePlans: new Map(organizePlans) };
      try {
        return await change(store);
      } catch (error) {
        firstDayWithdrawals = before.firstDayWithdrawals;
        minutesDocuments = before.minutesDocuments;
        firstDayPairs = before.firstDayPairs;
        files = before.files;
        contents = before.contents;
        marks = before.marks;
        drives = before.drives;
        members = before.members;
        uploads = before.uploads;
        drafts = before.drafts;
        labelDefs = before.labelDefs;
        fileLabelMap = before.fileLabelMap;
        organizePlans = before.organizePlans;
        throw error;
      }
    },
  };
  return store;
}
