import assert from "node:assert/strict";
import { test } from "node:test";
import { directoryCandidates } from "@open-workspace/organization-server/repository";
import { organizationRepositoryContract } from "@open-workspace/organization-server/testing";
import { openTestDatabase } from "../testing/sqlite.ts";
import { sqliteOrganization } from "./organization.ts";

organizationRepositoryContract("sqlite", (people) => {
  const database = openTestDatabase("workspace-organization-");
  const user = database.prepare("INSERT INTO users (id, name, email, created_at) VALUES (?, ?, ?, 1)");
  for (const person of people) user.run(person.id, person.name, person.email ?? null);
  return sqliteOrganization(database);
});

test("sqlite: a selective lookup does not materialize 50,000 member profiles (PEO-050)", async () => {
  const database = openTestDatabase("workspace-directory-");
  const repository = sqliteOrganization(database);
  database.exec(`
    WITH RECURSIVE sequence(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM sequence WHERE i < 50000)
    INSERT INTO users (id, name, email, created_at)
      SELECT 'lookup-' || i, 'Member ' || i, 'person' || i || '@example.com', 1 FROM sequence;
    INSERT INTO memberships (workspace_id, user_id, role, state, source, joined_at)
      SELECT 'default', id, 'member', 'active', 'test', 1 FROM users WHERE id LIKE 'lookup-%';
  `);
  const email = "person49999@example.com";
  for (const filter of [directoryCandidates(email), { emails: [email] }]) {
    const candidates = await repository.members("default", undefined, filter);
    assert.deepEqual(candidates.map(member => member.userId), ["lookup-49999"]);
  }
});
