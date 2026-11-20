import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { accountsRepositoryContract } from "@open-workspace/identity-server/testing";
import { workspaceMigrations } from "../schema/index.ts";
import { sqliteAccounts } from "./accounts.ts";
import { openDatabase } from "./database.ts";

const directories: string[] = [];
after(() => { for (const directory of directories) rmSync(directory, { recursive: true, force: true }); });

accountsRepositoryContract("sqlite", () => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-accounts-"));
  directories.push(directory);
  return sqliteAccounts(openDatabase(directory, workspaceMigrations));
});
