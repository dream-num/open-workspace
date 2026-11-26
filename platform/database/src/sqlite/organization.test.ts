import { organizationRepositoryContract } from "@open-workspace/organization-server/testing";
import { openTestDatabase } from "../testing/sqlite.ts";
import { sqliteOrganization } from "./organization.ts";

organizationRepositoryContract("sqlite", (people) => {
  const database = openTestDatabase("workspace-organization-");
  const user = database.prepare("INSERT INTO users (id, name, email, created_at) VALUES (?, ?, ?, 1)");
  for (const person of people) user.run(person.id, person.name, person.email ?? null);
  return sqliteOrganization(database);
});
