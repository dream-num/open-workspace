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
  catalogQuery, contentColumns, contentValues, draftColumns, draftValues, fileColumns, fileEntry, fileValues, freedPartColumns, freedPartUpdates, freedPartValues, legacyKeys, markOf, ownedEntry, partColumns, partValues,
  settlement, storedContent, storedDraft, storedFreedPart, storedPart, storedUpload, uploadColumns, uploadValues,
  type ContentRow, type DraftRow, type FileRow, type FreedPartRow, type MarkRow, type PartRow, type UploadRow,
  storedSentPlace, type SentPlaceRow,
} from "../schema/files.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

// An entry is replaced only within its organization, and keeps its owner.
const put = `
  INSERT INTO files (${fileColumns.join(", ")}) VALUES (${fileColumns.map((_, index) => `$${index + 1}`).join(", ")})
  ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, name = excluded.name, parent_id = excluded.parent_id,
    created_at = excluded.created_at, modified_at = excluded.modified_at,
    trashed_at = excluded.trashed_at, saved_at = excluded.saved_at,
    template_id = excluded.template_id, watermark = excluded.watermark, import_name = excluded.import_name,
    preview = excluded.preview, media_type = excluded.media_type, size = excluded.size
  WHERE files.workspace_id = excluded.workspace_id
`;

export function postgresFiles(database: PostgresDatabase): FilesRepository {
  const reads = ["access", "config", "organization"];
  const files = catalog(database, reads);
  const checklist = catalog(database, [...reads, "identity", "models", "setup"], true);
  const minutes = catalog(database, [...reads, "identity", "minutes", "recording", "transcription"], true);
  return { ...files, checklistTransaction: checklist.atomically, minutesDocumentTransaction: minutes.atomically };
}

/** Only a checklist commit also holds the stores behind the registered setup probes, in the standard lock order. */
function catalog(database: PostgresDatabase, reads: string[], bounded = false): FilesRepository {
  return repositoryOf<FilesRepository & Required<Pick<FilesRepository, "catalogForReader" | "pooledBytes">>>(database, {
    async firstDayOwners(on, workspace, after, limit) {
      return (await on.query<{ user_id: string }>(`SELECT f.user_id FROM drive_first_day_files f
        WHERE f.workspace_id = $1 AND f.user_id > $2 AND NOT EXISTS (
          SELECT 1 FROM drive_first_day_withdrawals w WHERE w.workspace_id = f.workspace_id AND w.user_id = f.user_id)
        ORDER BY f.user_id LIMIT $3`, [workspace, after, limit])).rows.map(row => row.user_id);
    },
    async firstDayWithdrawn(on, workspace, user) {
      return !!(await on.query("SELECT 1 FROM drive_first_day_withdrawals WHERE workspace_id = $1 AND user_id = $2", [workspace, user])).rowCount;
    },
    async withdrawFirstDay(on, workspace, user) {
      await on.query("INSERT INTO drive_first_day_withdrawals (workspace_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [workspace, user]);
    },
    async publicLink(on, workspace, file) {
      const row = (await on.query<{ details: string }>("SELECT details FROM drive_public_links WHERE workspace_id=$1 AND file_id=$2", [workspace, file])).rows[0];
      return row && JSON.parse(row.details);
    },
    async publicLinkByHash(on, hash) {
      const row = (await on.query<{ details: string }>("SELECT details FROM drive_public_links WHERE token_hash=$1", [hash])).rows[0];
      return row && JSON.parse(row.details);
    },
    async savePublicLink(on, link) {
      (await on.query("INSERT INTO drive_public_links (workspace_id,file_id,token_hash,details) VALUES ($1,$2,$3,$4) ON CONFLICT (workspace_id,file_id) DO UPDATE SET token_hash=excluded.token_hash, details=excluded.details", [link.workspace, link.file, link.hash, JSON.stringify(link)]));
    },
    async removePublicLink(on, workspace, file) {
      (await on.query("DELETE FROM drive_public_links WHERE workspace_id=$1 AND file_id=$2", [workspace, file]));
    },
    async minutesDocument(on, workspace, user, summary, revision) {
      return (await on.query<{ file_id: string }>("SELECT file_id FROM drive_minutes_documents WHERE workspace_id=$1 AND user_id=$2 AND summary_id=$3 AND revision=$4",
        [workspace, user, summary, revision])).rows[0]?.file_id;
    },
    async rememberMinutesDocument(on, workspace, user, summary, revision, file) {
      await on.query("INSERT INTO drive_minutes_documents (workspace_id,user_id,summary_id,revision,file_id) VALUES ($1,$2,$3,$4,$5)", [workspace, user, summary, revision, file]);
    },
    async firstDayPair(on, workspace, user) {
      return (await on.query<FirstDayPair>("SELECT guide, checklist FROM drive_first_day_files WHERE workspace_id = $1 AND user_id = $2", [workspace, user])).rows[0];
    },
    async claimFirstDayPair(on, workspace, user, { guide, checklist }) {
      return (await on.query("INSERT INTO drive_first_day_files (workspace_id, user_id, guide, checklist) SELECT $1, $2, $3, $4 WHERE NOT EXISTS (SELECT 1 FROM drive_first_day_withdrawals WHERE workspace_id = $1 AND user_id = $2) ON CONFLICT (workspace_id, user_id) DO NOTHING", [workspace, user, guide, checklist])).rowCount === 1;
    },
    async createTeamDrive(on, workspace, id, creator) {
      await on.query("INSERT INTO team_drives (workspace_id, drive_id) VALUES ($1, $2)", [workspace, id]);
      await on.query("INSERT INTO team_drive_members (workspace_id, drive_id, user_id, role) VALUES ($1, $2, $3, 'manager')", [workspace, id, creator]);
    },
    async teamDrives(on, workspace, user) {
      return (await on.query<TeamDriveRow>(`
        SELECT d.*, f.name, f.trashed_at, m.role, m.user_id FROM team_drives d
        JOIN files f ON f.workspace_id = d.workspace_id AND f.id = d.drive_id
        LEFT JOIN team_drive_members m ON m.workspace_id = d.workspace_id AND m.drive_id = d.drive_id AND m.user_id = $2
        WHERE d.workspace_id = $1 ORDER BY f.created_at, f.id
      `, [workspace, user])).rows.map(teamDriveRow);
    },
    async teamDriveMembers(on, workspace, id) {
      return (await on.query<TeamDriveMemberRow>(`
        SELECT m.user_id AS "userId", m.role, u.name FROM team_drive_members m
        LEFT JOIN users u ON u.id = m.user_id
        WHERE m.workspace_id = $1 AND m.drive_id = $2 AND m.role IS NOT NULL ORDER BY m.user_id
      `, [workspace, id])).rows.map(teamDriveMember);
    },
    async putTeamDriveMember(on, workspace, id, user, role) {
      await on.query(`
        INSERT INTO team_drive_members (workspace_id, drive_id, user_id, role) VALUES ($1, $2, $3, $4)
        ON CONFLICT (workspace_id, drive_id, user_id) DO UPDATE SET role = excluded.role
      `, [workspace, id, user, role]);
    },
    async putTeamDriveSettings(on, workspace, drive) {
      const updated = await on.query(`
        UPDATE team_drives SET settings_json = $3, locks_json = $4, settings_version = settings_version + 1
        WHERE workspace_id = $1 AND drive_id = $2 AND settings_version = $5
      `, [workspace, drive.id, JSON.stringify(drive.settings), JSON.stringify(drive.locks), drive.settingsVersion]);
      return updated.rowCount === 1;
    },
    async putTeamDriveGovernance(on, workspace, driveId, governance, expectedVersion) {
      const updated = await on.query(`
        UPDATE team_drives SET governance_json = $3, settings_version = settings_version + 1
        WHERE workspace_id = $1 AND drive_id = $2 AND settings_version = $4
      `, [workspace, driveId, JSON.stringify(normalizeTeamDriveGovernance(governance)), expectedVersion]);
      return updated.rowCount === 1;
    },
    async findFileWorkspace(on, fileId) {
      const [row] = (await on.query<FileRow & { owner_name: string | null }>(`
        SELECT files.*, users.name AS owner_name FROM files
        LEFT JOIN users ON users.id = files.owner
        WHERE files.id = $1
      `, [fileId])).rows;
      return row ? { workspace: row.workspace_id, file: ownedEntry(row) } : undefined;
    },
    async putPublishSubmission(on, submission) {
      await on.query(`
        INSERT INTO drive_publish_submissions (${publishSubmissionColumns.join(", ")})
        VALUES (${publishSubmissionColumns.map((_, i) => `$${i + 1}`).join(", ")})
        ON CONFLICT (workspace_id, id) DO UPDATE
        SET request_id = excluded.request_id, source_file_id = excluded.source_file_id,
            source_file_name = excluded.source_file_name, source_revision = excluded.source_revision,
            target_drive_id = excluded.target_drive_id, target_drive_name = excluded.target_drive_name,
            target_folder_id = excluded.target_folder_id, label_id = excluded.label_id,
            supersedes_file_id = excluded.supersedes_file_id, published_file_id = excluded.published_file_id,
            submitter_id = excluded.submitter_id, submitter_name = excluded.submitter_name,
            note = excluded.note, status = excluded.status, required_approvals = excluded.required_approvals,
            approved_count = excluded.approved_count, updated_at = excluded.updated_at, decided_at = excluded.decided_at
      `, publishSubmissionValues(submission));
    },
    async publishSubmission(on, workspace, id) {
      const [row] = (await on.query<PublishSubmissionRow>(
        "SELECT * FROM drive_publish_submissions WHERE workspace_id = $1 AND id = $2",
        [workspace, id],
      )).rows;
      return row && publishSubmissionFromRow(row);
    },
    async publishSubmissionByRequest(on, workspace, requestId) {
      const [row] = (await on.query<PublishSubmissionRow>(
        'SELECT * FROM drive_publish_submissions WHERE workspace_id = $1 AND request_id = $2 ORDER BY created_at DESC, id COLLATE "C" DESC LIMIT 1',
        [workspace, requestId],
      )).rows;
      return row && publishSubmissionFromRow(row);
    },
    async publishSubmissions(on, workspace, filter = {}) {
      const clauses = ["workspace_id = $1"];
      const params: unknown[] = [workspace];
      if (filter.targetDriveId) { params.push(filter.targetDriveId); clauses.push(`target_drive_id = $${params.length}`); }
      if (filter.status) { params.push(filter.status); clauses.push(`status = $${params.length}`); }
      if (filter.submitterId) { params.push(filter.submitterId); clauses.push(`submitter_id = $${params.length}`); }
      let limitSql = "";
      if (filter.limit !== undefined) { params.push(filter.limit); limitSql = ` LIMIT $${params.length}`; }
      return (await on.query<PublishSubmissionRow>(
        `SELECT * FROM drive_publish_submissions WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, id COLLATE "C" DESC${limitSql}`,
        params,
      )).rows.map(publishSubmissionFromRow);
    },
    async updatePublishSubmission(on, workspace, id, patch) {
      const sets: string[] = [];
      const params: unknown[] = [];
      if (patch.status !== undefined) { params.push(patch.status); sets.push(`status = $${params.length}`); }
      if (patch.approvedCount !== undefined) { params.push(Math.max(0, patch.approvedCount)); sets.push(`approved_count = $${params.length}`); }
      if ("publishedFileId" in patch) { params.push(patch.publishedFileId ?? null); sets.push(`published_file_id = $${params.length}`); }
      if (patch.decidedAt !== undefined) { params.push(patch.decidedAt); sets.push(`decided_at = $${params.length}`); }
      if (patch.updatedAt !== undefined) { params.push(patch.updatedAt); sets.push(`updated_at = $${params.length}`); }
      if (sets.length) {
        params.push(workspace, id);
        const [row] = (await on.query<PublishSubmissionRow>(
          `UPDATE drive_publish_submissions SET ${sets.join(", ")} WHERE workspace_id = $${params.length - 1} AND id = $${params.length} RETURNING *`,
          params,
        )).rows;
        return row && publishSubmissionFromRow(row);
      }
      const [row] = (await on.query<PublishSubmissionRow>(
        "SELECT * FROM drive_publish_submissions WHERE workspace_id = $1 AND id = $2",
        [workspace, id],
      )).rows;
      return row && publishSubmissionFromRow(row);
    },
    // In the order the entries were made, as SQLite hands them back.
    list: async (on, workspace, owner) => (await on.query<FileRow>(
      "SELECT * FROM files WHERE workspace_id = $1 AND owner = $2 ORDER BY created_at, id", [workspace, owner])).rows.map(fileEntry),
    async catalogIds(on, workspace, after, limit) {
      return (await on.query<{ id: string }>("SELECT id FROM files WHERE workspace_id=$1 AND id>$2 ORDER BY id LIMIT $3", [workspace, after, limit])).rows.map(row => row.id);
    },
    async catalogForReader(on, workspace, reader, shared) {
      // Only discard someone else's unshared, ordinary root leaves. The recursive
      // query also retains a legacy parent even if its kind has changed.
      const requested = `SELECT id FROM files WHERE workspace_id=$1 AND
        (owner=$2 OR id=ANY($3::text[]) OR parent_id IS NOT NULL OR source_json IS NOT NULL OR kind IN ('folder','project'))`;
      const result = await on.query<FileRow & { owner_name: string | null }>(catalogQuery("$1", requested), [workspace, reader, shared]);
      return result.rows.map(ownedEntry);
    },
    async catalog(on, workspace, ids) {
      // A single top-level entry needs no recursive plan. For a nested entry re-read the whole
      // chain in one statement, so a concurrent move cannot splice two catalog snapshots.
      if (ids?.length === 1) {
        const [file] = (await on.query<FileRow & { owner_name: string | null }>(
          "SELECT files.*, users.name AS owner_name FROM files LEFT JOIN users ON users.id = files.owner WHERE files.workspace_id = $1 AND files.id = $2",
          [workspace, ids[0]])).rows;
        if (!file) return [];
        if (file.parent_id === null) return [ownedEntry(file)];
      }
      const query = catalogQuery("$1", ids ? "SELECT unnest($2::text[])" : undefined);
      return (await on.query<FileRow & { owner_name: string | null }>(query, ids ? [workspace, ids] : [workspace])).rows.map(ownedEntry);
    },
    put: async (on, workspace, owner, file) => { await on.query(put, fileValues(workspace, owner, file)); },
    async marks(on, workspace, user, fileIds) {
      const query = "SELECT file_id, starred, opened_at FROM file_marks WHERE workspace_id = $1 AND user_id = $2";
      const result = fileIds
        ? await on.query<MarkRow>(query + " AND file_id = ANY($3::text[])", [workspace, user, fileIds])
        : await on.query<MarkRow>(query, [workspace, user]);
      return Object.fromEntries(result.rows.map((row) => [row.file_id, markOf(row)]));
    },
    async putMark(on, workspace, user, file, mark) {
      const [there] = (await on.query<MarkRow>("SELECT file_id, starred, opened_at FROM file_marks WHERE workspace_id = $1 AND user_id = $2 AND file_id = $3", [workspace, user, file])).rows;
      const starred = mark.starred ?? Boolean(there?.starred);
      const openedAt = "openedAt" in mark ? mark.openedAt ?? null : there?.opened_at ?? null;
      await on.query(`INSERT INTO file_marks (workspace_id, file_id, user_id, starred, opened_at) SELECT $1, $2, $3, $4, $5 WHERE EXISTS (SELECT 1 FROM files WHERE workspace_id = $1 AND id = $2)
        ON CONFLICT (workspace_id, file_id, user_id) DO UPDATE SET starred = excluded.starred, opened_at = excluded.opened_at`, [workspace, file, user, starred ? 1 : 0, openedAt]);
    },
    async setOwner(on, workspace, id, owner) {
      return ((await on.query("UPDATE files SET owner = $1 WHERE workspace_id = $2 AND id = $3", [owner, workspace, id])).rowCount ?? 0) > 0;
    },
    async taken(on, ids) {
      const found = new Set((await on.query<{ id: string }>("SELECT id FROM files WHERE id = ANY($1) UNION ALL SELECT guide FROM drive_first_day_files WHERE guide = ANY($1) UNION ALL SELECT checklist FROM drive_first_day_files WHERE checklist = ANY($1) UNION ALL SELECT file_id FROM drive_minutes_documents WHERE file_id = ANY($1)", [ids])).rows.map((row) => row.id));
      return ids.filter((id) => found.has(id));
    },
    // The content goes with its entry by the constraint between them.
    async remove(on, workspace, ids) {
      await on.query("DELETE FROM files WHERE workspace_id = $1 AND id = ANY($2)", [workspace, ids]);
    },
    async content(on, workspace, id) {
      const [row] = (await on.query<ContentRow>(`SELECT ${contentColumns} FROM file_contents WHERE workspace_id = $1 AND file_id = $2`, [workspace, id])).rows;
      return row && storedContent(row);
    },
    // Content belongs to a file of the same organization; there is nothing to keep it for otherwise.
    async putContent(on, workspace, id, stored) {
      await on.query(`
        INSERT INTO file_contents (workspace_id, file_id, ${contentColumns})
          SELECT $1, $2, $3, $4, $5, $6, $7, $8 WHERE EXISTS (SELECT 1 FROM files WHERE workspace_id = $1 AND id = $2)
        ON CONFLICT (file_id) DO UPDATE SET kind = excluded.kind, body = excluded.body, media_type = excluded.media_type,
          blob_key = excluded.blob_key, size = excluded.size, sha256 = excluded.sha256
        WHERE file_contents.workspace_id = excluded.workspace_id
      `, [workspace, id, ...contentValues(stored)]);
    },
    async referencedBlobs(on, keys) {
      if (!keys.length) return [];
      const found = new Set((await on.query<{ key: string }>(`
        SELECT blob_key AS key FROM file_contents WHERE kind = 'bytes' AND blob_key = ANY($1)
        UNION SELECT blob_key AS key FROM retained_file_blobs WHERE blob_key = ANY($1)
        UNION SELECT blob_key AS key FROM file_parts WHERE blob_key = ANY($1)
        UNION SELECT blob_key AS key FROM file_parts_freed WHERE blob_key = ANY($1)
        UNION SELECT file_id AS key FROM file_contents WHERE kind = 'bytes' AND blob_key IS NULL AND file_id = ANY($2)
      `, [keys, legacyKeys(keys)])).rows.map((row) => row.key));
      return keys.filter((key) => found.has(key));
    },
    async parts(on, workspace, fileId) {
      // By code unit, as SQLite orders names, whatever the database's collation is.
      return (await on.query<PartRow>('SELECT * FROM file_parts WHERE workspace_id = $1 AND file_id = $2 ORDER BY created_at, name COLLATE "C"', [workspace, fileId])).rows.map(storedPart);
    },
    async part(on, workspace, fileId, name) {
      const [row] = (await on.query<PartRow>("SELECT * FROM file_parts WHERE workspace_id = $1 AND file_id = $2 AND name = $3", [workspace, fileId, name])).rows;
      return row && storedPart(row);
    },
    // A part belongs to a file of the same organization, and a name the file has is never written again.
    async putPart(on, workspace, part) {
      const values = partValues(workspace, part);
      return ((await on.query(`
        INSERT INTO file_parts (${partColumns.join(", ")}) SELECT ${partColumns.map((_, index) => `$${index + 1}`).join(", ")}
        WHERE EXISTS (SELECT 1 FROM files WHERE workspace_id = $1 AND id = $2)
        ON CONFLICT (workspace_id, file_id, name) DO NOTHING
      `, values)).rowCount ?? 0) > 0;
    },
    async uploadFolder(on, workspace, user, app, place) {
      const [row] = (await on.query<{ folder_id: string }>("SELECT folder_id FROM file_upload_folders WHERE workspace_id = $1 AND user_id = $2 AND app = $3 AND place = $4", [workspace, user, app, place])).rows;
      return row?.folder_id;
    },
    // Of two claims at once one wins: the first only where there is none, a replacement only of the folder it read.
    async claimUploadFolder(on, workspace, user, app, place, folder, previous) {
      return ((previous === undefined
        ? await on.query("INSERT INTO file_upload_folders (workspace_id, user_id, app, place, folder_id) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (workspace_id, user_id, app, place) DO NOTHING", [workspace, user, app, place, folder])
        : await on.query("UPDATE file_upload_folders SET folder_id = $1 WHERE workspace_id = $2 AND user_id = $3 AND app = $4 AND place = $5 AND folder_id = $6", [folder, workspace, user, app, place, previous])).rowCount ?? 0) > 0;
    },
    // A record belongs to a file of the same organization; a sending again counts once more and keeps the newer name.
    async recordSent(on, workspace, fileId, sent) {
      return ((await on.query(`
        INSERT INTO file_sent_places (workspace_id, file_id, app, place, sent_by, resource_type, name, first_at, last_at, times)
        SELECT $1, $2, $3, $4, $5, $6, $7, $8, $8, 1 WHERE EXISTS (SELECT 1 FROM files WHERE workspace_id = $1 AND id = $2)
        ON CONFLICT (workspace_id, file_id, app, place, sent_by) DO UPDATE SET resource_type = EXCLUDED.resource_type, name = COALESCE(EXCLUDED.name, file_sent_places.name),
          last_at = GREATEST(file_sent_places.last_at, EXCLUDED.last_at), times = file_sent_places.times + 1
      `, [workspace, fileId, sent.app, sent.place, sent.by, sent.resource, sent.name ?? null, sent.at])).rowCount ?? 0) > 0;
    },
    async sentInApp(on, workspace, app) {
      return (await on.query<SentPlaceRow>("SELECT * FROM file_sent_places WHERE workspace_id = $1 AND app = $2", [workspace, app])).rows.map(storedSentPlace);
    },
    async sentPlaces(on, workspace, fileId) {
      // By code unit, as SQLite orders text, whatever the database's collation is.
      return (await on.query<SentPlaceRow>('SELECT * FROM file_sent_places WHERE workspace_id = $1 AND file_id = $2 ORDER BY last_at DESC, app COLLATE "C", place COLLATE "C", sent_by COLLATE "C"', [workspace, fileId])).rows.map(storedSentPlace);
    },
    async partTotals(on, workspace, fileId) {
      const [row] = (await on.query<{ count: string | number; bytes: string | number }>(
        "SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM file_parts WHERE workspace_id = $1 AND file_id = $2", [workspace, fileId])).rows;
      return { count: Number(row.count), bytes: Number(row.bytes) };
    },
    async partSizes(on, workspace) {
      const { rows } = await on.query<{ file_id: string; bytes: string | number }>("SELECT file_id, SUM(size) AS bytes FROM file_parts WHERE workspace_id = $1 GROUP BY file_id", [workspace]);
      return Object.fromEntries(rows.map((row) => [row.file_id, Number(row.bytes) || 0]));
    },
    async offerPart(on, workspace, fileId, name, at) {
      await on.query("UPDATE file_parts SET offered_at = $1 WHERE workspace_id = $2 AND file_id = $3 AND name = $4", [at, workspace, fileId, name]);
    },
    async freeParts(on, workspace, fileId, names, by, at) {
      const taken = (await on.query<PartRow>('SELECT * FROM file_parts WHERE workspace_id = $1 AND file_id = $2 AND name = ANY($3::text[]) ORDER BY created_at, name COLLATE "C"', [workspace, fileId, [...names]])).rows.map(storedPart);
      for (const part of taken) {
        await on.query(`
          INSERT INTO file_parts_freed (${freedPartColumns.join(", ")}) VALUES (${freedPartColumns.map((_, index) => `$${index + 1}`).join(", ")})
          ON CONFLICT (workspace_id, file_id, name) DO UPDATE SET ${freedPartUpdates}
        `, freedPartValues(workspace, part, by, at));
      }
      await on.query("DELETE FROM file_parts WHERE workspace_id = $1 AND file_id = $2 AND name = ANY($3::text[])", [workspace, fileId, taken.map((part) => part.name)]);
      return taken;
    },
    async settleFreedParts(on, workspace, fileId, names, back) {
      const pending = (await on.query<FreedPartRow>('SELECT * FROM file_parts_freed WHERE workspace_id = $1 AND file_id = $2 AND blob_key IS NOT NULL AND name = ANY($3::text[]) ORDER BY created_at, name COLLATE "C"', [workspace, fileId, [...names]])).rows.map(storedFreedPart);
      const owned = new Set((await on.query<{ name: string }>("SELECT name FROM file_parts WHERE workspace_id = $1 AND file_id = $2", [workspace, fileId])).rows.map((row) => row.name));
      const settled = settlement(pending, owned, back);
      for (const part of settled.back) {
        await on.query("DELETE FROM file_parts_freed WHERE workspace_id = $1 AND file_id = $2 AND name = $3", [workspace, fileId, part.name]);
        await on.query(`INSERT INTO file_parts (${partColumns.join(", ")}) VALUES (${partColumns.map((_, index) => `$${index + 1}`).join(", ")})`, partValues(workspace, part));
      }
      await on.query("UPDATE file_parts_freed SET blob_key = NULL WHERE workspace_id = $1 AND file_id = $2 AND name = ANY($3::text[])", [workspace, fileId, [...names]]);
      return settled;
    },
    async freedParts(on, workspace, fileId) {
      return (await on.query<FreedPartRow>('SELECT * FROM file_parts_freed WHERE workspace_id = $1 AND file_id = $2 ORDER BY created_at, name COLLATE "C"', [workspace, fileId])).rows.map(storedFreedPart);
    },
    async freedPart(on, workspace, fileId, name) {
      const [row] = (await on.query<FreedPartRow>("SELECT * FROM file_parts_freed WHERE workspace_id = $1 AND file_id = $2 AND name = $3", [workspace, fileId, name])).rows;
      return row && storedFreedPart(row);
    },
    async unsettledFrees(on, before, limit) {
      return (await on.query<{ workspace_id: string; file_id: string }>('SELECT DISTINCT workspace_id, file_id COLLATE "C" AS file_id FROM file_parts_freed WHERE blob_key IS NOT NULL AND freed_at < $1 ORDER BY file_id COLLATE "C" LIMIT $2', [before, limit])).rows
        .map((row) => ({ workspace: row.workspace_id, fileId: row.file_id }));
    },
    async putUpload(on, upload) {
      await on.query(`INSERT INTO file_uploads (${uploadColumns.join(", ")}) VALUES (${uploadColumns.map((_, index) => `$${index + 1}`).join(", ")})`, uploadValues(upload));
    },
    async upload(on, workspace, id) {
      const [row] = (await on.query<UploadRow>("SELECT * FROM file_uploads WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows;
      return row && storedUpload(row);
    },
    async claimUpload(on, workspace, id, writer, now, until, clearPersonalUpload) {
      return ((await on.query(`
        UPDATE file_uploads SET writer = $1, writing_until = $2,
          entry_json = CASE WHEN $6::boolean THEN (entry_json::jsonb - 'personalUpload')::text ELSE entry_json END
        WHERE workspace_id = $3 AND id = $4 AND finished_at IS NULL AND (writer IS NULL OR writer = $1 OR writing_until <= $5)
      `, [writer, until, workspace, id, now, Boolean(clearPersonalUpload)])).rowCount ?? 0) > 0;
    },
    async recordUpload(on, workspace, id, writer, kept) {
      return ((await on.query(`
        UPDATE file_uploads SET received = $1, pending_json = $2, writer = NULL, writing_until = NULL WHERE workspace_id = $3 AND id = $4 AND writer = $5
      `, [kept.received, JSON.stringify(kept.pending), workspace, id, writer])).rowCount ?? 0) > 0;
    },
    async finishUpload(on, workspace, id, writer, at) {
      return ((await on.query(`
        UPDATE file_uploads SET finished_at = $1, received = size, writer = NULL, writing_until = NULL
        WHERE workspace_id = $2 AND id = $3 AND writer = $4 AND finished_at IS NULL
      `, [at, workspace, id, writer])).rowCount ?? 0) > 0;
    },
    async removeUpload(on, workspace, id) {
      await on.query("DELETE FROM file_uploads WHERE workspace_id = $1 AND id = $2", [workspace, id]);
    },
    // A draft belongs to a file of the same organization; a newer one of the same person replaces it.
    async putDraft(on, workspace, draft) {
      const kept = await on.query(`
        INSERT INTO file_drafts (${draftColumns.join(", ")}) SELECT ${draftColumns.map((_, index) => `$${index + 1}`).join(", ")}
          WHERE EXISTS (SELECT 1 FROM files WHERE workspace_id = $1 AND id = $2)
        ON CONFLICT (workspace_id, file_id, owner) DO UPDATE SET body = excluded.body, preview = excluded.preview, reason = excluded.reason, base = excluded.base, kept_at = excluded.kept_at
      `, draftValues(workspace, draft));
      if (!kept.rowCount) throw new Error("There is no such file in the organization.");
    },
    async draft(on, workspace, fileId, owner) {
      const [row] = (await on.query<DraftRow>("SELECT * FROM file_drafts WHERE workspace_id = $1 AND file_id = $2 AND owner = $3", [workspace, fileId, owner])).rows;
      return row && storedDraft(row);
    },
    async drafts(on, workspace, owner) {
      return (await on.query<DraftRow>("SELECT * FROM file_drafts WHERE workspace_id = $1 AND owner = $2 ORDER BY kept_at DESC, file_id", [workspace, owner])).rows.map(storedDraft);
    },
    async removeDraft(on, workspace, fileId, owner) {
      return ((await on.query("DELETE FROM file_drafts WHERE workspace_id = $1 AND file_id = $2 AND owner = $3", [workspace, fileId, owner])).rowCount ?? 0) > 0;
    },
    async fileDrafts(on, workspace, fileId) {
      return (await on.query<DraftRow>("SELECT * FROM file_drafts WHERE workspace_id = $1 AND file_id = $2 ORDER BY kept_at, owner", [workspace, fileId])).rows.map(storedDraft);
    },
    async expiredUploads(on, now, limit) {
      return (await on.query<UploadRow>("SELECT * FROM file_uploads WHERE expires_at < $1 ORDER BY expires_at, id LIMIT $2", [now, limit])).rows.map(storedUpload);
    },
    async labelDefinitions(on, workspace, includeArchived = false) {
      const sql = includeArchived
        ? "SELECT * FROM drive_label_definitions WHERE workspace_id = $1 ORDER BY name, id"
        : "SELECT * FROM drive_label_definitions WHERE workspace_id = $1 AND state = 'active' ORDER BY name, id";
      return (await on.query<LabelDefinitionRow>(sql, [workspace])).rows.map(labelDefinitionFromRow);
    },
    async labelDefinition(on, workspace, id) {
      const [row] = (await on.query<LabelDefinitionRow>("SELECT * FROM drive_label_definitions WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows;
      return row && labelDefinitionFromRow(row);
    },
    async createLabelDefinition(on, workspace, definition) {
      await on.query(
        `INSERT INTO drive_label_definitions (${labelDefinitionColumns.join(", ")}) VALUES (${labelDefinitionColumns.map((_, i) => `$${i + 1}`).join(", ")})`,
        labelDefinitionValues(workspace, definition),
      );
    },
    async updateLabelDefinition(on, workspace, definition, expectedVersion) {
      const result = await on.query(`
        UPDATE drive_label_definitions
        SET name = $1, description = $2, color = $3, fields_json = $4, rules_json = $5, state = $6, version = $7, updated_at = $8, updated_by = $9
        WHERE workspace_id = $10 AND id = $11 AND version = $12
      `, [
        definition.name, definition.description, definition.color ?? null, JSON.stringify(definition.fields),
        definition.rules ? JSON.stringify(definition.rules) : null,
        definition.state, definition.version, definition.updatedAt, definition.updatedBy,
        workspace, definition.id, expectedVersion,
      ]);
      return (result.rowCount ?? 0) > 0;
    },
    async fileLabels(on, workspace, fileId) {
      return (await on.query<FileLabelRow>("SELECT * FROM drive_file_labels WHERE workspace_id = $1 AND file_id = $2 ORDER BY label_id", [workspace, fileId])).rows.map(fileLabelFromRow);
    },
    async allFileLabels(on, workspace) {
      return (await on.query<FileLabelRow>("SELECT * FROM drive_file_labels WHERE workspace_id = $1 ORDER BY file_id, label_id", [workspace])).rows.map(fileLabelFromRow);
    },
    async fileLabelRules(on, workspace, fileIds) {
      const query = fileLabelRulesQuery("$1", fileIds && "SELECT unnest($2::text[])");
      return (await on.query<FileLabelRuleRow>(query, fileIds ? [workspace, fileIds] : [workspace])).rows.map(fileLabelRuleFromRow);
    },
    async putFileLabel(on, workspace, record) {
      const kept = await on.query(`
        INSERT INTO drive_file_labels (${fileLabelColumns.join(", ")})
        SELECT ${fileLabelColumns.map((_, i) => `$${i + 1}`).join(", ")}
        WHERE EXISTS (SELECT 1 FROM files WHERE workspace_id = $1 AND id = $2)
          AND EXISTS (SELECT 1 FROM drive_label_definitions WHERE workspace_id = $1 AND id = $3)
        ON CONFLICT (workspace_id, file_id, label_id) DO UPDATE
        SET values_json = excluded.values_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by
      `, fileLabelValues(workspace, record));
      if (!kept.rowCount) throw new Error("There is no such file or label in the organization.");
    },
    async removeFileLabel(on, workspace, fileId, labelId) {
      return ((await on.query("DELETE FROM drive_file_labels WHERE workspace_id = $1 AND file_id = $2 AND label_id = $3", [workspace, fileId, labelId])).rowCount ?? 0) > 0;
    },
    async pooledBytes(on, workspace) {
      // Match countedBytes without sending every file and owner to the caller.
      // Leave parsing of mounted sources (including malformed legacy entries)
      // to the catalog reader. Parts are grouped before joining to avoid double counts.
      const { rows: [row] } = await on.query<{ sources: boolean | null; bytes: string }>(`
        SELECT BOOL_OR(f.source_json IS NOT NULL) AS sources,
          COALESCE(SUM(GREATEST(0, GREATEST(COALESCE(f.size, 0), COALESCE(c.size, OCTET_LENGTH(c.body), 0))
            + COALESCE(p.bytes, 0))), 0)
          + (SELECT COALESCE(SUM(OCTET_LENGTH(body)), 0) FROM file_drafts WHERE workspace_id = $1) AS bytes
        FROM files f
        LEFT JOIN file_contents c ON c.workspace_id = f.workspace_id AND c.file_id = f.id
        LEFT JOIN (SELECT file_id, SUM(size) AS bytes FROM file_parts WHERE workspace_id = $1 GROUP BY file_id) p
          ON p.file_id = f.id
        WHERE f.workspace_id = $1 AND f.kind NOT IN ('folder', 'project')
      `, [workspace]);
      return row.sources ? undefined : Number(row.bytes);
    },
    async contentSizes(on, workspace) {
      const { rows } = await on.query<{ file_id: string; bytes: string | number }>(`
        SELECT file_id, COALESCE(size, OCTET_LENGTH(body), 0) AS bytes
        FROM file_contents
        WHERE workspace_id = $1
      `, [workspace]);
      const result: Record<string, number> = {};
      for (const row of rows) result[row.file_id] = Number(row.bytes) || 0;
      return result;
    },
    async draftSizes(on, workspace) {
      const { rows } = await on.query<{ owner: string; count: string | number; bytes: string | number }>(`
        SELECT owner, COUNT(*) AS count, COALESCE(SUM(OCTET_LENGTH(body)), 0) AS bytes
        FROM file_drafts
        WHERE workspace_id = $1
        GROUP BY owner
      `, [workspace]);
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
    async putOrganizePlan(on, workspace, plan) {
      await on.query(`
        INSERT INTO drive_ai_organize_plans (workspace_id, id, user_id, status, plan_json, created_at, expires_at, applied_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (workspace_id, id) DO UPDATE
        SET status = excluded.status, plan_json = excluded.plan_json, expires_at = excluded.expires_at, applied_at = excluded.applied_at
      `, [workspace, plan.id, plan.userId, plan.status, JSON.stringify(plan.plan), plan.createdAt, plan.expiresAt, plan.appliedAt ?? null]);
    },
    async organizePlan(on, workspace, id) {
      const [row] = (await on.query<OrganizePlanRow>(
        "SELECT id, user_id, status, plan_json, created_at, expires_at, applied_at FROM drive_ai_organize_plans WHERE workspace_id = $1 AND id = $2",
        [workspace, id],
      )).rows;
      return row && organizePlanFromRow(row);
    },
    async updateOrganizePlanStatus(on, workspace, id, userId, fromStatus, toStatus, now, appliedAt) {
      const result = await on.query(`
        UPDATE drive_ai_organize_plans
        SET status = $1, applied_at = COALESCE($2, applied_at)
        WHERE workspace_id = $3 AND id = $4 AND user_id = $5 AND status = $6 AND expires_at > $7
      `, [toStatus, appliedAt ?? null, workspace, id, userId, fromStatus, now]);
      return (result.rowCount ?? 0) > 0;
    },
    async fileVersions(on, workspace, fileId) {
      return (await on.query<FileVersionRow>(
        "SELECT * FROM drive_file_versions WHERE workspace_id = $1 AND file_id = $2 ORDER BY version_number ASC",
        [workspace, fileId],
      )).rows.map(fileVersionFromRow);
    },
    async latestFileVersion(on, workspace, fileId) {
      const [row] = (await on.query<FileVersionRow>(
        "SELECT * FROM drive_file_versions WHERE workspace_id = $1 AND file_id = $2 ORDER BY version_number DESC LIMIT 1",
        [workspace, fileId],
      )).rows;
      return row && fileVersionFromRow(row);
    },
    async latestFileEditors(on, workspace, fileIds) {
      // Seek the last version per requested id without scanning each file's history.
      const { rows } = await on.query<{ file_id: string; created_by: string }>(`
        SELECT requested.file_id, latest.created_by FROM unnest($2::text[]) AS requested(file_id)
        CROSS JOIN LATERAL (
          SELECT created_by FROM drive_file_versions
          WHERE workspace_id = $1 AND file_id = requested.file_id ORDER BY version_number DESC LIMIT 1
        ) latest`, [workspace, fileIds]);
      return new Map(rows.map((row) => [row.file_id, row.created_by]));
    },
    async putFileVersion(on, workspace, version) {
      await on.query(`
        INSERT INTO drive_file_versions (${fileVersionColumns.join(", ")})
        VALUES (${fileVersionColumns.map((_, i) => `$${i + 1}`).join(", ")})
        ON CONFLICT (workspace_id, id) DO UPDATE
        SET content_revision = excluded.content_revision, content_hash = excluded.content_hash,
            size = excluded.size, note = excluded.note
      `, fileVersionValues(workspace, version));
    },
    async fileLock(on, workspace, fileId) {
      const [row] = (await on.query<FileLockRow>(
        "SELECT * FROM drive_file_locks WHERE workspace_id = $1 AND file_id = $2",
        [workspace, fileId],
      )).rows;
      return row && fileLockFromRow(row);
    },
    async allLockedFiles(on, workspace) {
      return (await on.query<FileLockRow>(
        `SELECT * FROM drive_file_locks WHERE workspace_id = $1 AND locked = 1 ORDER BY file_id COLLATE "C"`,
        [workspace],
      )).rows.map(fileLockFromRow);
    },
    async putFileLock(on, workspace, lock) {
      await on.query(`
        INSERT INTO drive_file_locks (${fileLockColumns.join(", ")})
        VALUES (${fileLockColumns.map((_, i) => `$${i + 1}`).join(", ")})
        ON CONFLICT (workspace_id, file_id) DO UPDATE
        SET locked = excluded.locked, locked_by = excluded.locked_by, locked_at = excluded.locked_at,
            lock_reason = excluded.lock_reason, locked_for_approval_id = excluded.locked_for_approval_id,
            note = excluded.note, unlocked_by = excluded.unlocked_by, unlocked_at = excluded.unlocked_at,
            unlock_reason = excluded.unlock_reason
      `, fileLockValues(workspace, lock));
    },
    async fileApprovals(on, workspace, filter = {}) {
      const clauses = ["workspace_id = $1"];
      const params: unknown[] = [workspace];
      if (filter.fileId) { params.push(filter.fileId); clauses.push(`file_id = $${params.length}`); }
      if (filter.status) { params.push(filter.status); clauses.push(`status = $${params.length}`); }
      let limitSql = "";
      if (filter.limit !== undefined) { params.push(filter.limit); limitSql = ` LIMIT $${params.length}`; }
      return (await on.query<FileApprovalRow>(
        `SELECT * FROM drive_file_approvals WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, id COLLATE "C" DESC${limitSql}`,
        params,
      )).rows.map(fileApprovalFromRow);
    },
    async fileApproval(on, workspace, id) {
      const [row] = (await on.query<FileApprovalRow>(
        "SELECT * FROM drive_file_approvals WHERE workspace_id = $1 AND id = $2",
        [workspace, id],
      )).rows;
      return row && fileApprovalFromRow(row);
    },
    async putFileApproval(on, workspace, approval) {
      await on.query(`
        INSERT INTO drive_file_approvals (${fileApprovalColumns.join(", ")})
        VALUES (${fileApprovalColumns.map((_, i) => `$${i + 1}`).join(", ")})
        ON CONFLICT (workspace_id, id) DO UPDATE
        SET status = excluded.status, version_number = excluded.version_number, version_id = excluded.version_id,
            content_revision = excluded.content_revision, content_hash = excluded.content_hash,
            message = excluded.message, due_at = excluded.due_at, lock_on_request = excluded.lock_on_request,
            request_id = excluded.request_id, reset_count = excluded.reset_count,
            approval_summary = excluded.approval_summary, updated_at = excluded.updated_at,
            completed_at = excluded.completed_at
      `, fileApprovalValues(workspace, approval));
    },
    async fileApprovalSteps(on, workspace, approvalId) {
      return (await on.query<FileApprovalStepRow>(
        "SELECT * FROM drive_file_approval_steps WHERE workspace_id = $1 AND approval_id = $2 ORDER BY step_order ASC",
        [workspace, approvalId],
      )).rows.map(fileApprovalStepFromRow);
    },
    async allFileApprovalSteps(on, workspace, approvalIds) {
      if (!approvalIds.length) return [];
      return (await on.query<FileApprovalStepRow>(
        `SELECT * FROM drive_file_approval_steps WHERE workspace_id = $1 AND approval_id = ANY($2::text[]) ORDER BY approval_id COLLATE "C" ASC, step_order ASC`,
        [workspace, approvalIds],
      )).rows.map(fileApprovalStepFromRow);
    },
    async putFileApprovalStep(on, workspace, step) {
      await on.query(`
        INSERT INTO drive_file_approval_steps (${fileApprovalStepColumns.join(", ")})
        VALUES (${fileApprovalStepColumns.map((_, i) => `$${i + 1}`).join(", ")})
        ON CONFLICT (workspace_id, id) DO UPDATE
        SET target_label = excluded.target_label, resolved_users_json = excluded.resolved_users_json,
            decision = excluded.decision, comment = excluded.comment, decided_by = excluded.decided_by,
            decided_at = excluded.decided_at, request_id = excluded.request_id,
            member_decisions_json = excluded.member_decisions_json
      `, fileApprovalStepValues(workspace, step));
    },
    async fileApprovalHistory(on, workspace, filter) {
      const clauses = ["workspace_id = $1"];
      const params: unknown[] = [workspace];
      if (filter.fileId) { params.push(filter.fileId); clauses.push(`file_id = $${params.length}`); }
      if (filter.approvalId) { params.push(filter.approvalId); clauses.push(`approval_id = $${params.length}`); }
      return (await on.query<FileApprovalHistoryRow>(
        `SELECT * FROM drive_file_approval_history WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC, id COLLATE "C" ASC`,
        params,
      )).rows.map(fileApprovalHistoryFromRow);
    },
    async addFileApprovalHistory(on, workspace, entry) {
      await on.query(`
        INSERT INTO drive_file_approval_history (${fileApprovalHistoryColumns.join(", ")})
        VALUES (${fileApprovalHistoryColumns.map((_, i) => `$${i + 1}`).join(", ")})
      `, fileApprovalHistoryValues(workspace, entry));
    },
  }, { lock: "drive", reads, bounded, joinMethods: ["recordSent"], readJoins: [
    "catalog", "pooledBytes", "teamDrives", "teamDriveMembers", "findFileWorkspace", "publishSubmission", "publishSubmissionByRequest", "publishSubmissions",
    "minutesDocument", "labelDefinitions", "fileLabels", "allFileLabels", "fileLabelRules",
    "fileVersions", "latestFileVersion", "latestFileEditors", "fileLock", "allLockedFiles",
    "fileApprovals", "fileApproval", "fileApprovalSteps", "allFileApprovalSteps", "fileApprovalHistory",
  ] });
}
