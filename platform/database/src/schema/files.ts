import type { WorkspaceFile } from "@open-workspace/core/files";
import type { StoredConnection, StoredContent, StoredUpload } from "@open-workspace/drive-server/repository";
import type { Migration } from "./migration.ts";

// Text ids, integer milliseconds and plain columns. PostgreSQL keeps the milliseconds as BIGINT, which the
// connection reads back as numbers (postgres/database.ts).
/** The columns a file had before organizations, which the move to them copies. */
const movedColumns = "id, owner, kind, name, parent_id, created_at, modified_at, opened_at, trashed_at, saved_at, starred, template_id, watermark, import_name, preview, media_type, size";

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
}, {
  // Every file belongs to an organization (W4.1): the files a deployment had become its first organization's. A
  // file's content can only be its own organization's, by constraint. SQLite cannot add either to a table, so its
  // two tables are made again and their rows copied.
  id: 6,
  name: "files in organizations",
  sqlite: `
    CREATE TABLE files_moved (
      workspace_id TEXT NOT NULL REFERENCES workspaces (id),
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
      size INTEGER,
      UNIQUE (workspace_id, id)
    );
    INSERT INTO files_moved (workspace_id, ${movedColumns}) SELECT 'default', ${movedColumns} FROM files;
    DROP TABLE files;
    ALTER TABLE files_moved RENAME TO files;
    CREATE INDEX files_owner ON files (workspace_id, owner);
    CREATE INDEX files_parent ON files (workspace_id, parent_id);
    CREATE TABLE file_contents_moved (
      workspace_id TEXT NOT NULL,
      file_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      body TEXT,
      media_type TEXT,
      FOREIGN KEY (workspace_id, file_id) REFERENCES files (workspace_id, id) ON DELETE CASCADE
    );
    INSERT INTO file_contents_moved (workspace_id, file_id, kind, body, media_type)
      SELECT 'default', file_id, kind, body, media_type FROM file_contents WHERE file_id IN (SELECT id FROM files);
    DROP TABLE file_contents;
    ALTER TABLE file_contents_moved RENAME TO file_contents;
  `,
  postgres: `
    ALTER TABLE files ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'default' REFERENCES workspaces (id);
    ALTER TABLE files ALTER COLUMN workspace_id DROP DEFAULT;
    ALTER TABLE files ADD CONSTRAINT files_in_workspace UNIQUE (workspace_id, id);
    DROP INDEX files_owner;
    CREATE INDEX files_owner ON files (workspace_id, owner);
    CREATE INDEX files_parent ON files (workspace_id, parent_id);
    DELETE FROM file_contents WHERE file_id NOT IN (SELECT id FROM files);
    ALTER TABLE file_contents ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'default';
    ALTER TABLE file_contents ALTER COLUMN workspace_id DROP DEFAULT;
    ALTER TABLE file_contents ADD CONSTRAINT file_contents_of_file
      FOREIGN KEY (workspace_id, file_id) REFERENCES files (workspace_id, id) ON DELETE CASCADE;
  `,
}, {
  // N1: bytes are kept in the deployment's store of bytes under a key written once, with their size and SHA-256 as
  // they arrived. A row from before names no key, and its bytes stay under the file's id.
  id: 20,
  name: "keys of the store of bytes",
  sqlite: `
    ALTER TABLE file_contents ADD COLUMN blob_key TEXT;
    ALTER TABLE file_contents ADD COLUMN size INTEGER;
    ALTER TABLE file_contents ADD COLUMN sha256 TEXT;
    CREATE INDEX file_contents_blob ON file_contents (blob_key);
  `,
  postgres: `
    ALTER TABLE file_contents ADD COLUMN blob_key TEXT;
    ALTER TABLE file_contents ADD COLUMN size BIGINT;
    ALTER TABLE file_contents ADD COLUMN sha256 TEXT;
    CREATE INDEX file_contents_blob ON file_contents (blob_key);
  `,
}, {
  // K4: an upload sent in parts, which the next request, or another process, goes on with from where it was.
  id: 21,
  name: "uploads under way",
  sqlite: uploadsTable("INTEGER"),
  postgres: uploadsTable("BIGINT"),
}, {
  // W11: each person's connections to outside sources of files, with the reference of their sealed secret.
  id: 22,
  name: "connections to outside sources",
  sqlite: connectionsTable("INTEGER"),
  postgres: connectionsTable("BIGINT"),
}];

/** A row of `source_connections`, as both databases hand it back. */
export interface ConnectionRow { id: string; user_id: string; kind: string; address: string; account: string; name: string | null; secret_ref: string; created_at: number }
export const connectionOf = (row: ConnectionRow): StoredConnection => ({
  id: row.id, user: row.user_id, kind: row.kind, address: row.address, account: row.account, ...(row.name ? { name: row.name } : {}), secret: row.secret_ref, createdAt: row.created_at,
});
export const connectionValues = (workspace: string, connection: StoredConnection) => [
  workspace, connection.id, connection.user, connection.kind, connection.address, connection.account, connection.name ?? null, connection.secret, connection.createdAt,
];

/** A row of `file_uploads`, as both databases hand it back. */
export interface UploadRow {
  workspace_id: string; id: string; file_id: string; user_id: string; size: number; kept: number; sha256: string | null; state: string; created_at: number; expires_at: number;
}
export const uploadOf = (row: UploadRow): StoredUpload => ({
  id: row.id, fileId: row.file_id, user: row.user_id, size: row.size, offset: row.kept, ...(row.sha256 ? { sha256: row.sha256 } : {}),
  state: JSON.parse(row.state), createdAt: row.created_at, expiresAt: row.expires_at,
});
export const uploadValues = (workspace: string, upload: StoredUpload) => [
  workspace, upload.id, upload.fileId, upload.user, upload.size, upload.offset, upload.sha256 ?? null, JSON.stringify(upload.state), upload.createdAt, upload.expiresAt,
];

function connectionsTable(integer: string) {
  return `
    CREATE TABLE source_connections (
      workspace_id TEXT NOT NULL REFERENCES workspaces (id),
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      address TEXT NOT NULL,
      account TEXT NOT NULL,
      name TEXT,
      secret_ref TEXT NOT NULL,
      created_at ${integer} NOT NULL
    );
    CREATE INDEX source_connections_person ON source_connections (workspace_id, user_id);
  `;
}

function uploadsTable(integer: string) {
  return `
    CREATE TABLE file_uploads (
      workspace_id TEXT NOT NULL,
      id TEXT PRIMARY KEY,
      file_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      size ${integer} NOT NULL,
      kept ${integer} NOT NULL,
      sha256 TEXT,
      state TEXT NOT NULL,
      created_at ${integer} NOT NULL,
      expires_at ${integer} NOT NULL,
      FOREIGN KEY (workspace_id, file_id) REFERENCES files (workspace_id, id) ON DELETE CASCADE
    );
    CREATE INDEX file_uploads_expiry ON file_uploads (expires_at);
  `;
}

/** A row of `file_contents`, as both databases hand it back. */
export interface ContentRow { kind: StoredContent["kind"]; body: string | null; media_type: string | null; blob_key: string | null; size: number | null; sha256: string | null }
export const contentColumns = "kind, body, media_type, blob_key, size, sha256";
export const storedContent = (row: ContentRow): StoredContent => ({
  kind: row.kind, body: optional(row.body), mediaType: optional(row.media_type), blob: optional(row.blob_key), size: optional(row.size), sha256: optional(row.sha256),
});
export const contentValues = (stored: StoredContent) =>
  [stored.kind, stored.body ?? null, stored.mediaType ?? null, stored.blob ?? null, stored.size ?? null, stored.sha256 ?? null];
/** Keys without a dot are files' ids: the bytes of content stored before N1, which names no key. */
export const legacyKeys = (keys: string[]) => keys.filter((key) => !key.includes("."));

/** A row of `files`, as both databases hand it back. */
export interface FileRow {
  workspace_id: string; id: string; owner: string; kind: string; name: string; parent_id: string | null; created_at: number; modified_at: number;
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
export const fileColumns = ["workspace_id", "id", "owner", "kind", "name", "parent_id", "created_at", "modified_at", "opened_at", "trashed_at", "saved_at",
  "starred", "template_id", "watermark", "import_name", "preview", "media_type", "size"] as const;
// A star and an opening are each person's own (file_marks), so the entry keeps none.
export const fileValues = (workspace: string, owner: string, file: WorkspaceFile) => [
  workspace, file.id, owner, file.kind, file.name, file.parentId, file.createdAt, file.modifiedAt, null, file.trashedAt ?? null,
  file.savedAt ?? null, 0, file.templateId ?? null, file.watermark ?? null, file.importName ?? null,
  file.preview ?? null, file.mediaType ?? null, file.size ?? null,
];
/** An entry of the catalog with its owner and the owner's name, from `catalogQuery`. */
export const ownedEntry = (row: FileRow & { owner_name: string | null }) => ({ ...fileEntry(row), owner: row.owner, ...(row.owner_name ? { ownerName: row.owner_name } : {}) });
export const catalogQuery = (placeholder: string) =>
  `SELECT files.*, users.name AS owner_name FROM files LEFT JOIN users ON users.id = files.owner WHERE files.workspace_id = ${placeholder} ORDER BY files.created_at, files.id`;
export interface MarkRow { file_id: string; starred: number; opened_at: number | null }
export const markOf = (row: MarkRow) => ({ ...(row.starred ? { starred: true } : {}), ...(row.opened_at !== null ? { openedAt: row.opened_at } : {}) });
