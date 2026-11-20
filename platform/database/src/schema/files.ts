import type { WorkspaceFile } from "@open-workspace/core/files";
import type { Migration } from "./migration.ts";

// Text ids, integer milliseconds and plain columns. PostgreSQL keeps the milliseconds as BIGINT, which the
// connection reads back as numbers (postgres/database.ts).
export const filesMigrations: Migration[] = [{
  id: 1,
  name: "files",
  sqlite: `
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
  postgres: `
    CREATE TABLE files (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      parent_id TEXT,
      created_at BIGINT NOT NULL,
      modified_at BIGINT NOT NULL,
      opened_at BIGINT,
      trashed_at BIGINT,
      saved_at BIGINT,
      starred INTEGER NOT NULL DEFAULT 0,
      template_id TEXT,
      watermark TEXT,
      import_name TEXT,
      preview TEXT,
      media_type TEXT,
      size BIGINT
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

/** A row of `files`, as both databases hand it back. */
export interface FileRow {
  id: string; owner: string; kind: string; name: string; parent_id: string | null; created_at: number; modified_at: number;
  opened_at: number | null; trashed_at: number | null; saved_at: number | null; starred: number; template_id: string | null;
  watermark: string | null; import_name: string | null; preview: string | null; media_type: string | null; size: number | null;
}

// An absent field is absent in the entry, as the page stores it, rather than null.
export const optional = <T>(value: T | null) => value ?? undefined;
export const fileEntry = (row: FileRow): WorkspaceFile => ({
  id: row.id, name: row.name, kind: row.kind, parentId: row.parent_id, createdAt: row.created_at, modifiedAt: row.modified_at,
  openedAt: optional(row.opened_at), trashedAt: optional(row.trashed_at), savedAt: optional(row.saved_at),
  starred: row.starred ? true : undefined, templateId: optional(row.template_id), watermark: optional(row.watermark),
  importName: optional(row.import_name), preview: optional(row.preview), mediaType: optional(row.media_type), size: optional(row.size),
});

/** The columns of an entry, in the order of `fileColumns`. */
export const fileColumns = ["id", "owner", "kind", "name", "parent_id", "created_at", "modified_at", "opened_at", "trashed_at", "saved_at",
  "starred", "template_id", "watermark", "import_name", "preview", "media_type", "size"] as const;
export const fileValues = (owner: string, file: WorkspaceFile) => [
  file.id, owner, file.kind, file.name, file.parentId, file.createdAt, file.modifiedAt, file.openedAt ?? null, file.trashedAt ?? null,
  file.savedAt ?? null, file.starred ? 1 : 0, file.templateId ?? null, file.watermark ?? null, file.importName ?? null,
  file.preview ?? null, file.mediaType ?? null, file.size ?? null,
];
