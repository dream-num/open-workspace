import { after } from "node:test";
import { officeRepositoryContract } from "@open-workspace/office-server/testing";
import { workspaceMigrations } from "./schema/index.ts";
import { openPostgres } from "./postgres/database.ts";
import { postgresOffice } from "./postgres/office.ts";
import { sqliteOffice } from "./sqlite/office.ts";
import { startTestPostgres, type TestPostgres } from "./testing/postgres.ts";
import { openTestDatabase } from "./testing/sqlite.ts";

/* The Office module's store keeps the same contract in SQLite and PostgreSQL as in memory (G6). */
const closing: (() => Promise<void> | void)[] = [];
let postgres: TestPostgres | undefined;
after(async () => {
  for (const close of closing) await close();
  await postgres?.stop();
});

const other = "INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('other', 'Other', 'invitation', 1, 'system')";

officeRepositoryContract("sqlite", () => {
  const database = openTestDatabase("workspace-office-");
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
