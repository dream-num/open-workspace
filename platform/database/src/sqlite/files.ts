import { normalizeTeamDriveGovernance } from "@open-workspace/core/team-drives";
import type { FilesRepository, FirstDayPair } from "@open-workspace/drive-server/repository";
import {
  fileLabelColumns, fileLabelFromRow, fileLabelValues, labelDefinitionColumns, labelDefinitionFromRow, labelDefinitionValues,
  fileLabelRuleFromRow, fileLabelRulesQuery, type FileLabelRow, type FileLabelRuleRow, type LabelDefinitionRow,
} from "../schema/document-management.ts";
import {
  fileApprovalColumns, fileApprovalFromRow, fileApprovalHistoryColumns, fileApprovalHistoryFromRow, fileApprovalHistoryValues,
  fileApprovalStepColumns, fileApprovalStepFromRow, fileApprovalStepValues, fileApprovalValues, fileLockColumns, fileLockFromRow,
  fileLockValues, fileVersionColumns, fileVersionFromRow, fileVersionValues,
  type FileApprovalHistoryRow, type FileApprovalRow, type FileApprovalStepRow, type FileLockRow, type FileVersionRow,
} from "../schema/drive-approvals.ts";
import {
  organizePlanFromRow, publishSubmissionColumns, publishSubmissionFromRow, publishSubmissionValues,
  teamDriveMember, teamDriveRow, type OrganizePlanRow, type PublishSubmissionRow, type TeamDriveMemberRow, type TeamDriveRow,
} from "../schema/drive.ts";
import {
  catalogQuery, contentColumns, contentValues, draftColumns, draftValues, fileColumns, fileEntry, fileValues, freedPartColumns, freedPartUpdates, freedPartValues, markOf, ownedEntry, partColumns, partValues,
  settlement, storedContent, storedDraft, storedFreedPart, storedPart, storedUpload, uploadColumns, uploadValues,
  type ContentRow, type DraftRow, type FileRow, type FreedPartRow, type MarkRow, type PartRow, type UploadRow,
  storedSentPlace, type SentPlaceRow,
} from "../schema/files.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteFiles(database: SqliteDatabase): FilesRepository {
  const list = database.prepare("SELECT * FROM files WHERE workspace_id = ? AND owner = ?");
  const catalog = database.prepare(catalogQuery("?"));
  const catalogIds = database.prepare("SELECT id FROM files WHERE workspace_id=? AND id>? ORDER BY id LIMIT ?");
  const related = database.prepare(catalogQuery("?1", "SELECT value FROM json_each(?2)"));
  // An entry is replaced only within its organization, and keeps its owner.
  const put = database.prepare(`
    INSERT INTO files (${fileColumns.join(", ")}) VALUES (${fileColumns.map(() => "?").join(", ")})
    ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, name = excluded.name, parent_id = excluded.parent_id,
      created_at = excluded.created_at, modified_at = excluded.modified_at,
      trashed_at = excluded.trashed_at, saved_at = excluded.saved_at,
      template_id = excluded.template_id, watermark = excluded.watermark, import_name = excluded.import_name,
      preview = excluded.preview, media_type = excluded.media_type, size = excluded.size
    WHERE files.workspace_id = excluded.workspace_id
  `);
  const taken = database.prepare("SELECT 1 FROM files WHERE id = ?1 UNION ALL SELECT 1 FROM drive_first_day_files WHERE guide = ?1 OR checklist = ?1 UNION ALL SELECT 1 FROM drive_minutes_documents WHERE file_id = ?1");
  const setOwner = database.prepare("UPDATE files SET owner = ? WHERE workspace_id = ? AND id = ?");
  const remove = database.prepare("DELETE FROM files WHERE workspace_id = ? AND id = ?");
  const marks = database.prepare("SELECT file_id, starred, opened_at FROM file_marks WHERE workspace_id = ? AND user_id = ?");
  const putMark = database.prepare(`
    INSERT INTO file_marks (workspace_id, file_id, user_id, starred, opened_at) SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM files WHERE workspace_id = ? AND id = ?)
    ON CONFLICT (workspace_id, file_id, user_id) DO UPDATE SET starred = excluded.starred, opened_at = excluded.opened_at
  `);
  const content = database.prepare(`SELECT ${contentColumns} FROM file_contents WHERE workspace_id = ? AND file_id = ?`);
  const owned = database.prepare("SELECT 1 FROM files WHERE workspace_id = ? AND id = ?");
  const putContent = database.prepare(`
    INSERT INTO file_contents (workspace_id, file_id, ${contentColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (file_id) DO UPDATE SET kind = excluded.kind, body = excluded.body, media_type = excluded.media_type,
      blob_key = excluded.blob_key, size = excluded.size, sha256 = excluded.sha256
    WHERE file_contents.workspace_id = excluded.workspace_id
  `);
  const files = repositoryOf<FilesRepository>(database, {
    firstDayOwners(workspace, after, limit) {
      return (database.prepare(`SELECT f.user_id FROM drive_first_day_files f
        WHERE f.workspace_id = ? AND f.user_id > ? AND NOT EXISTS (
          SELECT 1 FROM drive_first_day_withdrawals w WHERE w.workspace_id = f.workspace_id AND w.user_id = f.user_id)
        ORDER BY f.user_id LIMIT ?`).all(workspace, after, limit) as { user_id: string }[]).map(row => row.user_id);
    },
    firstDayWithdrawn(workspace, user) {
      return !!database.prepare("SELECT 1 FROM drive_first_day_withdrawals WHERE workspace_id = ? AND user_id = ?").get(workspace, user);
    },
    withdrawFirstDay(workspace, user) {
      database.prepare("INSERT INTO drive_first_day_withdrawals (workspace_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING").run(workspace, user);
    },
    publicLink(workspace, file) {
      const row = database.prepare("SELECT details FROM drive_public_links WHERE workspace_id=? AND file_id=?").get(workspace, file) as { details: string } | undefined;
      return row && JSON.parse(row.details);
    },
    publicLinkByHash(hash) {
      const row = database.prepare("SELECT details FROM drive_public_links WHERE token_hash=?").get(hash) as { details: string } | undefined;
      return row && JSON.parse(row.details);
    },
    savePublicLink(link) {
      database.prepare("INSERT INTO drive_public_links (workspace_id,file_id,token_hash,details) VALUES (?,?,?,?) ON CONFLICT (workspace_id,file_id) DO UPDATE SET token_hash=excluded.token_hash, details=excluded.details").run(link.workspace, link.file, link.hash, JSON.stringify(link));
    },
    removePublicLink(workspace, file) {
      database.prepare("DELETE FROM drive_public_links WHERE workspace_id=? AND file_id=?").run(workspace, file);
    },
    minutesDocument(workspace, user, summary, revision) {
      const row = database.prepare("SELECT file_id FROM drive_minutes_documents WHERE workspace_id=? AND user_id=? AND summary_id=? AND revision=?")
        .get(workspace, user, summary, revision) as { file_id: string } | undefined;
      return row?.file_id;
    },
    rememberMinutesDocument(workspace, user, summary, revision, file) {
      database.prepare("INSERT INTO drive_minutes_documents (workspace_id,user_id,summary_id,revision,file_id) VALUES (?,?,?,?,?)").run(workspace, user, summary, revision, file);
    },
    firstDayPair(workspace, user) {
      return database.prepare("SELECT guide, checklist FROM drive_first_day_files WHERE workspace_id = ? AND user_id = ?").get(workspace, user) as FirstDayPair | undefined;
    },
    claimFirstDayPair(workspace, user, { guide, checklist }) {
      const result = database.prepare("INSERT INTO drive_first_day_files (workspace_id, user_id, guide, checklist) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM drive_first_day_withdrawals WHERE workspace_id = ? AND user_id = ?) ON CONFLICT (workspace_id, user_id) DO NOTHING").run(workspace, user, guide, checklist, workspace, user);
      return result.changes === 1;
    },
    createTeamDrive(workspace, id, creator) {
      database.prepare("INSERT INTO team_drives (workspace_id, drive_id) VALUES (?, ?)").run(workspace, id);
      database.prepare("INSERT INTO team_drive_members (workspace_id, drive_id, user_id, role) VALUES (?, ?, ?, 'manager')").run(workspace, id, creator);
    },
    teamDrives(workspace, user) {
      return (database.prepare(`
        SELECT d.*, f.name, f.trashed_at, m.role, m.user_id FROM team_drives d
        JOIN files f ON f.workspace_id = d.workspace_id AND f.id = d.drive_id
        LEFT JOIN team_drive_members m ON m.workspace_id = d.workspace_id AND m.drive_id = d.drive_id AND m.user_id = ?
        WHERE d.workspace_id = ? ORDER BY f.created_at, f.id
      `).all(user, workspace) as TeamDriveRow[]).map(teamDriveRow);
    },
    teamDriveMembers(workspace, id) {
      return (database.prepare(`
        SELECT m.user_id AS userId, m.role, u.name FROM team_drive_members m
        LEFT JOIN users u ON u.id = m.user_id
        WHERE m.workspace_id = ? AND m.drive_id = ? AND m.role IS NOT NULL ORDER BY m.user_id
      `).all(workspace, id) as TeamDriveMemberRow[]).map(teamDriveMember);
    },
    putTeamDriveMember(workspace, id, user, role) {
      database.prepare(`
        INSERT INTO team_drive_members (workspace_id, drive_id, user_id, role) VALUES (?, ?, ?, ?)
        ON CONFLICT (workspace_id, drive_id, user_id) DO UPDATE SET role = excluded.role
      `).run(workspace, id, user, role);
    },
    putTeamDriveSettings(workspace, drive) {
      return database.prepare(`
        UPDATE team_drives SET settings_json = ?, locks_json = ?, settings_version = settings_version + 1
        WHERE workspace_id = ? AND drive_id = ? AND settings_version = ?
      `).run(JSON.stringify(drive.settings), JSON.stringify(drive.locks), workspace, drive.id, drive.settingsVersion).changes > 0;
    },
    putTeamDriveGovernance(workspace, driveId, governance, expectedVersion) {
      return database.prepare(`
        UPDATE team_drives SET governance_json = ?, settings_version = settings_version + 1
        WHERE workspace_id = ? AND drive_id = ? AND settings_version = ?
      `).run(JSON.stringify(normalizeTeamDriveGovernance(governance)), workspace, driveId, expectedVersion).changes > 0;
    },
    findFileWorkspace(fileId) {
      const row = database.prepare(`
        SELECT files.*, users.name AS owner_name FROM files
        LEFT JOIN users ON users.id = files.owner
        WHERE files.id = ?
      `).get(fileId) as (FileRow & { owner_name: string | null }) | undefined;
      return row ? { workspace: row.workspace_id, file: ownedEntry(row) } : undefined;
    },
    putPublishSubmission(submission) {
      database.prepare(`
        INSERT INTO drive_publish_submissions (${publishSubmissionColumns.join(", ")})
        VALUES (${publishSubmissionColumns.map(() => "?").join(", ")})
        ON CONFLICT (workspace_id, id) DO UPDATE
        SET request_id = excluded.request_id, source_file_id = excluded.source_file_id,
            source_file_name = excluded.source_file_name, source_revision = excluded.source_revision,
            target_drive_id = excluded.target_drive_id, target_drive_name = excluded.target_drive_name,
            target_folder_id = excluded.target_folder_id, label_id = excluded.label_id,
            supersedes_file_id = excluded.supersedes_file_id, published_file_id = excluded.published_file_id,
            submitter_id = excluded.submitter_id, submitter_name = excluded.submitter_name,
            note = excluded.note, status = excluded.status, required_approvals = excluded.required_approvals,
            approved_count = excluded.approved_count, updated_at = excluded.updated_at, decided_at = excluded.decided_at
      `).run(...publishSubmissionValues(submission));
    },
    publishSubmission(workspace, id) {
      const row = database.prepare(
        "SELECT * FROM drive_publish_submissions WHERE workspace_id = ? AND id = ?",
      ).get(workspace, id) as PublishSubmissionRow | undefined;
      return row && publishSubmissionFromRow(row);
    },
    publishSubmissionByRequest(workspace, requestId) {
      const row = database.prepare(
        "SELECT * FROM drive_publish_submissions WHERE workspace_id = ? AND request_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
      ).get(workspace, requestId) as PublishSubmissionRow | undefined;
      return row && publishSubmissionFromRow(row);
    },
    publishSubmissions(workspace, filter = {}) {
      const clauses = ["workspace_id = ?"];
      const params: unknown[] = [workspace];
      if (filter.targetDriveId) { clauses.push("target_drive_id = ?"); params.push(filter.targetDriveId); }
      if (filter.status) { clauses.push("status = ?"); params.push(filter.status); }
      if (filter.submitterId) { clauses.push("submitter_id = ?"); params.push(filter.submitterId); }
      const limitSql = filter.limit !== undefined ? " LIMIT ?" : "";
      if (filter.limit !== undefined) params.push(filter.limit);
      return (database.prepare(
        `SELECT * FROM drive_publish_submissions WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, id DESC${limitSql}`,
      ).all(...params) as PublishSubmissionRow[]).map(publishSubmissionFromRow);
    },
    updatePublishSubmission(workspace, id, patch) {
      const sets: string[] = [];
      const params: unknown[] = [];
      if (patch.status !== undefined) { sets.push("status = ?"); params.push(patch.status); }
      if (patch.approvedCount !== undefined) { sets.push("approved_count = ?"); params.push(Math.max(0, patch.approvedCount)); }
      if ("publishedFileId" in patch) { sets.push("published_file_id = ?"); params.push(patch.publishedFileId ?? null); }
      if (patch.decidedAt !== undefined) { sets.push("decided_at = ?"); params.push(patch.decidedAt); }
      if (patch.updatedAt !== undefined) { sets.push("updated_at = ?"); params.push(patch.updatedAt); }
      if (sets.length) {
        const changed = database.prepare(
          `UPDATE drive_publish_submissions SET ${sets.join(", ")} WHERE workspace_id = ? AND id = ?`,
        ).run(...params, workspace, id).changes;
        if (!changed) return undefined;
      }
      const row = database.prepare(
        "SELECT * FROM drive_publish_submissions WHERE workspace_id = ? AND id = ?",
      ).get(workspace, id) as PublishSubmissionRow | undefined;
      return row && publishSubmissionFromRow(row);
    },
    list: (workspace, owner) => (list.all(workspace, owner) as FileRow[]).map(fileEntry),
    catalogIds: (workspace, after, limit) => (catalogIds.all(workspace, after, limit) as { id: string }[]).map(row => row.id),
    catalog: (workspace, ids) => {
      const rows = ids ? related.all(workspace, JSON.stringify(ids)) : catalog.all(workspace);
      return (rows as (FileRow & { owner_name: string | null })[]).map(ownedEntry);
    },
    put: (workspace, owner, file) => void put.run(...fileValues(workspace, owner, file)),
    taken: (ids) => ids.filter((id) => taken.get(id)),
    setOwner: (workspace, id, owner) => setOwner.run(owner, workspace, id).changes > 0,
    // The content goes with its entry by the constraint between them.
    remove(workspace, ids) {
      for (const id of ids) remove.run(workspace, id);
    },
    marks(workspace, user, fileIds) {
      const rows = fileIds
        ? database.prepare("SELECT file_id, starred, opened_at FROM file_marks WHERE workspace_id = ? AND user_id = ? AND file_id IN (SELECT value FROM json_each(?))")
          .all(workspace, user, JSON.stringify(fileIds))
        : marks.all(workspace, user);
      return Object.fromEntries((rows as MarkRow[]).map((row) => [row.file_id, markOf(row)]));
    },
    putMark(workspace, user, file, mark) {
      const there = (marks.all(workspace, user) as MarkRow[]).find((row) => row.file_id === file);
      const starred = mark.starred ?? Boolean(there?.starred);
      const openedAt = "openedAt" in mark ? mark.openedAt ?? null : there?.opened_at ?? null;
      putMark.run(workspace, file, user, starred ? 1 : 0, openedAt, workspace, file);
    },
    content(workspace, id) {
      const row = content.get(workspace, id) as ContentRow | undefined;
      return row && storedContent(row);
    },
    putContent(workspace, id, stored) {
      // Content belongs to a file of the same organization; there is nothing to keep it for otherwise.
      if (!owned.get(workspace, id)) return;
      putContent.run(workspace, id, ...contentValues(stored));
    },
    referencedBlobs(keys) {
      if (!keys.length) return [];
      const found = new Set((database.prepare(`
        WITH requested(key) AS (SELECT value FROM json_each(?))
        SELECT blob_key AS key FROM file_contents WHERE kind = 'bytes' AND blob_key IN (SELECT key FROM requested)
        UNION SELECT blob_key AS key FROM retained_file_blobs WHERE blob_key IN (SELECT key FROM requested)
        UNION SELECT blob_key AS key FROM file_parts WHERE blob_key IN (SELECT key FROM requested)
        UNION SELECT blob_key AS key FROM file_parts_freed WHERE blob_key IN (SELECT key FROM requested)
        UNION SELECT file_id AS key FROM file_contents WHERE kind = 'bytes' AND blob_key IS NULL AND file_id IN (SELECT key FROM requested)
      `).all(JSON.stringify(keys)) as { key: string }[]).map((row) => row.key));
      return keys.filter((key) => found.has(key));
    },
    parts(workspace, fileId) {
      return (database.prepare("SELECT * FROM file_parts WHERE workspace_id = ? AND file_id = ? ORDER BY created_at, name").all(workspace, fileId) as PartRow[]).map(storedPart);
    },
    part(workspace, fileId, name) {
      const row = database.prepare("SELECT * FROM file_parts WHERE workspace_id = ? AND file_id = ? AND name = ?").get(workspace, fileId, name) as PartRow | undefined;
      return row && storedPart(row);
    },
    // A part belongs to a file of the same organization, and a name the file has is never written again.
    putPart(workspace, part) {
      return database.prepare(`
        INSERT INTO file_parts (${partColumns.join(", ")}) SELECT ${partColumns.map(() => "?").join(", ")} WHERE EXISTS (SELECT 1 FROM files WHERE workspace_id = ? AND id = ?)
        ON CONFLICT (workspace_id, file_id, name) DO NOTHING
      `).run(...partValues(workspace, part), workspace, part.fileId).changes > 0;
    },
    uploadFolder(workspace, user, app, place) {
      const row = database.prepare("SELECT folder_id FROM file_upload_folders WHERE workspace_id = ? AND user_id = ? AND app = ? AND place = ?").get(workspace, user, app, place) as { folder_id: string } | undefined;
      return row?.folder_id;
    },
    // Of two claims at once one wins: the first only where there is none, a replacement only of the folder it read.
    claimUploadFolder(workspace, user, app, place, folder, previous) {
      return (previous === undefined
        ? database.prepare("INSERT INTO file_upload_folders (workspace_id, user_id, app, place, folder_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT (workspace_id, user_id, app, place) DO NOTHING").run(workspace, user, app, place, folder)
        : database.prepare("UPDATE file_upload_folders SET folder_id = ? WHERE workspace_id = ? AND user_id = ? AND app = ? AND place = ? AND folder_id = ?").run(folder, workspace, user, app, place, previous)).changes > 0;
    },
    // A record belongs to a file of the same organization; a sending again counts once more and keeps the newer name.
    recordSent(workspace, fileId, sent) {
      return database.prepare(`
        INSERT INTO file_sent_places (workspace_id, file_id, app, place, sent_by, resource_type, name, first_at, last_at, times)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 1 WHERE EXISTS (SELECT 1 FROM files WHERE workspace_id = ? AND id = ?)
        ON CONFLICT (workspace_id, file_id, app, place, sent_by) DO UPDATE SET resource_type = excluded.resource_type, name = COALESCE(excluded.name, file_sent_places.name),
          last_at = MAX(file_sent_places.last_at, excluded.last_at), times = file_sent_places.times + 1
      `).run(workspace, fileId, sent.app, sent.place, sent.by, sent.resource, sent.name ?? null, sent.at, sent.at, workspace, fileId).changes > 0;
    },
    sentInApp(workspace, app) {
      return (database.prepare("SELECT * FROM file_sent_places WHERE workspace_id = ? AND app = ?").all(workspace, app) as SentPlaceRow[]).map(storedSentPlace);
    },
    sentPlaces(workspace, fileId) {
      return (database.prepare("SELECT * FROM file_sent_places WHERE workspace_id = ? AND file_id = ? ORDER BY last_at DESC, app, place, sent_by").all(workspace, fileId) as SentPlaceRow[]).map(storedSentPlace);
    },
    partTotals(workspace, fileId) {
      const row = database.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM file_parts WHERE workspace_id = ? AND file_id = ?").get(workspace, fileId) as { count: number; bytes: number };
      return { count: Number(row.count), bytes: Number(row.bytes) };
    },
    partSizes(workspace) {
      const rows = database.prepare("SELECT file_id, SUM(size) AS bytes FROM file_parts WHERE workspace_id = ? GROUP BY file_id").all(workspace) as { file_id: string; bytes: number }[];
      return Object.fromEntries(rows.map((row) => [row.file_id, Number(row.bytes) || 0]));
    },
    offerPart(workspace, fileId, name, at) {
      database.prepare("UPDATE file_parts SET offered_at = ? WHERE workspace_id = ? AND file_id = ? AND name = ?").run(at, workspace, fileId, name);
    },
    freeParts(workspace, fileId, names, by, at) {
      const given = JSON.stringify(names);
      const taken = (database.prepare("SELECT * FROM file_parts WHERE workspace_id = ? AND file_id = ? AND name IN (SELECT value FROM json_each(?)) ORDER BY created_at, name")
        .all(workspace, fileId, given) as PartRow[]).map(storedPart);
      const freed = database.prepare(`
        INSERT INTO file_parts_freed (${freedPartColumns.join(", ")}) VALUES (${freedPartColumns.map(() => "?").join(", ")})
        ON CONFLICT (workspace_id, file_id, name) DO UPDATE SET ${freedPartUpdates}
      `);
      for (const part of taken) freed.run(...freedPartValues(workspace, part, by, at));
      database.prepare("DELETE FROM file_parts WHERE workspace_id = ? AND file_id = ? AND name IN (SELECT value FROM json_each(?))").run(workspace, fileId, given);
      return taken;
    },
    settleFreedParts(workspace, fileId, names, back) {
      const pending = (database.prepare("SELECT * FROM file_parts_freed WHERE workspace_id = ? AND file_id = ? AND blob_key IS NOT NULL AND name IN (SELECT value FROM json_each(?)) ORDER BY created_at, name")
        .all(workspace, fileId, JSON.stringify(names)) as FreedPartRow[]).map(storedFreedPart);
      const owned = new Set((database.prepare("SELECT name FROM file_parts WHERE workspace_id = ? AND file_id = ?").all(workspace, fileId) as { name: string }[]).map((row) => row.name));
      const settled = settlement(pending, owned, back);
      for (const part of settled.back) {
        database.prepare("DELETE FROM file_parts_freed WHERE workspace_id = ? AND file_id = ? AND name = ?").run(workspace, fileId, part.name);
        database.prepare(`INSERT INTO file_parts (${partColumns.join(", ")}) VALUES (${partColumns.map(() => "?").join(", ")})`).run(...partValues(workspace, part));
      }
      database.prepare("UPDATE file_parts_freed SET blob_key = NULL WHERE workspace_id = ? AND file_id = ? AND name IN (SELECT value FROM json_each(?))").run(workspace, fileId, JSON.stringify(names));
      return settled;
    },
    freedParts(workspace, fileId) {
      return (database.prepare("SELECT * FROM file_parts_freed WHERE workspace_id = ? AND file_id = ? ORDER BY created_at, name").all(workspace, fileId) as FreedPartRow[]).map(storedFreedPart);
    },
    freedPart(workspace, fileId, name) {
      const row = database.prepare("SELECT * FROM file_parts_freed WHERE workspace_id = ? AND file_id = ? AND name = ?").get(workspace, fileId, name) as FreedPartRow | undefined;
      return row && storedFreedPart(row);
    },
    unsettledFrees(before, limit) {
      return (database.prepare("SELECT DISTINCT workspace_id, file_id FROM file_parts_freed WHERE blob_key IS NOT NULL AND freed_at < ? ORDER BY file_id LIMIT ?").all(before, limit) as { workspace_id: string; file_id: string }[])
        .map((row) => ({ workspace: row.workspace_id, fileId: row.file_id }));
    },
    putUpload(upload) {
      database.prepare(`INSERT INTO file_uploads (${uploadColumns.join(", ")}) VALUES (${uploadColumns.map(() => "?").join(", ")})`).run(...uploadValues(upload));
    },
    upload(workspace, id) {
      const row = database.prepare("SELECT * FROM file_uploads WHERE workspace_id = ? AND id = ?").get(workspace, id) as UploadRow | undefined;
      return row && storedUpload(row);
    },
    claimUpload(workspace, id, writer, now, until, clearPersonalUpload) {
      return database.prepare(`
        UPDATE file_uploads SET writer = ?, writing_until = ?,
          entry_json = CASE WHEN ? THEN json_remove(entry_json, '$.personalUpload') ELSE entry_json END
        WHERE workspace_id = ? AND id = ? AND finished_at IS NULL AND (writer IS NULL OR writer = ? OR writing_until <= ?)
      `).run(writer, until, clearPersonalUpload ? 1 : 0, workspace, id, writer, now).changes > 0;
    },
    recordUpload(workspace, id, writer, kept) {
      return database.prepare(`
        UPDATE file_uploads SET received = ?, pending_json = ?, writer = NULL, writing_until = NULL WHERE workspace_id = ? AND id = ? AND writer = ?
      `).run(kept.received, JSON.stringify(kept.pending), workspace, id, writer).changes > 0;
    },
    finishUpload(workspace, id, writer, at) {
      return database.prepare(`
        UPDATE file_uploads SET finished_at = ?, received = size, writer = NULL, writing_until = NULL
        WHERE workspace_id = ? AND id = ? AND writer = ? AND finished_at IS NULL
      `).run(at, workspace, id, writer).changes > 0;
    },
    removeUpload(workspace, id) {
      database.prepare("DELETE FROM file_uploads WHERE workspace_id = ? AND id = ?").run(workspace, id);
    },
    // A draft belongs to a file of the same organization; a newer one of the same person replaces it.
    putDraft(workspace, draft) {
      const kept = database.prepare(`
        INSERT INTO file_drafts (${draftColumns.join(", ")}) SELECT ${draftColumns.map(() => "?").join(", ")} WHERE EXISTS (SELECT 1 FROM files WHERE workspace_id = ? AND id = ?)
        ON CONFLICT (workspace_id, file_id, owner) DO UPDATE SET body = excluded.body, preview = excluded.preview, reason = excluded.reason, base = excluded.base, kept_at = excluded.kept_at
      `).run(...draftValues(workspace, draft), workspace, draft.fileId);
      if (!kept.changes) throw new Error("There is no such file in the organization.");
    },
    draft(workspace, fileId, owner) {
      const row = database.prepare("SELECT * FROM file_drafts WHERE workspace_id = ? AND file_id = ? AND owner = ?").get(workspace, fileId, owner) as DraftRow | undefined;
      return row && storedDraft(row);
    },
    drafts(workspace, owner) {
      return (database.prepare("SELECT * FROM file_drafts WHERE workspace_id = ? AND owner = ? ORDER BY kept_at DESC, file_id").all(workspace, owner) as DraftRow[]).map(storedDraft);
    },
    removeDraft(workspace, fileId, owner) {
      return database.prepare("DELETE FROM file_drafts WHERE workspace_id = ? AND file_id = ? AND owner = ?").run(workspace, fileId, owner).changes > 0;
    },
    fileDrafts(workspace, fileId) {
      return (database.prepare("SELECT * FROM file_drafts WHERE workspace_id = ? AND file_id = ? ORDER BY kept_at, owner").all(workspace, fileId) as DraftRow[]).map(storedDraft);
    },
    expiredUploads(now, limit) {
      return (database.prepare("SELECT * FROM file_uploads WHERE expires_at < ? ORDER BY expires_at, id LIMIT ?").all(now, limit) as UploadRow[]).map(storedUpload);
    },
    labelDefinitions(workspace, includeArchived = false) {
      const sql = includeArchived
        ? "SELECT * FROM drive_label_definitions WHERE workspace_id = ? ORDER BY name, id"
        : "SELECT * FROM drive_label_definitions WHERE workspace_id = ? AND state = 'active' ORDER BY name, id";
      return (database.prepare(sql).all(workspace) as LabelDefinitionRow[]).map(labelDefinitionFromRow);
    },
    labelDefinition(workspace, id) {
      const row = database.prepare("SELECT * FROM drive_label_definitions WHERE workspace_id = ? AND id = ?").get(workspace, id) as LabelDefinitionRow | undefined;
      return row && labelDefinitionFromRow(row);
    },
    createLabelDefinition(workspace, definition) {
      database.prepare(`INSERT INTO drive_label_definitions (${labelDefinitionColumns.join(", ")}) VALUES (${labelDefinitionColumns.map(() => "?").join(", ")})`)
        .run(...labelDefinitionValues(workspace, definition));
    },
    updateLabelDefinition(workspace, definition, expectedVersion) {
      return database.prepare(`
        UPDATE drive_label_definitions
        SET name = ?, description = ?, color = ?, fields_json = ?, rules_json = ?, state = ?, version = ?, updated_at = ?, updated_by = ?
        WHERE workspace_id = ? AND id = ? AND version = ?
      `).run(
        definition.name, definition.description, definition.color ?? null, JSON.stringify(definition.fields),
        definition.rules ? JSON.stringify(definition.rules) : null,
        definition.state, definition.version, definition.updatedAt, definition.updatedBy,
        workspace, definition.id, expectedVersion,
      ).changes > 0;
    },
    fileLabels(workspace, fileId) {
      return (database.prepare("SELECT * FROM drive_file_labels WHERE workspace_id = ? AND file_id = ? ORDER BY label_id")
        .all(workspace, fileId) as FileLabelRow[]).map(fileLabelFromRow);
    },
    allFileLabels(workspace) {
      return (database.prepare("SELECT * FROM drive_file_labels WHERE workspace_id = ? ORDER BY file_id, label_id")
        .all(workspace) as FileLabelRow[]).map(fileLabelFromRow);
    },
    fileLabelRules(workspace, fileIds) {
      const query = database.prepare(fileLabelRulesQuery("?", fileIds && "SELECT value FROM json_each(?)"));
      const rows = fileIds ? query.all(workspace, JSON.stringify(fileIds)) : query.all(workspace);
      return (rows as FileLabelRuleRow[]).map(fileLabelRuleFromRow);
    },
    putFileLabel(workspace, record) {
      const kept = database.prepare(`
        INSERT INTO drive_file_labels (${fileLabelColumns.join(", ")})
        SELECT ${fileLabelColumns.map(() => "?").join(", ")}
        WHERE EXISTS (SELECT 1 FROM files WHERE workspace_id = ? AND id = ?)
          AND EXISTS (SELECT 1 FROM drive_label_definitions WHERE workspace_id = ? AND id = ?)
        ON CONFLICT (workspace_id, file_id, label_id) DO UPDATE
        SET values_json = excluded.values_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by
      `).run(...fileLabelValues(workspace, record), workspace, record.fileId, workspace, record.labelId);
      if (!kept.changes) throw new Error("There is no such file or label in the organization.");
    },
    removeFileLabel(workspace, fileId, labelId) {
      return database.prepare("DELETE FROM drive_file_labels WHERE workspace_id = ? AND file_id = ? AND label_id = ?")
        .run(workspace, fileId, labelId).changes > 0;
    },
    contentSizes(workspace) {
      const rows = database.prepare(`
        SELECT file_id, COALESCE(size, LENGTH(CAST(body AS BLOB)), 0) AS bytes
        FROM file_contents
        WHERE workspace_id = ?
      `).all(workspace) as { file_id: string; bytes: number }[];
      const result: Record<string, number> = {};
      for (const row of rows) result[row.file_id] = Number(row.bytes) || 0;
      return result;
    },
    draftSizes(workspace) {
      const rows = database.prepare(`
        SELECT owner, COUNT(*) AS count, COALESCE(SUM(LENGTH(CAST(body AS BLOB))), 0) AS bytes
        FROM file_drafts
        WHERE workspace_id = ?
        GROUP BY owner
      `).all(workspace) as { owner: string; count: number; bytes: number }[];
      let count = 0;
      let totalBytes = 0;
      const byUser: Record<string, number> = {};
      for (const row of rows) {
        const c = Number(row.count) || 0;
        const b = Number(row.bytes) || 0;
        count += c;
        totalBytes += b;
        byUser[row.owner] = b;
      }
      return { count, totalBytes, byUser };
    },
    putOrganizePlan(workspace, plan) {
      database.prepare(`
        INSERT INTO drive_ai_organize_plans (workspace_id, id, user_id, status, plan_json, created_at, expires_at, applied_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (workspace_id, id) DO UPDATE
        SET status = excluded.status, plan_json = excluded.plan_json, expires_at = excluded.expires_at, applied_at = excluded.applied_at
      `).run(workspace, plan.id, plan.userId, plan.status, JSON.stringify(plan.plan), plan.createdAt, plan.expiresAt, plan.appliedAt ?? null);
    },
    organizePlan(workspace, id) {
      const row = database.prepare("SELECT id, user_id, status, plan_json, created_at, expires_at, applied_at FROM drive_ai_organize_plans WHERE workspace_id = ? AND id = ?").get(workspace, id) as OrganizePlanRow | undefined;
      return row && organizePlanFromRow(row);
    },
    updateOrganizePlanStatus(workspace, id, userId, fromStatus, toStatus, now, appliedAt) {
      return database.prepare(`
        UPDATE drive_ai_organize_plans
        SET status = ?, applied_at = COALESCE(?, applied_at)
        WHERE workspace_id = ? AND id = ? AND user_id = ? AND status = ? AND expires_at > ?
      `).run(toStatus, appliedAt ?? null, workspace, id, userId, fromStatus, now).changes > 0;
    },
    fileVersions(workspace, fileId) {
      return (database.prepare("SELECT * FROM drive_file_versions WHERE workspace_id = ? AND file_id = ? ORDER BY version_number ASC")
        .all(workspace, fileId) as FileVersionRow[]).map(fileVersionFromRow);
    },
    latestFileVersion(workspace, fileId) {
      const row = database.prepare("SELECT * FROM drive_file_versions WHERE workspace_id = ? AND file_id = ? ORDER BY version_number DESC LIMIT 1")
        .get(workspace, fileId) as FileVersionRow | undefined;
      return row && fileVersionFromRow(row);
    },
    latestFileEditors(workspace, fileIds) {
      const rows = database.prepare(`
        SELECT requested.value AS file_id, (
          SELECT created_by FROM drive_file_versions
          WHERE workspace_id = ? AND file_id = requested.value ORDER BY version_number DESC LIMIT 1
        ) AS created_by FROM json_each(?) requested`)
        .all(workspace, JSON.stringify(fileIds)) as { file_id: string; created_by: string | null }[];
      const editors = new Map<string, string>();
      for (const row of rows) if (row.created_by !== null) editors.set(row.file_id, row.created_by);
      return editors;
    },
    putFileVersion(workspace, version) {
      database.prepare(`
        INSERT INTO drive_file_versions (${fileVersionColumns.join(", ")})
        VALUES (${fileVersionColumns.map(() => "?").join(", ")})
        ON CONFLICT (workspace_id, id) DO UPDATE
        SET content_revision = excluded.content_revision, content_hash = excluded.content_hash,
            size = excluded.size, note = excluded.note
      `).run(...fileVersionValues(workspace, version));
    },
    fileLock(workspace, fileId) {
      const row = database.prepare("SELECT * FROM drive_file_locks WHERE workspace_id = ? AND file_id = ?")
        .get(workspace, fileId) as FileLockRow | undefined;
      return row && fileLockFromRow(row);
    },
    allLockedFiles(workspace) {
      return (database.prepare("SELECT * FROM drive_file_locks WHERE workspace_id = ? AND locked = 1 ORDER BY file_id")
        .all(workspace) as FileLockRow[]).map(fileLockFromRow);
    },
    putFileLock(workspace, lock) {
      database.prepare(`
        INSERT INTO drive_file_locks (${fileLockColumns.join(", ")})
        VALUES (${fileLockColumns.map(() => "?").join(", ")})
        ON CONFLICT (workspace_id, file_id) DO UPDATE
        SET locked = excluded.locked, locked_by = excluded.locked_by, locked_at = excluded.locked_at,
            lock_reason = excluded.lock_reason, locked_for_approval_id = excluded.locked_for_approval_id,
            note = excluded.note, unlocked_by = excluded.unlocked_by, unlocked_at = excluded.unlocked_at,
            unlock_reason = excluded.unlock_reason
      `).run(...fileLockValues(workspace, lock));
    },
    fileApprovals(workspace, filter = {}) {
      const clauses = ["workspace_id = ?"];
      const params: unknown[] = [workspace];
      if (filter.fileId) { clauses.push("file_id = ?"); params.push(filter.fileId); }
      if (filter.status) { clauses.push("status = ?"); params.push(filter.status); }
      const limitSql = filter.limit !== undefined ? " LIMIT ?" : "";
      if (filter.limit !== undefined) params.push(filter.limit);
      return (database.prepare(`SELECT * FROM drive_file_approvals WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, id DESC${limitSql}`)
        .all(...params) as FileApprovalRow[]).map(fileApprovalFromRow);
    },
    fileApproval(workspace, id) {
      const row = database.prepare("SELECT * FROM drive_file_approvals WHERE workspace_id = ? AND id = ?")
        .get(workspace, id) as FileApprovalRow | undefined;
      return row && fileApprovalFromRow(row);
    },
    putFileApproval(workspace, approval) {
      database.prepare(`
        INSERT INTO drive_file_approvals (${fileApprovalColumns.join(", ")})
        VALUES (${fileApprovalColumns.map(() => "?").join(", ")})
        ON CONFLICT (workspace_id, id) DO UPDATE
        SET status = excluded.status, version_number = excluded.version_number, version_id = excluded.version_id,
            content_revision = excluded.content_revision, content_hash = excluded.content_hash,
            message = excluded.message, due_at = excluded.due_at, lock_on_request = excluded.lock_on_request,
            request_id = excluded.request_id, reset_count = excluded.reset_count,
            approval_summary = excluded.approval_summary, updated_at = excluded.updated_at,
            completed_at = excluded.completed_at
      `).run(...fileApprovalValues(workspace, approval));
    },
    fileApprovalSteps(workspace, approvalId) {
      return (database.prepare("SELECT * FROM drive_file_approval_steps WHERE workspace_id = ? AND approval_id = ? ORDER BY step_order ASC")
        .all(workspace, approvalId) as FileApprovalStepRow[]).map(fileApprovalStepFromRow);
    },
    allFileApprovalSteps(workspace, approvalIds) {
      if (!approvalIds.length) return [];
      return (database.prepare(`
        SELECT * FROM drive_file_approval_steps
        WHERE workspace_id = ? AND approval_id IN (SELECT value FROM json_each(?))
        ORDER BY approval_id ASC, step_order ASC
      `).all(workspace, JSON.stringify(approvalIds)) as FileApprovalStepRow[]).map(fileApprovalStepFromRow);
    },
    putFileApprovalStep(workspace, step) {
      database.prepare(`
        INSERT INTO drive_file_approval_steps (${fileApprovalStepColumns.join(", ")})
        VALUES (${fileApprovalStepColumns.map(() => "?").join(", ")})
        ON CONFLICT (workspace_id, id) DO UPDATE
        SET target_label = excluded.target_label, resolved_users_json = excluded.resolved_users_json,
            decision = excluded.decision, comment = excluded.comment, decided_by = excluded.decided_by,
            decided_at = excluded.decided_at, request_id = excluded.request_id,
            member_decisions_json = excluded.member_decisions_json
      `).run(...fileApprovalStepValues(workspace, step));
    },
    fileApprovalHistory(workspace, filter) {
      const clauses = ["workspace_id = ?"];
      const params: unknown[] = [workspace];
      if (filter.fileId) { clauses.push("file_id = ?"); params.push(filter.fileId); }
      if (filter.approvalId) { clauses.push("approval_id = ?"); params.push(filter.approvalId); }
      return (database.prepare(`SELECT * FROM drive_file_approval_history WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC, id ASC`)
        .all(...params) as FileApprovalHistoryRow[]).map(fileApprovalHistoryFromRow);
    },
    addFileApprovalHistory(workspace, entry) {
      database.prepare(`
        INSERT INTO drive_file_approval_history (${fileApprovalHistoryColumns.join(", ")})
        VALUES (${fileApprovalHistoryColumns.map(() => "?").join(", ")})
      `).run(...fileApprovalHistoryValues(workspace, entry));
    },
  }, { joinMethods: ["recordSent"], readJoins: [
    "catalog", "teamDrives", "teamDriveMembers", "findFileWorkspace", "publishSubmission", "publishSubmissionByRequest", "publishSubmissions",
    "publicLink", "publicLinkByHash", "minutesDocument", "labelDefinitions", "fileLabels", "allFileLabels", "fileLabelRules",
    "fileVersions", "latestFileVersion", "latestFileEditors", "fileLock", "allLockedFiles",
    "fileApprovals", "fileApproval", "fileApprovalSteps", "allFileApprovalSteps", "fileApprovalHistory",
  ] });
  return { ...files, checklistTransaction: files.atomically, minutesDocumentTransaction: files.atomically };
}
