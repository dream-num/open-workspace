import { after, before } from "node:test";
import { workspaceMigrations } from "../schema/index.ts";
import { onboardingRepositoryTests } from "../sqlite/onboarding-contract.ts";
import { startTestPostgres, type TestPostgres } from "../testing/postgres.ts";
import { postgresAccounts } from "./accounts.ts";
import { openPostgres, type PostgresDatabase } from "./database.ts";
import { postgresModels } from "./models.ts";
import { postgresOrganization } from "./organization.ts";

let server: TestPostgres;
const opened: PostgresDatabase[] = [];

before(async () => {
  server = await startTestPostgres();
});

after(async () => {
  for (const db of opened) await db.close();
  await server?.stop();
});

onboardingRepositoryTests("postgres", async () => {
  const db = await openPostgres(await server.database(), workspaceMigrations);
  opened.push(db);
  return {
    accounts: postgresAccounts(db),
    organization: postgresOrganization(db),
    models: postgresModels(db),
  };
});
