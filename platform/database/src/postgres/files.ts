import type { FilesRepository, StoredContent } from "@open-workspace/drive-server/repository";
import { fileColumns, fileEntry, fileValues, optional, type FileRow } from "../schema/files.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

const put = `
  INSERT INTO files (${fileColumns.join(", ")}) VALUES (${fileColumns.map((_, index) => `$${index + 1}`).join(", ")})
  ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, name = excluded.name, parent_id = excluded.parent_id,
    created_at = excluded.created_at, modified_at = excluded.modified_at, opened_at = excluded.opened_at,
    trashed_at = excluded.trashed_at, saved_at = excluded.saved_at, starred = excluded.starred,
    template_id = excluded.template_id, watermark = excluded.watermark, import_name = excluded.import_name,
    preview = excluded.preview, media_type = excluded.media_type, size = excluded.size
  WHERE files.owner = excluded.owner
`;

export function postgresFiles(database: PostgresDatabase): FilesRepository {
  return repositoryOf<FilesRepository>(database, {
    // In the order the entries were made, as SQLite hands them back.
    list: async (on, owner) => (await on.query<FileRow>("SELECT * FROM files WHERE owner = $1 ORDER BY created_at, id", [owner])).rows.map(fileEntry),
    put: async (on, owner, file) => { await on.query(put, fileValues(owner, file)); },
    async taken(on, ids) {
      const found = new Set((await on.query<{ id: string }>("SELECT id FROM files WHERE id = ANY($1)", [ids])).rows.map((row) => row.id));
      return ids.filter((id) => found.has(id));
    },
    // One statement, so that an entry and its content go together even outside a transaction.
    async remove(on, owner, ids) {
      await on.query(`
        WITH gone AS (DELETE FROM files WHERE owner = $1 AND id = ANY($2) RETURNING id)
        DELETE FROM file_contents WHERE file_id IN (SELECT id FROM gone)
      `, [owner, ids]);
    },
    async content(on, id) {
      const [row] = (await on.query<{ kind: StoredContent["kind"]; body: string | null; media_type: string | null }>(
        "SELECT kind, body, media_type FROM file_contents WHERE file_id = $1", [id])).rows;
      return row && { kind: row.kind, body: optional(row.body), mediaType: optional(row.media_type) };
    },
    async putContent(on, id, stored) {
      await on.query(`
        INSERT INTO file_contents (file_id, kind, body, media_type) VALUES ($1, $2, $3, $4)
        ON CONFLICT (file_id) DO UPDATE SET kind = excluded.kind, body = excluded.body, media_type = excluded.media_type
      `, [id, stored.kind, stored.body ?? null, stored.mediaType ?? null]);
    },
  });
}
