import { after, before } from "node:test";
import { chatRepositoryContract } from "@open-workspace/chat-server/testing";
import { workspaceMigrations } from "../schema/index.ts";
import { startTestPostgres, type TestPostgres } from "../testing/postgres.ts";
import { postgresChat } from "./chat.ts";
import { openPostgres, type PostgresDatabase } from "./database.ts";

/* Chat's repository on PostgreSQL, held to the same contract as SQLite's, each case in an empty database of its own. */

let server: TestPostgres;
const opened: PostgresDatabase[] = [];
before(async () => { server = await startTestPostgres(); });
after(async () => {
  for (const database of opened) await database.close();
  await server?.stop();
});

chatRepositoryContract("postgres", async () => {
  const database = await openPostgres(await server.database(), workspaceMigrations);
  opened.push(database);
  await database.pool.query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return postgresChat(database);
});
