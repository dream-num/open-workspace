import { notificationsRepositoryContract } from "@open-workspace/notifications-server/testing";
import { openTestDatabase } from "../testing/sqlite.ts";
import { sqliteNotifications } from "./notifications.ts";

/* Notifications in SQLite keep the contract their memory store keeps. */

notificationsRepositoryContract("sqlite", () => {
  const database = openTestDatabase("workspace-notifications-");
  database.exec("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('other', 'Other', 'invitation', 1, 'system')");
  return sqliteNotifications(database);
});
