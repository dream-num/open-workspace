import { sitesRepositoryContract } from "@open-workspace/sites-server/testing";
import { openTestDatabase } from "../testing/sqlite.ts";
import { sqliteSites } from "./sites.ts";

/* The Sites in SQLite keep the contract their memory store keeps. */

sitesRepositoryContract("sqlite", () => {
  const database = openTestDatabase("workspace-sites-");
  database.exec("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('other', 'Other', 'invitation', 1, 'system')");
  return sqliteSites(database);
});
