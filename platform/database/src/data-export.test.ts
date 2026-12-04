import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { dataExportRepositoryContract } from "@open-workspace/server-core/data-export";
import { openPostgres } from "./postgres/database.ts";
import { postgresDataExports } from "./postgres/data-export.ts";
import { workspaceMigrations } from "./schema/index.ts";
import { openDatabase } from "./sqlite/database.ts";
import { sqliteDataExports } from "./sqlite/data-export.ts";
import { removeTestDirectory } from "./testing/directory.ts";
import { startTestPostgres, type TestPostgres } from "./testing/postgres.ts";

const directories: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
let pg: Promise<TestPostgres> | undefined;

after(async () => {
  for (const close of cleanups) await close();
  await (await pg)?.stop();
  for (const dir of directories) removeTestDirectory(dir);
});

dataExportRepositoryContract("sqliteDataExports", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workspace-data-export-sqlite-"));
  directories.push(dir);
  const db = openDatabase(dir, workspaceMigrations);
  cleanups.push(() => { db.close(); });
  const now = Date.now();
  db.prepare("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES (?, ?, 'invite', ?, 'u-ada')").run("org-a", "Org A", now);
  db.prepare("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES (?, ?, 'invite', ?, 'u-bob')").run("org-b", "Org B", now);
  return sqliteDataExports(db);
});

dataExportRepositoryContract("postgresDataExports", async () => {
  pg ??= startTestPostgres();
  const db = await openPostgres(await (await pg).database(), workspaceMigrations);
  cleanups.push(() => db.close());
  const now = Date.now();
  await db.pool.query("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ($1, $2, 'invite', $3, 'u-ada')", ["org-a", "Org A", now]);
  await db.pool.query("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ($1, $2, 'invite', $3, 'u-bob')", ["org-b", "Org B", now]);
  return postgresDataExports(db);
});
