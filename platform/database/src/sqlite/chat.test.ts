import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { chatRepositoryContract } from "@open-workspace/chat-server/testing";
import { workspaceMigrations } from "../schema/index.ts";
import { sqliteChat } from "./chat.ts";
import { openDatabase, type SqliteDatabase } from "./database.ts";

const opened: { database: SqliteDatabase; directory: string }[] = [];
after(() => {
  for (const { database, directory } of opened) {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

chatRepositoryContract("sqlite", () => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-chat-"));
  const database = openDatabase(directory, workspaceMigrations);
  opened.push({ database, directory });
  database.exec("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return sqliteChat(database);
});
