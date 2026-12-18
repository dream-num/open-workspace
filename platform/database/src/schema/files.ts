import type { FileSource, WorkspaceFile } from "@open-workspace/core/files";
import type { FreedPart, StoredContent, StoredDraft, StoredFilePart, StoredSentPlace, StoredUpload } from "@open-workspace/drive-server/repository";
import type { Migration } from "./migration.ts";

// Text ids, integer milliseconds and plain columns. PostgreSQL keeps the milliseconds as BIGINT, which the
// connection reads back as numbers (postgres/database.ts).
/** The columns a file had before organizations, which the move to them copies. */
const movedColumns = "id, owner, kind, name, parent_id, created_at, modified_at, opened_at, trashed_at, saved_at, starred, template_id, watermark, import_name, preview, media_type, size";

const retainedFiles = `
  CREATE TABLE retained_file_blobs (
    workspace_id TEXT NOT NULL, holder_id TEXT NOT NULL, source_id TEXT NOT NULL, sha256 TEXT NOT NULL, blob_key TEXT NOT NULL,
    PRIMARY KEY (workspace_id, holder_id, source_id, sha256),
    FOREIGN KEY (workspace_id, holder_id) REFERENCES files (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX retained_file_blobs_by_key ON retained_file_blobs (blob_key);
`;

// K4: a file sent in parts. A session is its caller's in one organization; it names the file it makes or replaces
// without a reference, since a new file is made only once the bytes are verified. `pending_json` is what the store
// of bytes recorded of the object being written.
const uploadsTable = (integer: string) => `
  CREATE TABLE file_uploads (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    owner TEXT NOT NULL,
    file_id TEXT NOT NULL,
    entry_json TEXT,
    size ${integer} NOT NULL,
    sha256 TEXT NOT NULL,
    received ${integer} NOT NULL,
    pending_json TEXT NOT NULL,
    created_at ${integer} NOT NULL,
    expires_at ${integer} NOT NULL,
    writer TEXT,
    writing_until ${integer},
    finished_at ${integer}
  );
  CREATE INDEX file_uploads_expiry ON file_uploads (expires_at);
`;

// EN1 (ENT-001, ENT-002): a person's draft of a file, kept beside it when a save was refused or kept failing. One per
// person and file; it goes with the file.
const draftsTable = (integer: string) => `
  CREATE TABLE file_drafts (
    workspace_id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    owner TEXT NOT NULL,
    body TEXT NOT NULL,
    preview TEXT NOT NULL,
    reason TEXT NOT NULL CHECK (reason IN ('conflict', 'failed')),
    base ${integer},
    kept_at ${integer} NOT NULL,
    PRIMARY KEY (workspace_id, file_id, owner),
    FOREIGN KEY (workspace_id, file_id) REFERENCES files (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX file_drafts_owner ON file_drafts (workspace_id, owner, kept_at);
`;

// OD1 (decision 0093): named bytes a file owns beside its content. A name is one in its file and is written once;
// `blob_key` is a key of the store of bytes that is this part's alone. A part goes with its file, and an
// organization's parts with the organization.
const partsTable = (integer: string) => `
  CREATE TABLE file_parts (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    file_id TEXT NOT NULL,
    name TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    size ${integer} NOT NULL,
    media_type TEXT NOT NULL,
    file_name TEXT,
    blob_key TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at ${integer} NOT NULL,
    PRIMARY KEY (workspace_id, file_id, name),
    FOREIGN KEY (workspace_id, file_id) REFERENCES files (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX file_parts_blob ON file_parts (blob_key);
`;

// OD2, step 1 (the owner's decision of 2026-12-10 on issue #1287, dropped on 2026-12-11): what a file's content would
// have declared of the parts it uses. `file_part_declarations` held one row per file whose content said which parts it
// uses, `file_part_uses` the names the kept versions use, and `file_parts.unused_since` marked a part no kept version
// names. Nothing ever declared, so the tables are empty and the column null in every store, and since OD2's fourth
// step, which frees a file's space by a person's choice, nothing reads or writes them. They stay until a migration
// drops them, which is a destructive change of its own (Drive's design, under "Open").
const partUsesTables = (integer: string) => `
  CREATE TABLE file_part_declarations (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    file_id TEXT NOT NULL,
    revision ${integer} NOT NULL,
    kept_from ${integer} NOT NULL,
    keeps_versions INTEGER NOT NULL DEFAULT 0,
    declared_by TEXT NOT NULL,
    declared_at ${integer} NOT NULL,
    PRIMARY KEY (workspace_id, file_id),
    FOREIGN KEY (workspace_id, file_id) REFERENCES files (workspace_id, id) ON DELETE CASCADE
  );
  CREATE TABLE file_part_uses (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    file_id TEXT NOT NULL,
    name TEXT NOT NULL,
    revision ${integer} NOT NULL,
    PRIMARY KEY (workspace_id, file_id, name),
    FOREIGN KEY (workspace_id, file_id) REFERENCES files (workspace_id, id) ON DELETE CASCADE
  );
  ALTER TABLE file_parts ADD COLUMN unused_since ${integer};
  CREATE INDEX file_parts_unused ON file_parts (workspace_id, file_id, unused_since) WHERE unused_since IS NOT NULL;
`;

// OD2, step 4: a person frees a file's space. `file_parts.offered_at` is when a part's bytes were last handed in again,
// so that a picture on its way back into the content is not taken. `file_parts_freed` holds what was taken: `blob_key`
// names its bytes until no content was found to name the part again, and the row stays after them, so that older
// versions show the picture as removed and not as missing. A freed part goes with its file.
const freedPartsTable = (integer: string) => `
  ALTER TABLE file_parts ADD COLUMN offered_at ${integer};
  CREATE TABLE file_parts_freed (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    file_id TEXT NOT NULL,
    name TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    size ${integer} NOT NULL,
    media_type TEXT NOT NULL,
    file_name TEXT,
    blob_key TEXT,
    created_by TEXT NOT NULL,
    created_at ${integer} NOT NULL,
    offered_at ${integer},
    freed_by TEXT NOT NULL,
    freed_at ${integer} NOT NULL,
    PRIMARY KEY (workspace_id, file_id, name),
    FOREIGN KEY (workspace_id, file_id) REFERENCES files (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX file_parts_freed_blob ON file_parts_freed (blob_key) WHERE blob_key IS NOT NULL;
`;

// OD3 (decision 0093, points 6 and 7). Each person's upload folders by app and place, `place` empty for the app's own
// folder; Chat's folders made before (decision 0026) are copied in as the app `chat`, so they and their files stay
// where they are and are found by Drive's port. `chat_upload_folders` is left as it was and no longer written.
// And where each file was sent: one row per app, place and sender, which goes with its file. `resource_type` is what the place
// is to the authorization service, which decides who besides the sender may read the row.
const sendingTables = (integer: string) => `
  CREATE TABLE file_upload_folders (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    app TEXT NOT NULL,
    place TEXT NOT NULL,
    folder_id TEXT NOT NULL,
    PRIMARY KEY (workspace_id, user_id, app, place)
  );
  INSERT INTO file_upload_folders (workspace_id, user_id, app, place, folder_id)
    SELECT workspace_id, user_id, 'chat', conversation_id, folder_id FROM chat_upload_folders
    WHERE workspace_id IN (SELECT id FROM workspaces);
  CREATE TABLE file_sent_places (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    file_id TEXT NOT NULL,
    app TEXT NOT NULL,
    place TEXT NOT NULL,
    resource_type TEXT NOT NULL,
    sent_by TEXT NOT NULL,
    name TEXT,
    first_at ${integer} NOT NULL,
    last_at ${integer} NOT NULL,
    times ${integer} NOT NULL,
    PRIMARY KEY (workspace_id, file_id, app, place, sent_by),
    FOREIGN KEY (workspace_id, file_id) REFERENCES files (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX file_sent_places_place ON file_sent_places (workspace_id, app, place);
`;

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
}, { id: 83, name: "Drive file revisions retained by a resource", sqlite: retainedFiles, postgres: retainedFiles }, {
  // W11: an entry mounted from an outside source names the connector and the file there. Written once, when the
  // file is mounted; no later change of the entry touches it.
  id: 171, name: "the outside source of a mounted file",
  sqlite: "ALTER TABLE files ADD COLUMN source_json TEXT;", postgres: "ALTER TABLE files ADD COLUMN source_json TEXT;",
}, { id: 180, name: "resumable uploads", sqlite: uploadsTable("INTEGER"), postgres: uploadsTable("BIGINT") },
{ id: 219, name: "drafts kept on a conflict", sqlite: draftsTable("INTEGER"), postgres: draftsTable("BIGINT") },
{ id: 826, name: "parts a file owns", sqlite: partsTable("INTEGER"), postgres: partsTable("BIGINT") },
{ id: 831, name: "the parts a file's content uses", sqlite: partUsesTables("INTEGER"), postgres: partUsesTables("BIGINT") },
{ id: 840, name: "upload folders by app and place, and where files were sent", sqlite: sendingTables("INTEGER"), postgres: sendingTables("BIGINT") },
{ id: 842, name: "the parts freed from a file", sqlite: freedPartsTable("INTEGER"), postgres: freedPartsTable("BIGINT") }];

/** A row of `file_sent_places`, as both databases hand it back. */
export interface SentPlaceRow {
  file_id: string; app: string; place: string; resource_type: string; sent_by: string; name: string | null; first_at: number | string; last_at: number | string; times: number | string;
}
export const storedSentPlace = (row: SentPlaceRow): StoredSentPlace => ({
  fileId: row.file_id, app: row.app, place: row.place, resource: row.resource_type, ...(row.name !== null ? { name: row.name } : {}), by: row.sent_by,
  firstAt: Number(row.first_at), lastAt: Number(row.last_at), times: Number(row.times),
});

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

/** A row of `file_uploads`, as both databases hand it back. */
export interface UploadRow {
  id: string; workspace_id: string; owner: string; file_id: string; entry_json: string | null; size: number; sha256: string; received: number;
  pending_json: string; created_at: number; expires_at: number; writer: string | null; writing_until: number | null; finished_at: number | null;
}
export const uploadColumns = ["id", "workspace_id", "owner", "file_id", "entry_json", "size", "sha256", "received", "pending_json", "created_at", "expires_at"];
export const uploadValues = (upload: StoredUpload) => [upload.id, upload.workspace, upload.owner, upload.fileId, upload.entry ? JSON.stringify(upload.entry) : null,
  upload.size, upload.sha256, upload.received, JSON.stringify(upload.pending), upload.createdAt, upload.expiresAt];
export const storedUpload = (row: UploadRow): StoredUpload => ({
  id: row.id, workspace: row.workspace_id, owner: row.owner, fileId: row.file_id, ...(row.entry_json ? { entry: JSON.parse(row.entry_json) } : {}),
  size: Number(row.size), sha256: row.sha256, received: Number(row.received), pending: JSON.parse(row.pending_json),
  createdAt: Number(row.created_at), expiresAt: Number(row.expires_at),
  ...(row.writer ? { writer: row.writer } : {}), ...(row.writing_until !== null ? { writingUntil: Number(row.writing_until) } : {}),
  ...(row.finished_at !== null ? { finishedAt: Number(row.finished_at) } : {}),
});

/** A row of `file_drafts`, as both databases hand it back. */
export interface DraftRow { file_id: string; owner: string; body: string; preview: string; reason: StoredDraft["reason"]; base: number | string | null; kept_at: number | string }
export const draftColumns = ["workspace_id", "file_id", "owner", "body", "preview", "reason", "base", "kept_at"];
export const draftValues = (workspace: string, draft: StoredDraft) =>
  [workspace, draft.fileId, draft.owner, draft.body, draft.preview, draft.reason, draft.base ?? null, draft.keptAt];
export const storedDraft = (row: DraftRow): StoredDraft => ({
  fileId: row.file_id, owner: row.owner, body: row.body, preview: row.preview, reason: row.reason,
  ...(row.base !== null ? { base: Number(row.base) } : {}), keptAt: Number(row.kept_at),
});

/** A row of `file_parts`, as both databases hand it back. */
export interface PartRow {
  file_id: string; name: string; sha256: string; size: number | string; media_type: string; file_name: string | null; blob_key: string;
  created_by: string; created_at: number | string; offered_at: number | string | null;
}
export const partColumns = ["workspace_id", "file_id", "name", "sha256", "size", "media_type", "file_name", "blob_key", "created_by", "created_at", "offered_at"];
export const partValues = (workspace: string, part: StoredFilePart) =>
  [workspace, part.fileId, part.name, part.sha256, part.size, part.mediaType, part.fileName ?? null, part.blob, part.createdBy, part.createdAt, part.offeredAt ?? null];
export const storedPart = (row: PartRow): StoredFilePart => ({
  fileId: row.file_id, name: row.name, sha256: row.sha256, size: Number(row.size), mediaType: row.media_type,
  ...(row.file_name !== null ? { fileName: row.file_name } : {}), blob: row.blob_key, createdBy: row.created_by, createdAt: Number(row.created_at),
  ...(row.offered_at !== null ? { offeredAt: Number(row.offered_at) } : {}),
});

/** A row of `file_parts_freed`, as both databases hand it back. */
export type FreedPartRow = Omit<PartRow, "blob_key"> & { blob_key: string | null; freed_by: string; freed_at: number | string };
export const freedPartColumns = [...partColumns, "freed_by", "freed_at"];
export const freedPartValues = (workspace: string, part: StoredFilePart, by: string, at: number) => [...partValues(workspace, part), by, at];
/** Freed again under the same name: what went last is what the row says. */
export const freedPartUpdates = freedPartColumns.slice(3).map((column) => `${column} = excluded.${column}`).join(", ");
export const storedFreedPart = (row: FreedPartRow): FreedPart => {
  const { blob: _blob, ...part } = storedPart({ ...row, blob_key: "" });
  return { ...part, ...(row.blob_key !== null ? { blob: row.blob_key } : {}), freedBy: row.freed_by, freedAt: Number(row.freed_at) };
};
/**
 * What ends a freeing (`settleFreedParts`), from the freed parts whose bytes are still named and the names the file has
 * parts of by now: which go back, which are gone for good, and which bytes nothing names any more.
 */
export function settlement(pending: readonly FreedPart[], owned: ReadonlySet<string>, back: readonly string[]) {
  const result: { back: StoredFilePart[]; gone: StoredFilePart[]; released: string[] } = { back: [], gone: [], released: [] };
  for (const { freedBy: _by, freedAt: _at, blob, ...rest } of pending) {
    if (blob === undefined) continue;
    const part: StoredFilePart = { ...rest, blob };
    if (back.includes(part.name) && !owned.has(part.name)) { result.back.push(part); continue; }
    if (!owned.has(part.name)) result.gone.push(part);
    result.released.push(blob);
  }
  return result;
}

/** A row of `files`, as both databases hand it back. */
export interface FileRow {
  workspace_id: string; id: string; owner: string; kind: string; name: string; parent_id: string | null; created_at: number; modified_at: number;
  opened_at: number | null; trashed_at: number | null; saved_at: number | null; starred: number; template_id: string | null;
  watermark: string | null; import_name: string | null; preview: string | null; media_type: string | null; size: number | null;
  source_json: string | null;
}

/** The source a row names, or none when the text is not one: a row says where its bytes are only when it says so plainly. */
function sourceOf(text: string | null): FileSource | undefined {
  if (!text) return undefined;
  try {
    const { provider, id, path } = JSON.parse(text) as Partial<FileSource>;
    return typeof provider === "string" && typeof id === "string" ? { provider, id, ...(typeof path === "string" ? { path } : {}) } : undefined;
  } catch { return undefined; }
}

// An absent field is absent in the entry, as the page stores it, rather than null.
export const optional = <T>(value: T | null) => value ?? undefined;
export const fileEntry = (row: FileRow): WorkspaceFile => ({
  id: row.id, name: row.name, kind: row.kind, parentId: row.parent_id, createdAt: row.created_at, modifiedAt: row.modified_at,
  openedAt: optional(row.opened_at), trashedAt: optional(row.trashed_at), savedAt: optional(row.saved_at),
  starred: row.starred ? true : undefined, templateId: optional(row.template_id), watermark: optional(row.watermark),
  importName: optional(row.import_name), preview: optional(row.preview), mediaType: optional(row.media_type), size: optional(row.size),
  ...(sourceOf(row.source_json) ? { source: sourceOf(row.source_json) } : {}),
});

/** The columns of an entry, in the order of `fileColumns`. */
export const fileColumns = ["workspace_id", "id", "owner", "kind", "name", "parent_id", "created_at", "modified_at", "opened_at", "trashed_at", "saved_at",
  "starred", "template_id", "watermark", "import_name", "preview", "media_type", "size", "source_json"] as const;
// A star and an opening are each person's own (file_marks), so the entry keeps none.
export const fileValues = (workspace: string, owner: string, file: WorkspaceFile) => [
  workspace, file.id, owner, file.kind, file.name, file.parentId, file.createdAt, file.modifiedAt, null, file.trashedAt ?? null,
  file.savedAt ?? null, 0, file.templateId ?? null, file.watermark ?? null, file.importName ?? null,
  file.preview ?? null, file.mediaType ?? null, file.size ?? null,
  // Kept by the insert alone: the statement that replaces an entry leaves the column as it is.
  file.source ? JSON.stringify(file.source) : null,
];
/** An entry of the catalog with its owner and the owner's name, from `catalogQuery`. */
export const ownedEntry = (row: FileRow & { owner_name: string | null }) => ({ ...fileEntry(row), owner: row.owner, ...(row.owner_name ? { ownerName: row.owner_name } : {}) });
const catalogRows = (workspace: string, related = false) => `SELECT files.*, users.name AS owner_name
  FROM ${related ? "related CROSS JOIN " : ""}files LEFT JOIN users ON users.id = files.owner
  WHERE files.workspace_id = ${workspace}${related ? " AND files.id = related.id" : ""} ORDER BY files.created_at, files.id`;

// Drive the lookup from the small set of unique IDs. SQLite otherwise walks the entire
// workspace in creation order for each page of search results.
export const catalogQuery = (workspace: string, requested?: string) => !requested ? catalogRows(workspace) : `WITH RECURSIVE related(id) AS (
    ${requested} UNION SELECT f.parent_id FROM related r CROSS JOIN files f
    WHERE f.workspace_id = ${workspace} AND f.id = r.id AND f.parent_id IS NOT NULL
  ) ` + catalogRows(workspace, true);

// A folder grant reaches its subtree. Walk up separately for inherited restrictions
// and trash, without pulling in private siblings. UNION also terminates legacy cycles.
export const readerCatalogQuery = (workspace: string, reader: string, shared: string) => `WITH RECURSIVE roots AS MATERIALIZED (
    SELECT id, parent_id FROM files WHERE workspace_id=${workspace}
      AND (owner=${reader} OR id IN (${shared}) OR source_json IS NOT NULL OR kind='project')
  ), descendants(id) AS (
    SELECT id FROM roots
    UNION SELECT f.id FROM descendants d CROSS JOIN files f WHERE f.workspace_id=${workspace} AND f.parent_id=d.id
  ), ancestors(id) AS (
    SELECT parent_id FROM roots WHERE parent_id IS NOT NULL
    UNION SELECT f.parent_id FROM ancestors a CROSS JOIN files f
      WHERE f.workspace_id=${workspace} AND f.id=a.id AND f.parent_id IS NOT NULL
  ), related(id) AS (
    SELECT id FROM descendants UNION SELECT id FROM ancestors
  ) ` + catalogRows(workspace, true);
export interface MarkRow { file_id: string; starred: number; opened_at: number | null }
export const markOf = (row: MarkRow) => ({ ...(row.starred ? { starred: true } : {}), ...(row.opened_at !== null ? { openedAt: row.opened_at } : {}) });
