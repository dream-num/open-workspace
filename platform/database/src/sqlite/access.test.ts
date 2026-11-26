import { accessRepositoryContract } from "@open-workspace/authorization-server/testing";
import { openTestDatabase } from "../testing/sqlite.ts";
import { sqliteAccess } from "./access.ts";

accessRepositoryContract("sqlite", () => {
  const database = openTestDatabase("workspace-access-");
  database.exec("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return sqliteAccess(database);
});
