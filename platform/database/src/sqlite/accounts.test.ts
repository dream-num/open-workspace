import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { accountsRepositoryContract, appsRepositoryContract, browsersRepositoryContract } from "@open-workspace/identity-server/testing";
import { configRepositoryContract } from "@open-workspace/server-core/config/testing";
import { workspaceMigrations } from "../schema/index.ts";
import { sqliteAccounts } from "./accounts.ts";
import { sqliteApps } from "./apps.ts";
import { sqliteBrowsers } from "./browsers.ts";
import { sqliteConfig } from "./config.ts";
import { openDatabase } from "./database.ts";

const directories: string[] = [];
after(() => { for (const directory of directories) rmSync(directory, { recursive: true, force: true }); });

const fresh = () => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-accounts-"));
  directories.push(directory);
  return openDatabase(directory, workspaceMigrations);
};
accountsRepositoryContract("sqlite", () => sqliteAccounts(fresh()));
appsRepositoryContract("sqlite", () => { const database = fresh(); return { apps: sqliteApps(database), accounts: sqliteAccounts(database) }; });
configRepositoryContract("sqlite", () => sqliteConfig(fresh()));
browsersRepositoryContract("sqlite", () => { const database = fresh(); return { accounts: sqliteAccounts(database), browsers: sqliteBrowsers(database) }; });
