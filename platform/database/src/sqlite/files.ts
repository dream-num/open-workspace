import type { FilesRepository } from "@open-workspace/drive-server/repository";
import { teamDriveMember, teamDriveRow, type TeamDriveMemberRow, type TeamDriveRow } from "../schema/drive.ts";
import {
  catalogQuery, connectionOf, connectionValues, contentColumns, contentValues, fileColumns, fileEntry, fileValues, legacyKeys, markOf, ownedEntry, storedContent,
  uploadOf, uploadValues, type ConnectionRow, type ContentRow, type FileRow, type MarkRow, type UploadRow,
} from "../schema/files.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteFiles(database: SqliteDatabase): FilesRepository {
  const list = database.prepare("SELECT * FROM files WHERE workspace_id = ? AND owner = ?");
  const catalog = database.prepare(catalogQuery("?"));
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
  const taken = database.prepare("SELECT 1 FROM files WHERE id = ?");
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
  return repositoryOf<FilesRepository>(database, {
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
    list: (workspace, owner) => (list.all(workspace, owner) as FileRow[]).map(fileEntry),
    catalog: (workspace) => (catalog.all(workspace) as (FileRow & { owner_name: string | null })[]).map(ownedEntry),
    put: (workspace, owner, file) => void put.run(...fileValues(workspace, owner, file)),
    taken: (ids) => ids.filter((id) => taken.get(id)),
    setOwner: (workspace, id, owner) => setOwner.run(owner, workspace, id).changes > 0,
    // The content goes with its entry by the constraint between them.
    remove(workspace, ids) {
      for (const id of ids) remove.run(workspace, id);
    },
    marks: (workspace, user) => Object.fromEntries((marks.all(workspace, user) as MarkRow[]).map((row) => [row.file_id, markOf(row)])),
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
    putUpload(workspace, upload) {
      // An upload belongs to a file of the same organization; there is nothing to keep it for otherwise.
      if (!owned.get(workspace, upload.fileId)) return;
      database.prepare(`INSERT INTO file_uploads (workspace_id, id, file_id, user_id, size, kept, sha256, state, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...uploadValues(workspace, upload));
    },
    upload(workspace, id) {
      const row = database.prepare("SELECT * FROM file_uploads WHERE workspace_id = ? AND id = ?").get(workspace, id) as UploadRow | undefined;
      return row && uploadOf(row);
    },
    advanceUpload(workspace, id, from, offset, state) {
      return database.prepare("UPDATE file_uploads SET kept = ?, state = ? WHERE workspace_id = ? AND id = ? AND kept = ?")
        .run(offset, JSON.stringify(state), workspace, id, from).changes > 0;
    },
    removeUpload(workspace, id) {
      database.prepare("DELETE FROM file_uploads WHERE workspace_id = ? AND id = ?").run(workspace, id);
    },
    expiredUploads(before) {
      return (database.prepare("SELECT * FROM file_uploads WHERE expires_at < ? ORDER BY expires_at").all(before) as UploadRow[])
        .map((row) => ({ ...uploadOf(row), workspace: row.workspace_id }));
    },
    connections(workspace, user) {
      return (database.prepare("SELECT * FROM source_connections WHERE workspace_id = ? AND user_id = ? ORDER BY created_at, id").all(workspace, user) as ConnectionRow[]).map(connectionOf);
    },
    putConnection(workspace, connection) {
      database.prepare(`INSERT INTO source_connections (workspace_id, id, user_id, kind, address, account, name, secret_ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET address = excluded.address, account = excluded.account, name = excluded.name, secret_ref = excluded.secret_ref
        WHERE source_connections.workspace_id = excluded.workspace_id AND source_connections.user_id = excluded.user_id`).run(...connectionValues(workspace, connection));
    },
    removeConnection(workspace, user, id) {
      return database.prepare("DELETE FROM source_connections WHERE workspace_id = ? AND user_id = ? AND id = ?").run(workspace, user, id).changes > 0;
    },
    referencedBlobs(keys) {
      if (!keys.length) return [];
      const marks = keys.map(() => "?").join(", ");
      const legacy = legacyKeys(keys);
      const found = new Set((database.prepare(`
        SELECT blob_key AS key FROM file_contents WHERE kind = 'bytes' AND blob_key IN (${marks})
        ${legacy.length ? `UNION SELECT file_id AS key FROM file_contents WHERE kind = 'bytes' AND blob_key IS NULL AND file_id IN (${legacy.map(() => "?").join(", ")})` : ""}
      `).all(...keys, ...legacy) as { key: string }[]).map((row) => row.key));
      return keys.filter((key) => found.has(key));
    },
  });
}
