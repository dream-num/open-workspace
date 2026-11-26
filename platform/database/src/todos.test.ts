import { after, before } from "node:test";
import { todoRepositoryContract } from "@open-workspace/todos-server/testing";
import { openPostgres, type PostgresDatabase } from "./postgres/database.ts";
import { postgresTodos } from "./postgres/todos.ts";
import { workspaceMigrations } from "./schema/index.ts";
import { sqliteTodos } from "./sqlite/todos.ts";
import { startTestPostgres, type TestPostgres } from "./testing/postgres.ts";
import { openTestDatabase } from "./testing/sqlite.ts";

/* Lists and to-dos on both databases keep the contract their memory store keeps (modules/todos/server/testing.ts). */

let server: TestPostgres;
const opened: PostgresDatabase[] = [];
before(async () => { server = await startTestPostgres(); });
after(async () => {
  for (const database of opened) await database.close();
  await server?.stop();
});

todoRepositoryContract("sqlite", () => {
  const database = openTestDatabase("workspace-todos-");
  database.exec("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('other', 'Other', 'invitation', 1, 'system')");
  return sqliteTodos(database);
});
todoRepositoryContract("postgres", async () => {
  const database = await openPostgres(await server.database(), workspaceMigrations);
  opened.push(database);
  await database.pool.query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return postgresTodos(database);
});
