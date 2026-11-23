import assert from "node:assert/strict";
import { test } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: translation glossaries follow the organization and preserve concurrent edits`, async (context) => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const { capability, person, organization, database } = await accountsServer(context, {
    WORKSPACE_MODULES: "organization,localization", ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }).finally(() => { if (pg) context.after(() => pg.stop()); });
  await organization("other", "Other");
  const ada = await person("ada", "owner");
  const grace = await person("grace", "member");
  const lin = await person("lin", "admin", "other");
  const save = "localization.glossary.save";
  const get = "localization.glossary.get";
  const id = "product-names";
  const entry = { id, from: "en-us", to: "fr", expectedVersion: 0, terms: [{ source: "Budget", target: "Budget prévisionnel" }] };
  assert.equal((await capability(save, entry, grace)).status, 403);
  assert.equal((await capability(save, entry, ada)).status, 200);
  assert.equal((await capability(get, { id }, lin)).status, 404);
  assert.equal((await capability(get, { id }, grace)).status, 403);
  assert.equal((await capability(save, { ...entry, terms: [{ source: "Budget", target: "Budget local" }] }, lin)).status, 200);
  const [initial, other] = await Promise.all([database.glossaries.get("default", id), database.glossaries.get("other", id)]);
  assert.deepEqual(initial, { id, from: "en-US", to: "fr", version: 1, terms: entry.terms });
  assert.equal(other?.terms[0]?.target, "Budget local");
  assert.equal((await capability(save, { ...entry, from: "not_a_language", expectedVersion: 1 }, ada)).status, 400);
  assert.equal((await capability(save, { ...entry, expectedVersion: 1, terms: [{ source: "café", target: "A" }, { source: "cafe\u0301", target: "B" }] }, ada)).status, 400);
  const variants = ["Budget A", "Budget B"].map(target => ({ ...entry, expectedVersion: 1, terms: [{ source: "Budget", target }] }));
  const writes = await Promise.all(variants.map(input => capability(save, input, ada)));
  assert.deepEqual(writes.map(r => r.status).sort(), [200, 409]);
  const read = await capability(get, { id }, ada);
  assert.equal(read.status, 200);
  assert.deepEqual(read.body, writes.find(r => r.status === 200)?.body);
  const changes = await database.work.outbox.list({ workspace: "default", type: "localization.glossary.changed", limit: 10 });
  assert.deepEqual(changes.map(e => e.data).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))), [{ id, version: 1 }, { id, version: 2 }]);
});
