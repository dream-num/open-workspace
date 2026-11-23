import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { KnowledgeRepository, ResourceIndex } from "@open-workspace/knowledge-server/repository";
import { workspaceMigrations } from "./schema/index.ts";
import { openPostgres } from "./postgres/database.ts";
import { postgresKnowledge } from "./postgres/knowledge.ts";
import { openDatabase } from "./sqlite/database.ts";
import { sqliteKnowledge } from "./sqlite/knowledge.ts";
import { startTestPostgres } from "./testing/postgres.ts";

const file: ResourceRef = { workspace: "default", type: "drive.file", id: "f" };
const folder = { ...file, id: "folder" };
const vector = (values: number[]) => ({ connection: "provider", model: "model-a", values });
const index = (resource: ResourceRef, id: string, text: string, values: number[] = [1, 0], places: ResourceRef[] = [folder]): ResourceIndex => ({
  resource, module: "drive", places, passages: [{ passage: { id, resource, anchor: { kind: "file" }, revision: id, updatedAt: 1, language: "en", text }, words: text.split(" "), vector: vector(values) }],
});

async function store(context: TestContext, kind: "sqlite" | "postgres") {
  const organization = "INSERT INTO workspaces(id,name,join_policy,created_at,created_by) VALUES('other','Other','anyone',1,'system')";
  if (kind === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "knowledge-index-"));
    const db = openDatabase(dir, workspaceMigrations);
    context.after(() => {
      try {
        assert.match(String((db.prepare("SELECT vec_version() AS version").get() as { version: string }).version), /^v0\.1\./);
      } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
    });
    db.exec(organization);
    return sqliteKnowledge(db);
  }
  const server = await startTestPostgres();
  const db = await openPostgres(await server.database(), workspaceMigrations);
  context.after(async () => { try { await db.close(); } finally { await server.stop(); } });
  if (process.env.WORKSPACE_TEST_REQUIRE_PGVECTOR === "1") {
    await db.pool.query("CREATE EXTENSION IF NOT EXISTS vector");
    assert.equal((await db.pool.query("SELECT '[1,0]'::vector <=> '[1,0]'::vector AS distance")).rows[0].distance, 0);
  }
  await db.pool.query(organization);
  if (process.env.WORKSPACE_TEST_REQUIRE_PGVECTOR === "1") {
    // Observe the real pool without replacing its implementation. A passing extension probe alone
    // would not catch a repository that silently fell back to comparing JSON values in SQL.
    const sent = context.mock.method(db.pool, "query");
    context.after(() => assert.ok(sent.mock.calls.some(call => String(call.arguments[0]).includes("p.embedding::vector <=>"))));
  }
  return postgresKnowledge(db);
}

async function publish(repository: KnowledgeRepository, entry: ResourceIndex) {
  assert.equal(await repository.replace(entry.resource, await repository.begin(entry.resource), entry), true);
}

for (const kind of ["sqlite", "postgres"] as const) {
  test(kind + ": lexical pages filter places, types and modules before limiting tied scores", async context => {
    const repository = await store(context, kind);
    for (const [id, module, type, places] of [
      ["a", "chat", file.type, [folder]],
      ["b", "drive", "external.file", [folder]],
      ["c", "drive", file.type, []],
      ["d", "drive", file.type, [folder]],
      ["e", "drive", file.type, [folder]],
    ] as const) {
      const entry = index({ ...file, id, type }, id, "renewal", [], [...places]);
      await publish(repository, { ...entry, module });
    }
    await publish(repository, index({ ...file, workspace: "other" }, "d", "private content", [], []));
    const query = { workspace: "default", words: ["renewal"], type: file.type, module: "drive", place: folder, limit: 1 };
    const first = await repository.search(query);
    assert.deepEqual(first.map(hit => [hit.passage.id, hit.passage.text]), [["d", "renewal"]]);
    const second = await repository.search({ ...query, after: first[0].cursor });
    assert.deepEqual(second.map(hit => hit.passage.id), ["e"]);
    assert.equal(second[0].cursor.score, first[0].cursor.score);
    assert.deepEqual(await repository.search({ ...query, after: second[0].cursor }), []);
    assert.deepEqual(await repository.search({ ...query, words: [], vector: vector([1, 0]) }), []);
  });
  test(kind + ": full text and matching model vectors rank source-qualified passages and page without duplicates", async context => {
    const repository = await store(context, kind);
    assert.deepEqual(await repository.workspaceIds(), ["default", "other"]);
    const remote = { ...file, source: { connection: "remote", id: "f" } };
    const other = { ...file, workspace: "other" };
    await publish(repository, index(file, "a", "cat 猫"));
    await publish(repository, index(remote, "b", "kitten", [0.8, 0.6]));
    await publish(repository, index(other, "a", "private 猫", [1, 0], []));
    const search = { workspace: "default", words: ["猫"], vector: vector([1, 0]), limit: 20 };
    const all = await repository.search(search);
    assert.deepEqual(all.map(x => x.passage.id), ["a", "b"]);
    assert.equal((await repository.passage("other", "a"))?.text, "private 猫");
    const [first] = await repository.search({ ...search, limit: 1 });
    assert.deepEqual((await repository.search({ ...search, after: first.cursor })).map(x => x.passage.id), ["b"]);
    assert.deepEqual((await repository.search({ ...search, words: [], vector: { ...vector([1, 0]), model: "other" } })), []);
    assert.deepEqual(await repository.search({ ...search, words: [], vector: vector([1]) }), []);
    assert.deepEqual(await repository.search({ ...search, module: "mail" }), []);
    assert.deepEqual(await repository.search({ ...search, type: "mail.message" }), []);
    assert.deepEqual(await repository.search({ ...search, place: { ...folder, workspace: "other" } }), []);
    assert.equal((await repository.search({ ...search, place: folder })).length, 2);
    await publish(repository, index(file, "a", "replacement", [0, 1]));
    assert.deepEqual(await repository.search({ ...search, vector: undefined }), []);
    assert.equal(await repository.replace(remote, await repository.begin(remote)), true);
    assert.equal(await repository.passage("default", "b"), undefined);
  });
  test(kind + ": reservations and place/module switches prevent stale repopulation and remove text and vectors", async context => {
    const repository = await store(context, kind);
    const generations = await Promise.all([repository.begin(file), repository.begin(file)]);
    const [old, latest] = generations.sort((left, right) => left - right);
    assert.ok(old < latest);
    assert.equal(await repository.replace(file, latest, index(file, "a", "current")), true);
    const invalid = index(file, "bad", "partial");
    invalid.passages.push(invalid.passages[0]);
    await assert.rejects(repository.replace(file, await repository.begin(file), invalid));
    assert.equal((await repository.passage("default", "a"))?.text, "current");
    assert.equal(await repository.passage("default", "bad"), undefined);
    assert.equal(await repository.replace(file, old, index(file, "stale", "old")), false);
    const waiting = await repository.begin(file);
    const place = { workspace: "default", module: "drive", place: folder };
    await assert.rejects(repository.setEnabled(place, false, { expectedVersion: 0, async onChanged() { throw new Error("outbox unavailable"); } }), /outbox unavailable/);
    assert.deepEqual(await repository.scopeState(place), { enabled: true, version: 0 });
    assert.equal((await repository.passage("default", "a"))?.text, "current");
    let events = 0;
    const apply = () => repository.setEnabled(place, false, { expectedVersion: 0, async onChanged() { events++; } });
    const results = await Promise.allSettled([apply(), apply()]);
    assert.deepEqual(results.map(result => result.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(events, 1);
    assert.equal(await repository.enabled("default", "drive", [folder]), false);
    assert.equal(await repository.passage("default", "a"), undefined);
    assert.deepEqual(await repository.search({ workspace: "default", words: ["current"], vector: vector([1, 0]), limit: 5 }), []);
    await repository.setEnabled(place, true);
    assert.equal(await repository.replace(file, waiting, index(file, "stale", "old")), false);
    await publish(repository, index(file, "a", "current"));
    const elsewhere = { ...file, source: { connection: "second", id: "f" } };
    await publish(repository, index(elsewhere, "b", "elsewhere", [1, 0], [{ ...folder, id: "another" }]));
    await repository.setEnabled(place, false);
    assert.equal((await repository.passage("default", "b"))?.text, "elsewhere");
    await repository.setEnabled({ workspace: "default", module: "drive" }, false);
    assert.equal(await repository.passage("default", "b"), undefined);
    assert.equal(await repository.replace(elsewhere, await repository.begin(elsewhere), index(elsewhere, "b", "elsewhere", [1, 0], [])), false);
  });
}
