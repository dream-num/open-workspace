import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { subscriptionRepositoryContract } from "@open-workspace/server-core/subscriptions/testing";
import { workspaceMigrations } from "../schema/index.ts";
import { openDatabase } from "./database.ts";
import { sqliteSubscriptions } from "./subscriptions.ts";

/* Outside subscriptions in SQLite keep the contract their memory store keeps. */
const directories: string[] = [];
after(() => { for (const directory of directories) rmSync(directory, { recursive: true, force: true }); });

subscriptionRepositoryContract("sqlite", () => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-subscriptions-"));
  directories.push(directory);
  const database = openDatabase(directory, workspaceMigrations);
  database.exec("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('other', 'Other', 'invitation', 1, 'system')");
  return sqliteSubscriptions(database);
});
