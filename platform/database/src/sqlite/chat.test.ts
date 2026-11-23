import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { chatRepositoryContract } from "@open-workspace/chat-server/testing";
import { workspaceMigrations } from "../schema/index.ts";
import { sqliteChat } from "./chat.ts";
import { openDatabase } from "./database.ts";

const directories: string[] = [];
after(() => { for (const directory of directories) rmSync(directory, { recursive: true, force: true }); });

chatRepositoryContract("sqlite", () => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-chat-"));
  directories.push(directory);
  const database = openDatabase(directory, workspaceMigrations);
  database.exec("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return sqliteChat(database);
});
