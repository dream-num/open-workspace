import { after, before } from "node:test";
import { mailRepositoryContract } from "@open-workspace/mail-server/testing";
import { openPostgres, type PostgresDatabase } from "./postgres/database.ts";
import { postgresMail } from "./postgres/mail.ts";
import { workspaceMigrations } from "./schema/index.ts";
import { sqliteMail } from "./sqlite/mail.ts";
import { startTestPostgres, type TestPostgres } from "./testing/postgres.ts";
import { openTestDatabase } from "./testing/sqlite.ts";

/* Mail's records on both databases keep the contract its memory store keeps (modules/mail/server/testing.ts). */

let server: TestPostgres;
const opened: PostgresDatabase[] = [];
before(async () => { server = await startTestPostgres(); });
after(async () => {
  for (const database of opened) await database.close();
  await server?.stop();
});

mailRepositoryContract("sqlite", () => {
  const database = openTestDatabase("workspace-mail-");
  database.exec("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('other', 'Other', 'invitation', 1, 'system')");
  return sqliteMail(database);
});
mailRepositoryContract("postgres", async () => {
  const database = await openPostgres(await server.database(), workspaceMigrations);
  opened.push(database);
  await database.pool.query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return postgresMail(database);
});
