import type { FilesRepository, StoredContent } from "@open-workspace/drive-server/repository";
import { fileColumns, fileEntry, fileValues, optional, type FileRow } from "../schema/files.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteFiles(database: SqliteDatabase): FilesRepository {
  const list = database.prepare("SELECT * FROM files WHERE workspace_id = ? AND owner = ?");
  // An entry is replaced only within its organization and by its owner.
  const put = database.prepare(`
    INSERT INTO files (${fileColumns.join(", ")}) VALUES (${fileColumns.map(() => "?").join(", ")})
    ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, name = excluded.name, parent_id = excluded.parent_id,
      created_at = excluded.created_at, modified_at = excluded.modified_at, opened_at = excluded.opened_at,
      trashed_at = excluded.trashed_at, saved_at = excluded.saved_at, starred = excluded.starred,
      template_id = excluded.template_id, watermark = excluded.watermark, import_name = excluded.import_name,
      preview = excluded.preview, media_type = excluded.media_type, size = excluded.size
    WHERE files.owner = excluded.owner AND files.workspace_id = excluded.workspace_id
  `);
  const taken = database.prepare("SELECT 1 FROM files WHERE id = ?");
  const remove = database.prepare("DELETE FROM files WHERE workspace_id = ? AND owner = ? AND id = ?");
  const content = database.prepare("SELECT kind, body, media_type FROM file_contents WHERE workspace_id = ? AND file_id = ?");
  const owned = database.prepare("SELECT 1 FROM files WHERE workspace_id = ? AND id = ?");
  const putContent = database.prepare(`
    INSERT INTO file_contents (workspace_id, file_id, kind, body, media_type) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (file_id) DO UPDATE SET kind = excluded.kind, body = excluded.body, media_type = excluded.media_type
    WHERE file_contents.workspace_id = excluded.workspace_id
  `);
  return repositoryOf<FilesRepository>(database, {
    list: (workspace, owner) => (list.all(workspace, owner) as FileRow[]).map(fileEntry),
    put: (workspace, owner, file) => void put.run(...fileValues(workspace, owner, file)),
    taken: (ids) => ids.filter((id) => taken.get(id)),
    // The content goes with its entry by the constraint between them.
    remove(workspace, owner, ids) {
      for (const id of ids) remove.run(workspace, owner, id);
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
