import type { LabelDefinition } from "@open-workspace/core/document-management";
import type { WorkspaceFile } from "@open-workspace/core/files";
import {
  defaultTeamDriveSettings, normalizeTeamDriveGovernance,
  type DrivePublishSubmission, type TeamDrive, type TeamDriveGovernance, type TeamDriveMember,
} from "@open-workspace/core/team-drives";
import type {
  FileMark, FilesRepository, FreedPart, PublicFileLink, StoredContent, StoredDraft, StoredFileApproval, StoredFileApprovalHistory,
  StoredFileApprovalStep, StoredFileLabel, StoredFileLock, StoredFilePart, StoredFileVersion, StoredOrganizePlan, StoredSentPlace, StoredUpload,
} from "./repository.ts";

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

/** Parts the oldest first, then by name, as the databases order them. */
const byAge = (left: { createdAt: number; name: string }, right: { createdAt: number; name: string }) =>
  left.createdAt - right.createdAt || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0);

export function memoryFiles(options: MemoryOptions = {}): FilesRepository {
  let firstDayWithdrawals = new Set<string>();
  let publicLinks = new Map<string, PublicFileLink>();
  let minutesDocuments = new Map<string, string>();
  let firstDayPairs = new Map<string, { guide: string; checklist: string }>();
  const pairKey = (workspace: string, user: string) => JSON.stringify([workspace, user]);
  let files = new Map<string, { workspace: string; owner: string; file: WorkspaceFile }>();
  let contents = new Map<string, StoredContent>();
  let marks = new Map<string, FileMark>();
  // A file's parts, by the file's id and then by name: an id names one file in the whole deployment.
  let parts = new Map<string, Map<string, StoredFilePart>>();
  // The parts someone freed (OD2), by the file's id and then by the name they had.
  let freed = new Map<string, Map<string, FreedPart>>();
  // OD3: each person's upload folders by app and place, and where each file was sent, by the file's id.
  let uploadFolders = new Map<string, string>();
  let sentPlaces = new Map<string, StoredSentPlace[]>();
  const uploadFolderKey = (workspace: string, user: string, app: string, place: string) => [workspace, user, app, place].join("\u0000");
  let drives = new Map<string, Pick<TeamDrive, "settings" | "locks" | "settingsVersion"> & { governance: TeamDriveGovernance }>();
  let members = new Map<string, Map<string, TeamDriveMember["role"] | null>>();
  let publishSubmissionsMap = new Map<string, DrivePublishSubmission>();
  let uploads = new Map<string, StoredUpload>();
  let drafts = new Map<string, StoredDraft & { workspace: string }>();
  let labelDefs = new Map<string, LabelDefinition & { workspace: string }>();
  let fileLabelMap = new Map<string, StoredFileLabel & { workspace: string }>();
  let organizePlans = new Map<string, StoredOrganizePlan & { workspace: string }>();
  let fileVersionsMap = new Map<string, StoredFileVersion & { workspace: string }>();
  let fileLocksMap = new Map<string, StoredFileLock & { workspace: string }>();
  let fileApprovalsMap = new Map<string, StoredFileApproval & { workspace: string }>();
  let fileApprovalStepsMap = new Map<string, StoredFileApprovalStep & { workspace: string }>();
  let fileApprovalHistoryList: (StoredFileApprovalHistory & { workspace: string })[] = [];
  const wsKey = (workspace: string, id: string) => [workspace, id].join("\u0000");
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
    async publicLink(workspace, file) {
      return publicLinks.get(wsKey(workspace, file));
    },
    async publicLinkByHash(hash) {
      return [...publicLinks.values()].find(link => link.hash === hash);
    },
    async savePublicLink(link) {
      writing();
      if ([...publicLinks.values()].some(item => item.hash === link.hash)) throw new Error("Link hash already in use.");
      publicLinks.set(wsKey(link.workspace, link.file), link);
    },
    async removePublicLink(workspace, file) {
      writing();
      publicLinks.delete(wsKey(workspace, file));
    },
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
      drives.set(id, { settings: { ...defaultTeamDriveSettings }, locks: {}, settingsVersion: 0, governance: normalizeTeamDriveGovernance() });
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
      const current = drives.get(id);
      if (!hasDrive(workspace, id) || !current || current.settingsVersion !== settingsVersion) return false;
      drives.set(id, {
        settings: structuredClone(settings),
        locks: structuredClone(locks),
        settingsVersion: settingsVersion + 1,
        governance: structuredClone(current.governance),
      });
      return true;
    },
    async putTeamDriveGovernance(workspace, driveId, governance, expectedVersion) {
      writing();
      await pause();
      const current = drives.get(driveId);
      if (!hasDrive(workspace, driveId) || !current || current.settingsVersion !== expectedVersion) return false;
      drives.set(driveId, {
        settings: structuredClone(current.settings),
        locks: structuredClone(current.locks),
        settingsVersion: expectedVersion + 1,
        governance: normalizeTeamDriveGovernance(governance),
      });
      return true;
    },
    async findFileWorkspace(fileId) {
      await pause();
      const entry = files.get(fileId);
      if (!entry) return undefined;
      return { workspace: entry.workspace, file: { ...structuredClone(entry.file), owner: entry.owner } };
    },
    async putPublishSubmission(submission) {
      writing();
      await pause();
      publishSubmissionsMap.set(wsKey(submission.workspace, submission.id), structuredClone(submission));
    },
    async publishSubmission(workspace, id) {
      await pause();
      const found = publishSubmissionsMap.get(wsKey(workspace, id));
      return found ? structuredClone(found) : undefined;
    },
    async publishSubmissionByRequest(workspace, requestId) {
      await pause();
      const found = [...publishSubmissionsMap.values()].find(
        (entry) => entry.workspace === workspace && entry.requestId === requestId,
      );
      return found ? structuredClone(found) : undefined;
    },
    async publishSubmissions(workspace, filter = {}) {
      await pause();
      let list = [...publishSubmissionsMap.values()]
        .filter((entry) => entry.workspace === workspace
          && (!filter.targetDriveId || entry.targetDriveId === filter.targetDriveId)
          && (!filter.status || entry.status === filter.status)
          && (!filter.submitterId || entry.submitterId === filter.submitterId))
        .sort((a, b) => b.createdAt - a.createdAt || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0));
      if (filter.limit !== undefined) list = list.slice(0, filter.limit);
      return list.map((entry) => structuredClone(entry));
    },
    async updatePublishSubmission(workspace, id, patch) {
      writing();
      await pause();
      const key = wsKey(workspace, id);
      const current = publishSubmissionsMap.get(key);
      if (!current) return undefined;
      const updated: DrivePublishSubmission = {
        ...structuredClone(current),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.approvedCount !== undefined ? { approvedCount: Math.max(0, patch.approvedCount) } : {}),
        ...(patch.decidedAt !== undefined ? { decidedAt: patch.decidedAt } : {}),
        ...(patch.updatedAt !== undefined ? { updatedAt: patch.updatedAt } : {}),
      };
      if ("publishedFileId" in patch) {
        if (patch.publishedFileId === null || patch.publishedFileId === undefined) {
          delete updated.publishedFileId;
        } else {
          updated.publishedFileId = patch.publishedFileId;
        }
      }
      publishSubmissionsMap.set(key, updated);
      return structuredClone(updated);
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
        parts.delete(id);
        sentPlaces.delete(id);
        freed.delete(id);
        drives.delete(id);
        members.delete(id);
        for (const key of marks.keys()) if (key.startsWith(`${workspace}\u0000`) && key.endsWith(`\u0000${id}`)) marks.delete(key);
        for (const [key, draft] of drafts) if (draft.workspace === workspace && draft.fileId === id) drafts.delete(key);
        for (const [key, assigned] of fileLabelMap) if (assigned.workspace === workspace && assigned.fileId === id) fileLabelMap.delete(key);
        for (const [key, version] of fileVersionsMap) if (version.workspace === workspace && version.fileId === id) fileVersionsMap.delete(key);
        publicLinks.delete(wsKey(workspace, id));
        fileLocksMap.delete(wsKey(workspace, id));
        const removedApprovals = new Set<string>();
        for (const [key, approval] of fileApprovalsMap) {
          if (approval.workspace === workspace && approval.fileId === id) {
            removedApprovals.add(approval.id);
            fileApprovalsMap.delete(key);
          }
        }
        for (const [key, step] of fileApprovalStepsMap) {
          if (step.workspace === workspace && removedApprovals.has(step.approvalId)) fileApprovalStepsMap.delete(key);
        }
        fileApprovalHistoryList = fileApprovalHistoryList.filter((entry) => !(entry.workspace === workspace && entry.fileId === id));
      }
    },
    async marks(workspace, user, fileIds) {
      await pause();
      const found: Record<string, FileMark> = {};
      if (fileIds) {
        for (const file of fileIds) {
          const mark = marks.get(markKey(workspace, user, file));
          if (mark) found[file] = structuredClone(mark);
        }
        return found;
      }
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
      for (const owned of parts.values()) for (const part of owned.values()) named.add(part.blob);
      for (const owned of freed.values()) for (const part of owned.values()) if (part.blob) named.add(part.blob);
      return keys.filter((key) => named.has(key));
    },
    async parts(workspace, fileId) {
      await pause();
      if (files.get(fileId)?.workspace !== workspace) return [];
      return [...parts.get(fileId)?.values() ?? []].map((part) => structuredClone(part)).sort(byAge);
    },
    async part(workspace, fileId, name) {
      await pause();
      const found = files.get(fileId)?.workspace === workspace ? parts.get(fileId)?.get(name) : undefined;
      return found && structuredClone(found);
    },
    async putPart(workspace, part) {
      writing();
      await pause();
      if (files.get(part.fileId)?.workspace !== workspace) return false;
      const owned = parts.get(part.fileId) ?? new Map<string, StoredFilePart>();
      if (owned.has(part.name)) return false;
      // A new map each time, so that a change that fails puts back the parts as they were (`atomically`).
      parts.set(part.fileId, new Map(owned).set(part.name, structuredClone(part)));
      return true;
    },
    async uploadFolder(workspace, user, app, place) {
      await pause();
      return uploadFolders.get(uploadFolderKey(workspace, user, app, place));
    },
    async claimUploadFolder(workspace, user, app, place, folder, previous) {
      writing();
      await pause();
      const key = uploadFolderKey(workspace, user, app, place);
      if (uploadFolders.get(key) !== previous) return false;
      uploadFolders.set(key, folder);
      return true;
    },
    async recordSent(workspace, fileId, sent) {
      writing();
      await pause();
      if (files.get(fileId)?.workspace !== workspace) return false;
      const kept = sentPlaces.get(fileId) ?? [];
      const found = kept.find((entry) => entry.app === sent.app && entry.place === sent.place && entry.by === sent.by);
      // A new list each time, so that a change that fails puts back the records as they were (`atomically`).
      const next = found
        ? kept.map((entry) => entry === found ? { ...entry, resource: sent.resource, ...(sent.name !== undefined ? { name: sent.name } : {}), lastAt: Math.max(entry.lastAt, sent.at), times: entry.times + 1 } : entry)
        : [...kept, { fileId, app: sent.app, place: sent.place, resource: sent.resource, ...(sent.name !== undefined ? { name: sent.name } : {}), by: sent.by, firstAt: sent.at, lastAt: sent.at, times: 1 }];
      sentPlaces.set(fileId, next);
      return true;
    },
    async sentInApp(workspace, app) {
      await pause();
      return [...sentPlaces.entries()].filter(([id]) => files.get(id)?.workspace === workspace)
        .flatMap(([, records]) => records.filter((record) => record.app === app).map((record) => ({ ...record })));
    },
    async sentPlaces(workspace, fileId) {
      await pause();
      if (files.get(fileId)?.workspace !== workspace) return [];
      const order = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
      return [...sentPlaces.get(fileId) ?? []].sort((left, right) => right.lastAt - left.lastAt || order(left.app, right.app) || order(left.place, right.place) || order(left.by, right.by))
        .map((entry) => ({ ...entry }));
    },
    async partTotals(workspace, fileId) {
      await pause();
      const owned = files.get(fileId)?.workspace === workspace ? [...parts.get(fileId)?.values() ?? []] : [];
      return { count: owned.length, bytes: owned.reduce((sum, part) => sum + part.size, 0) };
    },
    async partSizes(workspace) {
      await pause();
      const result: Record<string, number> = {};
      for (const [fileId, owned] of parts) {
        if (files.get(fileId)?.workspace !== workspace || !owned.size) continue;
        result[fileId] = [...owned.values()].reduce((sum, part) => sum + part.size, 0);
      }
      return result;
    },
    async offerPart(workspace, fileId, name, at) {
      writing();
      await pause();
      const part = files.get(fileId)?.workspace === workspace ? parts.get(fileId)?.get(name) : undefined;
      if (part) parts.set(fileId, new Map(parts.get(fileId)).set(name, { ...part, offeredAt: at }));
    },
    async freeParts(workspace, fileId, names, by, at) {
      writing();
      await pause();
      if (files.get(fileId)?.workspace !== workspace) return [];
      const owned = new Map(parts.get(fileId));
      const gone = new Map(freed.get(fileId));
      const removed: StoredFilePart[] = [];
      for (const name of new Set(names)) {
        const part = owned.get(name);
        if (!part) continue;
        removed.push(structuredClone(part));
        owned.delete(name);
        gone.set(name, { ...part, freedBy: by, freedAt: at });
      }
      parts.set(fileId, owned);
      freed.set(fileId, gone);
      return removed.sort(byAge);
    },
    async settleFreedParts(workspace, fileId, names, back) {
      writing();
      await pause();
      const result: Awaited<ReturnType<FilesRepository["settleFreedParts"]>> = { back: [], gone: [], released: [] };
      if (files.get(fileId)?.workspace !== workspace) return result;
      const owned = new Map(parts.get(fileId));
      const gone = new Map(freed.get(fileId));
      for (const name of new Set(names)) {
        const there = gone.get(name);
        if (!there?.blob) continue;
        const { freedBy, freedAt, blob, ...part } = there;
        if (back.includes(name) && !owned.has(name)) {
          owned.set(name, { ...part, blob });
          gone.delete(name);
          result.back.push(structuredClone({ ...part, blob }));
          continue;
        }
        if (!owned.has(name)) result.gone.push(structuredClone({ ...part, blob }));
        result.released.push(blob);
        gone.set(name, { ...part, freedBy, freedAt });
      }
      parts.set(fileId, owned);
      freed.set(fileId, gone);
      result.back.sort(byAge);
      result.gone.sort(byAge);
      return result;
    },
    async freedParts(workspace, fileId) {
      await pause();
      if (files.get(fileId)?.workspace !== workspace) return [];
      return [...freed.get(fileId)?.values() ?? []].map((part) => structuredClone(part)).sort(byAge);
    },
    async freedPart(workspace, fileId, name) {
      await pause();
      const found = files.get(fileId)?.workspace === workspace ? freed.get(fileId)?.get(name) : undefined;
      return found && structuredClone(found);
    },
    async unsettledFrees(before, limit) {
      await pause();
      return [...freed].filter(([, gone]) => [...gone.values()].some((part) => part.blob && part.freedAt < before))
        .map(([fileId]) => ({ workspace: files.get(fileId)!.workspace, fileId })).sort((left, right) => left.fileId < right.fileId ? -1 : 1).slice(0, limit);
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
    async fileDrafts(workspace, fileId) {
      await pause();
      return [...drafts.values()].filter((draft) => draft.workspace === workspace && draft.fileId === fileId)
        .sort((a, b) => a.keptAt - b.keptAt || (a.owner < b.owner ? -1 : 1))
        .map(({ workspace: _workspace, ...draft }) => structuredClone(draft));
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
    async fileLabelRules(workspace, fileIds) {
      await pause();
      const requested = fileIds && new Set(fileIds);
      return [...fileLabelMap.values()]
        .filter((entry) => entry.workspace === workspace && (!requested || requested.has(entry.fileId)))
        .sort((a, b) => a.fileId.localeCompare(b.fileId) || a.labelId.localeCompare(b.labelId))
        .flatMap(({ fileId, labelId }) => {
          const def = labelDefs.get(labelDefKey(workspace, labelId));
          return def?.state === "active" && def.rules ? [{ fileId, name: def.name, rules: structuredClone(def.rules) }] : [];
        });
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
    async fileVersions(workspace, fileId) {
      await pause();
      return [...fileVersionsMap.values()]
        .filter((v) => v.workspace === workspace && v.fileId === fileId)
        .sort((a, b) => a.versionNumber - b.versionNumber)
        .map(({ workspace: _w, ...v }) => structuredClone(v));
    },
    async latestFileVersion(workspace, fileId) {
      const list = await store.fileVersions(workspace, fileId);
      return list.at(-1);
    },
    async latestFileEditors(workspace, fileIds) {
      await pause();
      const requested = new Set(fileIds);
      const latest = new Map<string, StoredFileVersion>();
      for (const version of fileVersionsMap.values()) {
        if (version.workspace !== workspace || !requested.has(version.fileId)) continue;
        const current = latest.get(version.fileId);
        if (!current || version.versionNumber > current.versionNumber) latest.set(version.fileId, version);
      }
      return new Map([...latest].map(([id, version]) => [id, version.createdBy]));
    },
    async putFileVersion(workspace, version) {
      writing();
      await pause();
      if (files.get(version.fileId)?.workspace !== workspace) throw new Error("There is no such file in the organization.");
      fileVersionsMap.set(wsKey(workspace, version.id), { ...structuredClone(version), workspace });
    },
    async fileLock(workspace, fileId) {
      await pause();
      const found = fileLocksMap.get(wsKey(workspace, fileId));
      if (!found) return undefined;
      const { workspace: _w, ...lock } = structuredClone(found);
      return lock;
    },
    async allLockedFiles(workspace) {
      await pause();
      return [...fileLocksMap.values()]
        .filter((entry) => entry.workspace === workspace && entry.locked)
        .sort((a, b) => (a.fileId < b.fileId ? -1 : a.fileId > b.fileId ? 1 : 0))
        .map(({ workspace: _w, ...lock }) => structuredClone(lock));
    },
    async putFileLock(workspace, lock) {
      writing();
      await pause();
      if (files.get(lock.fileId)?.workspace !== workspace) throw new Error("There is no such file in the organization.");
      fileLocksMap.set(wsKey(workspace, lock.fileId), { ...structuredClone(lock), workspace });
    },
    async fileApprovals(workspace, filter = {}) {
      await pause();
      let list = [...fileApprovalsMap.values()]
        .filter((a) => a.workspace === workspace
          && (!filter.fileId || a.fileId === filter.fileId)
          && (!filter.status || a.status === filter.status))
        .sort((a, b) => b.createdAt - a.createdAt || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0));
      if (filter.limit !== undefined) list = list.slice(0, filter.limit);
      return list.map(({ workspace: _w, ...approval }) => structuredClone(approval));
    },
    async fileApproval(workspace, id) {
      await pause();
      const found = fileApprovalsMap.get(wsKey(workspace, id));
      if (!found) return undefined;
      const { workspace: _w, ...approval } = structuredClone(found);
      return approval;
    },
    async putFileApproval(workspace, approval) {
      writing();
      await pause();
      if (files.get(approval.fileId)?.workspace !== workspace) throw new Error("There is no such file in the organization.");
      fileApprovalsMap.set(wsKey(workspace, approval.id), { ...structuredClone(approval), workspace });
    },
    async fileApprovalSteps(workspace, approvalId) {
      await pause();
      return [...fileApprovalStepsMap.values()]
        .filter((s) => s.workspace === workspace && s.approvalId === approvalId)
        .sort((a, b) => a.stepOrder - b.stepOrder)
        .map(({ workspace: _w, ...step }) => structuredClone(step));
    },
    async allFileApprovalSteps(workspace, approvalIds) {
      await pause();
      if (!approvalIds.length) return [];
      const set = new Set(approvalIds);
      return [...fileApprovalStepsMap.values()]
        .filter((s) => s.workspace === workspace && set.has(s.approvalId))
        .sort((a, b) => (a.approvalId < b.approvalId ? -1 : a.approvalId > b.approvalId ? 1 : 0) || a.stepOrder - b.stepOrder)
        .map(({ workspace: _w, ...step }) => structuredClone(step));
    },
    async putFileApprovalStep(workspace, step) {
      writing();
      await pause();
      if (!fileApprovalsMap.has(wsKey(workspace, step.approvalId))) throw new Error("There is no such file approval in the organization.");
      fileApprovalStepsMap.set(wsKey(workspace, step.id), { ...structuredClone(step), workspace });
    },
    async fileApprovalHistory(workspace, filter) {
      await pause();
      return fileApprovalHistoryList
        .filter((h) => h.workspace === workspace
          && (!filter.fileId || h.fileId === filter.fileId)
          && (!filter.approvalId || h.approvalId === filter.approvalId))
        .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map(({ workspace: _w, ...entry }) => structuredClone(entry));
    },
    async addFileApprovalHistory(workspace, entry) {
      writing();
      await pause();
      if (files.get(entry.fileId)?.workspace !== workspace) throw new Error("There is no such file in the organization.");
      fileApprovalHistoryList.push({ ...structuredClone(entry), workspace });
    },
    // All or nothing: what the change stored is put back when it fails.
    async atomically(change) {
      const before = {
        publicLinks: new Map(publicLinks), minutesDocuments: new Map(minutesDocuments), firstDayWithdrawals: new Set(firstDayWithdrawals), firstDayPairs: new Map(firstDayPairs),
        files: new Map(files), contents: new Map(contents), parts: new Map(parts), uploadFolders: new Map(uploadFolders), sentPlaces: new Map(sentPlaces), freed: new Map(freed), marks: new Map(marks), drives: new Map(drives), members: new Map(members),
        publishSubmissionsMap: new Map(publishSubmissionsMap),
        uploads: new Map(uploads), drafts: new Map(drafts), labelDefs: new Map(labelDefs), fileLabelMap: new Map(fileLabelMap),
        organizePlans: new Map(organizePlans), fileVersionsMap: new Map(fileVersionsMap), fileLocksMap: new Map(fileLocksMap),
        fileApprovalsMap: new Map(fileApprovalsMap), fileApprovalStepsMap: new Map(fileApprovalStepsMap),
        fileApprovalHistoryList: [...fileApprovalHistoryList],
      };
      try {
        return await change(store);
      } catch (error) {
        firstDayWithdrawals = before.firstDayWithdrawals;
        publicLinks = before.publicLinks;
        minutesDocuments = before.minutesDocuments;
        firstDayPairs = before.firstDayPairs;
        files = before.files;
        contents = before.contents;
        parts = before.parts;
        uploadFolders = before.uploadFolders;
        sentPlaces = before.sentPlaces;
        freed = before.freed;
        marks = before.marks;
        drives = before.drives;
        members = before.members;
        publishSubmissionsMap = before.publishSubmissionsMap;
        uploads = before.uploads;
        drafts = before.drafts;
        labelDefs = before.labelDefs;
        fileLabelMap = before.fileLabelMap;
        organizePlans = before.organizePlans;
        fileVersionsMap = before.fileVersionsMap;
        fileLocksMap = before.fileLocksMap;
        fileApprovalsMap = before.fileApprovalsMap;
        fileApprovalStepsMap = before.fileApprovalStepsMap;
        fileApprovalHistoryList = before.fileApprovalHistoryList;
        throw error;
      }
    },
  };
  return store;
}
