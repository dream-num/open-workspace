import { chatRepositoryContract } from "@open-workspace/chat-server/testing";
import { openTestDatabase } from "../testing/sqlite.ts";
import { sqliteChat } from "./chat.ts";

chatRepositoryContract("sqlite", () => {
  const database = openTestDatabase("workspace-chat-");
  database.exec("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return sqliteChat(database);
});
