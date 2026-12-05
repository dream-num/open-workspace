import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { memoryStorageQuotaRepository, storageQuotaRepositoryContract } from "@open-workspace/server-core/storage-quota/repository";
import { openPostgres } from "./postgres/database.ts";
import { postgresStorageQuota } from "./postgres/storage-quota.ts";
import { workspaceMigrations } from "./schema/index.ts";
import { openDatabase } from "./sqlite/database.ts";
import { sqliteStorageQuota } from "./sqlite/storage-quota.ts";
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

storageQuotaRepositoryContract("memoryStorageQuotaRepository", async () => ({
  repository: memoryStorageQuotaRepository(),
}));

storageQuotaRepositoryContract("sqliteStorageQuota", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workspace-storage-quota-sqlite-"));
  directories.push(dir);
  const db = openDatabase(dir, workspaceMigrations);
  cleanups.push(() => { db.close(); });
  const now = Date.now();
  db.prepare("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES (?, ?, 'invite', ?, 'u-ada')").run("other-org", "Other Org", now);
  return { repository: sqliteStorageQuota(db) };
});

storageQuotaRepositoryContract("postgresStorageQuota", async () => {
  pg ??= startTestPostgres();
  const db = await openPostgres(await (await pg).database(), workspaceMigrations);
  cleanups.push(() => db.close());
  const now = Date.now();
  await db.pool.query("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ($1, $2, 'invite', $3, 'u-ada')", ["other-org", "Other Org", now]);
  return { repository: postgresStorageQuota(db) };
});
