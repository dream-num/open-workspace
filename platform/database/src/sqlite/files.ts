import type { WorkspaceFile } from "../../../core/src/files.ts";
import type { FilesRepository, StoredContent } from "../../../../modules/drive/server/repository.ts";
import { repositoryOf, type Migration, type SqliteDatabase } from "./database.ts";

// Text ids, integer milliseconds and plain columns: nothing here that PostgreSQL would not take as it is.
export const filesMigrations: Migration[] = [{
  id: 1,
  name: "files",
  sql: `
    CREATE TABLE files (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      parent_id TEXT,
      created_at INTEGER NOT NULL,
      modified_at INTEGER NOT NULL,
      opened_at INTEGER,
      trashed_at INTEGER,
      saved_at INTEGER,
      starred INTEGER NOT NULL DEFAULT 0,
      template_id TEXT,
      watermark TEXT,
      import_name TEXT,
      preview TEXT,
      media_type TEXT,
      size INTEGER
    );
    CREATE INDEX files_owner ON files (owner);
    CREATE TABLE file_contents (
      file_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      body TEXT,
      media_type TEXT
    );
  `,
}];

interface Row {
  id: string; owner: string; kind: string; name: string; parent_id: string | null; created_at: number; modified_at: number;
  opened_at: number | null; trashed_at: number | null; saved_at: number | null; starred: number; template_id: string | null;
  watermark: string | null; import_name: string | null; preview: string | null; media_type: string | null; size: number | null;
}

// An absent field is absent in the entry, as the page stores it, rather than null.
const optional = <T>(value: T | null) => value ?? undefined;
const entry = (row: Row): WorkspaceFile => ({
  id: row.id, name: row.name, kind: row.kind, parentId: row.parent_id, createdAt: row.created_at, modifiedAt: row.modified_at,
  openedAt: optional(row.opened_at), trashedAt: optional(row.trashed_at), savedAt: optional(row.saved_at),
  starred: row.starred ? true : undefined, templateId: optional(row.template_id), watermark: optional(row.watermark),
  importName: optional(row.import_name), preview: optional(row.preview), mediaType: optional(row.media_type), size: optional(row.size),
});

export function sqliteFiles(database: SqliteDatabase): FilesRepository {
  const list = database.prepare("SELECT * FROM files WHERE owner = ?");
  const put = database.prepare(`
    INSERT INTO files (id, owner, kind, name, parent_id, created_at, modified_at, opened_at, trashed_at, saved_at, starred,
      template_id, watermark, import_name, preview, media_type, size)
    VALUES (@id, @owner, @kind, @name, @parentId, @createdAt, @modifiedAt, @openedAt, @trashedAt, @savedAt, @starred,
      @templateId, @watermark, @importName, @preview, @mediaType, @size)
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
    list: (owner) => (list.all(owner) as Row[]).map(entry),
    put(owner, file) {
      put.run({
        id: file.id, owner, kind: file.kind, name: file.name, parentId: file.parentId, createdAt: file.createdAt,
        modifiedAt: file.modifiedAt, openedAt: file.openedAt ?? null, trashedAt: file.trashedAt ?? null, savedAt: file.savedAt ?? null,
        starred: file.starred ? 1 : 0, templateId: file.templateId ?? null, watermark: file.watermark ?? null,
        importName: file.importName ?? null, preview: file.preview ?? null, mediaType: file.mediaType ?? null, size: file.size ?? null,
      });
    },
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
