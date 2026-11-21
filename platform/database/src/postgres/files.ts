import type { FilesRepository, StoredContent } from "@open-workspace/drive-server/repository";
import { catalogQuery, fileColumns, fileEntry, fileValues, markOf, optional, ownedEntry, type FileRow, type MarkRow } from "../schema/files.ts";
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
  return repositoryOf<FilesRepository>(database, {
    // In the order the entries were made, as SQLite hands them back.
    list: async (on, workspace, owner) => (await on.query<FileRow>(
      "SELECT * FROM files WHERE workspace_id = $1 AND owner = $2 ORDER BY created_at, id", [workspace, owner])).rows.map(fileEntry),
    catalog: async (on, workspace) => (await on.query<FileRow & { owner_name: string | null }>(catalogQuery("$1"), [workspace])).rows.map(ownedEntry),
    put: async (on, workspace, owner, file) => { await on.query(put, fileValues(workspace, owner, file)); },
    marks: async (on, workspace, user) => Object.fromEntries((await on.query<MarkRow>(
      "SELECT file_id, starred, opened_at FROM file_marks WHERE workspace_id = $1 AND user_id = $2", [workspace, user])).rows.map((row) => [row.file_id, markOf(row)])),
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
      const found = new Set((await on.query<{ id: string }>("SELECT id FROM files WHERE id = ANY($1)", [ids])).rows.map((row) => row.id));
      return ids.filter((id) => found.has(id));
    },
    // The content goes with its entry by the constraint between them.
    async remove(on, workspace, ids) {
      await on.query("DELETE FROM files WHERE workspace_id = $1 AND id = ANY($2)", [workspace, ids]);
    },
    async content(on, workspace, id) {
      const [row] = (await on.query<{ kind: StoredContent["kind"]; body: string | null; media_type: string | null }>(
        "SELECT kind, body, media_type FROM file_contents WHERE workspace_id = $1 AND file_id = $2", [workspace, id])).rows;
      return row && { kind: row.kind, body: optional(row.body), mediaType: optional(row.media_type) };
    },
    // Content belongs to a file of the same organization; there is nothing to keep it for otherwise.
    async putContent(on, workspace, id, stored) {
      await on.query(`
        INSERT INTO file_contents (workspace_id, file_id, kind, body, media_type)
          SELECT $1, $2, $3, $4, $5 WHERE EXISTS (SELECT 1 FROM files WHERE workspace_id = $1 AND id = $2)
        ON CONFLICT (file_id) DO UPDATE SET kind = excluded.kind, body = excluded.body, media_type = excluded.media_type
        WHERE file_contents.workspace_id = excluded.workspace_id
      `, [workspace, id, stored.kind, stored.body ?? null, stored.mediaType ?? null]);
    },
  });
}
