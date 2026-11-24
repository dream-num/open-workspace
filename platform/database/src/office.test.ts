import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { officeRepositoryContract } from "@open-workspace/office-server/testing";
import { workspaceMigrations } from "./schema/index.ts";
import { openPostgres } from "./postgres/database.ts";
import { postgresOffice } from "./postgres/office.ts";
import { openDatabase } from "./sqlite/database.ts";
import { sqliteOffice } from "./sqlite/office.ts";
import { startTestPostgres, type TestPostgres } from "./testing/postgres.ts";

/* The Office module's store keeps the same contract in SQLite and PostgreSQL as in memory (G6). */
const directories: string[] = [];
const closing: (() => Promise<void> | void)[] = [];
let postgres: TestPostgres | undefined;
after(async () => {
  for (const close of closing) await close();
  await postgres?.stop();
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

const other = "INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('other', 'Other', 'invitation', 1, 'system')";

officeRepositoryContract("sqlite", () => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-office-"));
  directories.push(directory);
  const database = openDatabase(directory, workspaceMigrations);
  closing.push(() => { database.close(); });
  database.exec(other);
  return sqliteOffice(database);
});

officeRepositoryContract("postgres", async () => {
  postgres ??= await startTestPostgres();
  const database = await openPostgres(await postgres.database(), workspaceMigrations);
  closing.push(() => database.close());
  await database.pool.query(other);
  return postgresOffice(database);
});
