import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ModelsRepository } from "@open-workspace/models-server/repository";
import { openPostgres } from "../postgres/database.ts";
import { postgresModels } from "../postgres/models.ts";
import { workspaceMigrations } from "../schema/index.ts";
import { openDatabase } from "../sqlite/database.ts";
import { sqliteModels } from "../sqlite/models.ts";
import { removeTestDirectory } from "../testing/directory.ts";
import { startTestPostgres } from "../testing/postgres.ts";

const before = workspaceMigrations.filter(step => step.id < 295);
const connection = "INSERT INTO models_connections (id, name, preset, private, limits, enabled, version, created_at, changed_at, changed_by) VALUES ('speech', 'Speech', 'openai-compatible', 1, '{}', 1, 1, 1, 1, 'owner')";
const model = "INSERT INTO models_models (connection_id, model, name, capabilities, corrected, enabled) VALUES ('speech', 'old', 'Old speech', '[]', 0, 1)";
async function verify(store: ModelsRepository) {
  const ref = { connection: "speech", model: "old" };
  const [old] = await store.models("speech");
  assert.equal(old.name, "Old speech");
  assert.equal(await store.resting(ref), undefined);
  await store.rest(ref, 3000);
  await store.rest(ref, 2000);
  await store.putModel({ ...old, name: "Updated catalog entry" });
  assert.equal(await store.resting(ref), 3000);
  assert.deepEqual(await store.models("speech"), [{ ...old, name: "Updated catalog entry", restingUntil: 3000 }]);
}
test("sqlite: an existing model gains a shared provider deadline that survives catalog refresh", async t => {
  const folder = await mkdtemp(join(tmpdir(), "model-rest-"));
  t.after(() => removeTestDirectory(folder));
  const legacy = openDatabase(folder, before);
  try { legacy.exec(connection); legacy.exec(model); } finally { legacy.close(); }
  const upgraded = openDatabase(folder, workspaceMigrations);
  try { await verify(sqliteModels(upgraded)); } finally { upgraded.close(); }
});
test("postgres: an existing model gains a shared provider deadline that survives catalog refresh", async t => {
  const pg = await startTestPostgres();
  t.after(() => pg.stop());
  const url = await pg.database();
  const legacy = await openPostgres(url, before);
  try { await legacy.pool.query(connection); await legacy.pool.query(model); } finally { await legacy.close(); }
  const upgraded = await openPostgres(url, workspaceMigrations);
  try { await verify(postgresModels(upgraded)); } finally { await upgraded.close(); }
});
