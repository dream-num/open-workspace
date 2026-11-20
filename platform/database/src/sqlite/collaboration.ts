import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { migrateSQLiteCore, SQLiteDatabaseAdapter } from "@univerjs-pro/collaboration-database-sqlite";
import { SQLiteFileDatabaseAdapter } from "@univerjs-pro/collaboration-file-database-sqlite";
import type { CollaborationStorage } from "@open-workspace/office-server/storage";

/**
 * The Univer Server SDK's storage beside the workspace's SQLite database: its own file, `collaboration.sqlite`,
 * which the SDK creates, upgrades and backs up itself.
 */
export async function sqliteCollaboration(directory: string): Promise<CollaborationStorage & { close(): Promise<void> }> {
  // This file sits directly in the data directory, where it was before the server had modules.
  await mkdir(directory, { recursive: true });
  const filename = resolve(directory, "collaboration.sqlite");
  // A database written by an older SDK is migrated in place; the SDK backs it up first.
  if (existsSync(filename)) await migrateSQLiteCore({ filename });
  const database = new SQLiteDatabaseAdapter({ filename });
  return { database, files: new SQLiteFileDatabaseAdapter({ filename }), close: () => database.dispose() };
}
