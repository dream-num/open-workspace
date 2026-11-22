import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { rtcRepositoryContract } from "@open-workspace/rtc-server/testing";
import { workspaceMigrations } from "../schema/index.ts";
import { openDatabase } from "./database.ts";
import { sqliteRtc } from "./rtc.ts";

const directories: string[] = [];
after(() => { for (const directory of directories) rmSync(directory, { recursive: true, force: true }); });

rtcRepositoryContract("sqlite", () => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-rtc-"));
  directories.push(directory);
  const database = openDatabase(directory, workspaceMigrations);
  database.prepare("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')").run();
  return sqliteRtc(database);
});
