import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { calendarRepositoryContract } from "@open-workspace/calendar-server/testing";
import { workspaceMigrations } from "../schema/index.ts";
import { sqliteCalendar } from "./calendar.ts";
import { openDatabase } from "./database.ts";

/* Calendars in SQLite keep the contract their memory store keeps. */
const directories: string[] = [];
after(() => { for (const directory of directories) rmSync(directory, { recursive: true, force: true }); });

calendarRepositoryContract("sqlite", () => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-calendar-"));
  directories.push(directory);
  const database = openDatabase(directory, workspaceMigrations);
  database.exec("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('other', 'Other', 'invitation', 1, 'system')");
  return sqliteCalendar(database);
});
