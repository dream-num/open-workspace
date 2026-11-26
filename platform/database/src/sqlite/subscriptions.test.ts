import { subscriptionRepositoryContract } from "@open-workspace/server-core/subscriptions/testing";
import { openTestDatabase } from "../testing/sqlite.ts";
import { sqliteSubscriptions } from "./subscriptions.ts";

/* Outside subscriptions in SQLite keep the contract their memory store keeps. */

subscriptionRepositoryContract("sqlite", () => {
  const database = openTestDatabase("workspace-subscriptions-");
  database.exec("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('other', 'Other', 'invitation', 1, 'system')");
  return sqliteSubscriptions(database);
});
