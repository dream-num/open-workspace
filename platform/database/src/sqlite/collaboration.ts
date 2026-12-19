import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import Database from "libsql";
import { migrateSQLiteComment, SQLiteCommentDatabaseAdapter } from "@univerjs-pro/collaboration-comment-database-sqlite";
import { migrateSQLiteCore, SQLiteDatabaseAdapter } from "@univerjs-pro/collaboration-database-sqlite";
import { SQLiteFileDatabaseAdapter } from "@univerjs-pro/collaboration-file-database-sqlite";
import { SQLiteHistoryDatabaseAdapter } from "@univerjs-pro/collaboration-history-database-sqlite";
import { SQLiteWorktreeDatabaseAdapter } from "@univerjs-pro/collaboration-worktree-database-sqlite";
import type { CollaborationStorage } from "@open-workspace/office-server/storage";
import { commentLayout } from "../comment-schema.ts";
import { univerFileBlobs, type CollaborationObjects } from "../objects.ts";

/**
 * The Univer Server SDK's storage beside the workspace's SQLite database: its own file, `collaboration.sqlite`,
 * which the SDK creates, upgrades and backs up itself. With an object store (N1), the files the SDK converts are
 * objects in it; the blocks of sheets stay in the file, as the SDK has no adapter that puts them beside SQLite.
 */
export async function sqliteCollaboration(directory: string, objects?: CollaborationObjects): Promise<CollaborationStorage & { close(): Promise<void> }> {
  // This file sits directly in the data directory, where it was before the server had modules.
  await mkdir(directory, { recursive: true });
  const filename = resolve(directory, "collaboration.sqlite");
  // A database written by an older SDK is migrated in place; the SDK backs it up first.
  if (existsSync(filename)) {
    await migrateSQLiteCore({ filename });
    await upgradeComments(filename);
  }
  const database = new SQLiteDatabaseAdapter({ filename });
  // Versions and comments are kept in the same file, each by its own adapter.
  const history = new SQLiteHistoryDatabaseAdapter({ filename });
  const comments = new SQLiteCommentDatabaseAdapter({ filename });
  const files = new SQLiteFileDatabaseAdapter({ filename });
  // Worktrees (AP5) in the same file, as the SDK allows: a contract and a lifecycle of their own.
  const worktrees = new SQLiteWorktreeDatabaseAdapter({ filename });
  // As on PostgreSQL, check all candidate files in one fresh read. A file with comments
  // still needs the SDK's thread and anchor checks before it can be shown.
  const reader = new Database(filename, { readonly: true, fileMustExist: true, timeout: 250 });
  const fileHeads: NonNullable<CollaborationStorage["fileHeads"]> = async (workspace, ids) => {
    const rows = reader.prepare(`SELECT u.unit_id, u.head_revision,
        EXISTS (SELECT 1 FROM collaboration_comments c WHERE c.unit_id=u.unit_id) AS comments
      FROM collaboration_units u WHERE u.unit_id IN (SELECT value FROM json_each(?))
        AND json_extract(u.metadata, '$.workspace')=? AND json_type(u.metadata, '$.file')='true'
        AND json_type(u.metadata, '$.kind')='text'`).all(JSON.stringify(ids), workspace) as { unit_id: string; head_revision: number; comments: number }[];
    return new Map(rows.map(row => [row.unit_id, { revision: row.head_revision, comments: !!row.comments }]));
  };
  return {
    database, fileHeads, commitChecklist: database.commitChangeset.bind(database), files, history, comments, worktrees, ...(objects ? { fileBlobs: univerFileBlobs(objects) } : {}),
    // Every adapter holds the file open: one left undisposed keeps it locked after the server has closed.
    close: async () => { reader.close(); await worktrees.dispose(); await files.dispose(); await comments.dispose(); await history.dispose(); await database.dispose(); },
  };
}

/** Upgrade existing comment stores before any of the adapters open the shared file. */
async function upgradeComments(filename: string) {
  const db = new Database(filename, { fileMustExist: true });
  try {
    const row = db.prepare("SELECT version FROM collaboration_schema_versions WHERE component = 'comment'").get() as { version: number } | undefined;
    if (!row) return;
    const { version } = row;
    if (version !== 1) {
      const columns = (table: string) => (db.prepare("SELECT name FROM pragma_table_info(?)").all(table) as { name: string }[]).map(column => column.name);
      const layout = commentLayout(version, columns("collaboration_comments"), columns("collaboration_comment_reactions"), "sqlite");
      if (layout === "current") return;
      const backup = `${filename}.comment-v${version}.backup`;
      if (existsSync(backup)) throw new Error(`Backup target already exists: ${backup}`);
      db.prepare("VACUUM INTO ?").run(backup);
      db.transaction(() => {
        if (layout === "replies") {
          db.exec(`ALTER TABLE collaboration_comments ADD COLUMN attachments_json TEXT;
            CREATE TABLE collaboration_comment_reactions (
              unit_id TEXT NOT NULL, reply_id TEXT NOT NULL, emoji TEXT NOT NULL, user_id TEXT NOT NULL,
              PRIMARY KEY (unit_id, reply_id, emoji, user_id),
              FOREIGN KEY (unit_id, reply_id) REFERENCES collaboration_comments(unit_id, reply_id) ON DELETE CASCADE
            )`);
        } else {
          db.exec("UPDATE collaboration_schema_versions SET version = 2 WHERE component = 'comment' AND version = 3");
        }
      })();
      return;
    }
  } finally {
    db.close();
  }
  await migrateSQLiteComment({ filename });
}
