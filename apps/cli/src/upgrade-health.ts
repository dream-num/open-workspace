import { execFile } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { openWorkspaceDatabase, type DatabaseKind } from "@open-workspace/database/open";

async function checkDatabase(databaseKind: DatabaseKind, dataDir: string, databaseUrl?: string, expectedRestoreId?: string) {
  const opened = await openWorkspaceDatabase(databaseKind, { directory: dataDir, ...(databaseUrl ? { url: databaseUrl } : {}) });
  try {
    const latest = await opened.operations.restores.latest();
    if (expectedRestoreId && latest?.id !== expectedRestoreId) {
      throw new Error("Restored database did not record the expected rollback restore report.");
    }
  } finally {
    await opened.close();
  }
}

export async function verifyDatabaseHealth(databaseKind: DatabaseKind, dataDir: string, databaseUrl?: string, expectedRestoreId?: string) {
  if (databaseKind === "sqlite" && process.platform === "win32") {
    // A rollback renames the directory. Process exit releases the native SQLite statements the repositories prepared.
    await promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url), dataDir, ...(expectedRestoreId ? [expectedRestoreId] : [])], { windowsHide: true });
    return;
  }
  await checkDatabase(databaseKind, dataDir, databaseUrl, expectedRestoreId);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await checkDatabase("sqlite", process.argv[2]!, undefined, process.argv[3]);
}
