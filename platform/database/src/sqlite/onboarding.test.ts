import { openTestDatabase } from "../testing/sqlite.ts";
import { sqliteAccounts } from "./accounts.ts";
import { sqliteModels } from "./models.ts";
import { onboardingRepositoryTests } from "./onboarding-contract.ts";
import { sqliteOrganization } from "./organization.ts";

onboardingRepositoryTests("sqlite", () => {
  const db = openTestDatabase("workspace-onboarding-");
  return {
    accounts: sqliteAccounts(db),
    organization: sqliteOrganization(db),
    models: sqliteModels(db),
  };
});
