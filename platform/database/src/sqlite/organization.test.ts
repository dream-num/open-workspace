import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { organizationRepositoryContract } from "@open-workspace/organization-server/testing";
import { workspaceMigrations } from "../schema/index.ts";
import { openDatabase } from "./database.ts";
import { sqliteOrganization } from "./organization.ts";

const directories: string[] = [];
after(() => { for (const directory of directories) rmSync(directory, { recursive: true, force: true }); });

organizationRepositoryContract("sqlite", (people) => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-organization-"));
  directories.push(directory);
  const database = openDatabase(directory, workspaceMigrations);
  const user = database.prepare("INSERT INTO users (id, name, email, created_at) VALUES (?, ?, ?, 1)");
  for (const person of people) user.run(person.id, person.name, person.email ?? null);
  return sqliteOrganization(database);
});
