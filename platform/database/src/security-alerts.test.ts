import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { memorySecurityAlerts, securityAlertRepositoryContract } from "@open-workspace/server-core/security-alerts";
import { openPostgres } from "./postgres/database.ts";
import { postgresSecurityAlerts } from "./postgres/security-alerts.ts";
import { workspaceMigrations } from "./schema/index.ts";
import { openDatabase } from "./sqlite/database.ts";
import { sqliteSecurityAlerts } from "./sqlite/security-alerts.ts";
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

securityAlertRepositoryContract("memorySecurityAlerts", () => memorySecurityAlerts());

securityAlertRepositoryContract("sqliteSecurityAlerts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workspace-security-alerts-sqlite-"));
  directories.push(dir);
  const db = openDatabase(dir, workspaceMigrations);
  cleanups.push(() => { db.close(); });
  const now = Date.now();
  db.prepare("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES (?, ?, 'invite', ?, 'u-ada')").run("org-a", "Org A", now);
  db.prepare("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES (?, ?, 'invite', ?, 'u-bob')").run("org-b", "Org B", now);
  return sqliteSecurityAlerts(db);
});

securityAlertRepositoryContract("postgresSecurityAlerts", async () => {
  pg ??= startTestPostgres();
  const db = await openPostgres(await (await pg).database(), workspaceMigrations);
  cleanups.push(() => db.close());
  const now = Date.now();
  await db.pool.query("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ($1, $2, 'invite', $3, 'u-ada')", ["org-a", "Org A", now]);
  await db.pool.query("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ($1, $2, 'invite', $3, 'u-bob')", ["org-b", "Org B", now]);
  return postgresSecurityAlerts(db);
});
