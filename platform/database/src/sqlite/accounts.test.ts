import { accountsRepositoryContract, appsRepositoryContract, browsersRepositoryContract, ssoRepositoryContract } from "@open-workspace/identity-server/testing";
import { configRepositoryContract } from "@open-workspace/server-core/config/testing";
import { openTestDatabase } from "../testing/sqlite.ts";
import { sqliteAccounts } from "./accounts.ts";
import { sqliteApps } from "./apps.ts";
import { sqliteBrowsers } from "./browsers.ts";
import { sqliteConfig } from "./config.ts";
import { sqliteSso } from "./sso.ts";

const fresh = () => openTestDatabase("workspace-accounts-");
accountsRepositoryContract("sqlite", () => sqliteAccounts(fresh()));
appsRepositoryContract("sqlite", () => { const database = fresh(); return { apps: sqliteApps(database), accounts: sqliteAccounts(database) }; });
configRepositoryContract("sqlite", () => sqliteConfig(fresh()));
browsersRepositoryContract("sqlite", () => { const database = fresh(); return { accounts: sqliteAccounts(database), browsers: sqliteBrowsers(database) }; });
ssoRepositoryContract("sqlite", () => sqliteSso(fresh()));
