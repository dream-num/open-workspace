import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { SQLiteCommentDatabaseAdapter } from "@univerjs-pro/collaboration-comment-database-sqlite";
import { migrateSQLiteCore, SQLiteDatabaseAdapter } from "@univerjs-pro/collaboration-database-sqlite";
import { SQLiteFileDatabaseAdapter } from "@univerjs-pro/collaboration-file-database-sqlite";
import { SQLiteHistoryDatabaseAdapter } from "@univerjs-pro/collaboration-history-database-sqlite";
import { SQLiteWorktreeDatabaseAdapter } from "@univerjs-pro/collaboration-worktree-database-sqlite";
import type { CollaborationStorage } from "@open-workspace/office-server/storage";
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
  if (existsSync(filename)) await migrateSQLiteCore({ filename });
  const database = new SQLiteDatabaseAdapter({ filename });
  // Versions and comments are kept in the same file, each by its own adapter.
  const history = new SQLiteHistoryDatabaseAdapter({ filename });
  const comments = new SQLiteCommentDatabaseAdapter({ filename });
  const files = new SQLiteFileDatabaseAdapter({ filename });
  // Worktrees (AP5) in the same file, as the SDK allows: a contract and a lifecycle of their own.
  const worktrees = new SQLiteWorktreeDatabaseAdapter({ filename });
  return {
    database, commitChecklist: database.commitChangeset.bind(database), files, history, comments, worktrees, ...(objects ? { fileBlobs: univerFileBlobs(objects) } : {}),
    // Every adapter holds the file open: one left undisposed keeps it locked after the server has closed.
    close: async () => { await worktrees.dispose(); await files.dispose(); await comments.dispose(); await history.dispose(); await database.dispose(); },
  };
}
