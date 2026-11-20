import type { FilesRepository, StoredContent } from "@open-workspace/drive-server/repository";
import { fileColumns, fileEntry, fileValues, optional, type FileRow } from "../schema/files.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteFiles(database: SqliteDatabase): FilesRepository {
  const list = database.prepare("SELECT * FROM files WHERE owner = ?");
  const put = database.prepare(`
    INSERT INTO files (${fileColumns.join(", ")}) VALUES (${fileColumns.map(() => "?").join(", ")})
    ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, name = excluded.name, parent_id = excluded.parent_id,
      created_at = excluded.created_at, modified_at = excluded.modified_at, opened_at = excluded.opened_at,
      trashed_at = excluded.trashed_at, saved_at = excluded.saved_at, starred = excluded.starred,
      template_id = excluded.template_id, watermark = excluded.watermark, import_name = excluded.import_name,
      preview = excluded.preview, media_type = excluded.media_type, size = excluded.size
    WHERE files.owner = excluded.owner
  `);
  const taken = database.prepare("SELECT 1 FROM files WHERE id = ?");
  const remove = database.prepare("DELETE FROM files WHERE owner = ? AND id = ?");
  const removeContent = database.prepare("DELETE FROM file_contents WHERE file_id = ?");
  const content = database.prepare("SELECT kind, body, media_type FROM file_contents WHERE file_id = ?");
  const putContent = database.prepare(`
    INSERT INTO file_contents (file_id, kind, body, media_type) VALUES (?, ?, ?, ?)
    ON CONFLICT (file_id) DO UPDATE SET kind = excluded.kind, body = excluded.body, media_type = excluded.media_type
  `);
  return repositoryOf<FilesRepository>(database, {
    list: (owner) => (list.all(owner) as FileRow[]).map(fileEntry),
    put: (owner, file) => void put.run(...fileValues(owner, file)),
    taken: (ids) => ids.filter((id) => taken.get(id)),
    remove(owner, ids) {
      for (const id of ids) if (remove.run(owner, id).changes) removeContent.run(id);
    },
    content(id) {
      const row = content.get(id) as { kind: StoredContent["kind"]; body: string | null; media_type: string | null } | undefined;
      return row && { kind: row.kind, body: optional(row.body), mediaType: optional(row.media_type) };
    },
    putContent: (id, stored) => void putContent.run(id, stored.kind, stored.body ?? null, stored.mediaType ?? null),
  });
}
