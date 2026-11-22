import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { mailRepositoryContract } from "@open-workspace/mail-server/testing";
import { workspaceMigrations } from "../schema/index.ts";
import { openDatabase } from "./database.ts";
import { sqliteMail } from "./mail.ts";

/* The mail module's records in SQLite keep the contract its memory store keeps. */
const directories: string[] = [];
after(() => { for (const directory of directories) rmSync(directory, { recursive: true, force: true }); });
function database() {
  const directory = mkdtempSync(join(tmpdir(), "workspace-mail-"));
  directories.push(directory);
  const opened = openDatabase(directory, workspaceMigrations);
  opened.exec("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('other', 'Other', 'invitation', 1, 'system')");
  return opened;
}

mailRepositoryContract("sqlite", () => sqliteMail(database()));
