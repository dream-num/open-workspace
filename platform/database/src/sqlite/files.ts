import type { FilesRepository, StoredContent } from "@open-workspace/drive-server/repository";
import { catalogQuery, fileColumns, fileEntry, fileValues, markOf, optional, ownedEntry, type FileRow, type MarkRow } from "../schema/files.ts";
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
  const content = database.prepare("SELECT kind, body, media_type FROM file_contents WHERE workspace_id = ? AND file_id = ?");
  const owned = database.prepare("SELECT 1 FROM files WHERE workspace_id = ? AND id = ?");
  const putContent = database.prepare(`
    INSERT INTO file_contents (workspace_id, file_id, kind, body, media_type) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (file_id) DO UPDATE SET kind = excluded.kind, body = excluded.body, media_type = excluded.media_type
    WHERE file_contents.workspace_id = excluded.workspace_id
  `);
  return repositoryOf<FilesRepository>(database, {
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
      const row = content.get(workspace, id) as { kind: StoredContent["kind"]; body: string | null; media_type: string | null } | undefined;
      return row && { kind: row.kind, body: optional(row.body), mediaType: optional(row.media_type) };
    },
    putContent(workspace, id, stored) {
      // Content belongs to a file of the same organization; there is nothing to keep it for otherwise.
      if (!owned.get(workspace, id)) return;
      putContent.run(workspace, id, stored.kind, stored.body ?? null, stored.mediaType ?? null);
    },
  });
}
