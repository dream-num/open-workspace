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

test("postgres: warm lexical pages observe another server's publications and indexing switches", async context => {
  const pg = await startTestPostgres();
  const url = await pg.database();
  const readDb = await openPostgres(url, workspaceMigrations);
  const writeDb = await openPostgres(url, workspaceMigrations);
  context.after(async () => { await Promise.all([readDb.close(), writeDb.close()]); await pg.stop(); });
  const reader = postgresKnowledge(readDb);
  const writer = postgresKnowledge(writeDb);
  const sent = context.mock.method(readDb.pool, "query");
  const ranks = () => sent.mock.calls.filter(call => String(call.arguments[0]).includes("first_hits AS MATERIALIZED")).length;
  const query = { workspace: "default", words: ["fox"], limit: 20 };
  await publish(writer, index(file, "a", "fox"));
  const first = await reader.search(query);
  first[0].cursor.id = "changed by caller";
  first[0].passage.text = "changed by caller";
  const [again] = await reader.search(query);
  assert.deepEqual([again.cursor.id, again.passage.text, ranks()], ["a", "fox", 1]);
  const second = { ...file, id: "second" };
  const reservation = await writer.begin(second);
  assert.deepEqual((await reader.search(query)).map(hit => hit.cursor.id), ["a"]);
  const empty = { ...query, words: ["otter"] };
  assert.deepEqual(await reader.search(empty), []);
  assert.equal(await writer.replace(second, reservation, index(second, "b", "fox otter")), true);
  assert.deepEqual((await reader.search(query)).map(hit => hit.cursor.id), ["a", "b"]);
  assert.deepEqual((await reader.search(empty)).map(hit => hit.cursor.id), ["b"]);
  const module = { workspace: "default", module: "drive" };
  await assert.rejects(writer.setEnabled(module, false, { expectedVersion: 0, async onChanged() { throw Error("rollback"); } }), /rollback/);
  assert.deepEqual((await reader.search(query)).map(hit => hit.cursor.id), ["a", "b"]);
  // Earlier PostgreSQL servers lock the epoch by writing its existing generation during publication.
  // Rewrite a passage with the same ID under that protocol, as can happen during a rolling upgrade.
  const legacy = await writeDb.pool.connect();
  try {
    await legacy.query("BEGIN");
    await legacy.query("UPDATE knowledge_epochs SET generation=generation WHERE workspace_id=$1", [query.workspace]);
    await legacy.query("UPDATE knowledge_passages SET words=$2, passage=jsonb_set(passage::jsonb,'{text}',to_jsonb($2::text))::text WHERE workspace_id=$1 AND id='a'", [query.workspace, "lynx"]);
    await legacy.query("COMMIT");
  } finally { legacy.release(); }
  assert.deepEqual((await reader.search(query)).map(hit => hit.cursor.id), ["b"]);
  await writer.setEnabled(module, false);
  assert.deepEqual(await reader.search(query), []);
  assert.deepEqual(await reader.search(query), []);
});

test("postgres: a returning concurrent lexical hit keeps the page cache bounded", async context => {
  const pg = await startTestPostgres();
  const db = await openPostgres(await pg.database(), workspaceMigrations);
  context.after(async () => { try { await db.close(); } finally { await pg.stop(); } });
  const repository = postgresKnowledge(db);
  const search = (i: number) => repository.search({workspace: "default", words: ["bounded" + i], limit: 10});
  const original = db.pool.query;
  let rankCalls = 0;
  let pauseNextRead: (() => Promise<void>) | undefined;
  context.mock.method(db.pool, "query", function (this: typeof db.pool, ...args: unknown[]) {
    const answer = Reflect.apply(original, this, args);
    const sql = String(args[0]);
    if (sql.includes("first_hits AS MATERIALIZED")) rankCalls++;
    if (pauseNextRead && sql.includes("AS requested(id,position)")) {
      const pause = pauseNextRead;
      pauseNextRead = undefined;
      return Promise.resolve(answer).then(async result => { await pause(); return result; });
    }
    return answer;
  });
  for (let i = 0; i < 128; i++) await search(i);
  let arrived!: () => void;
  let resume!: () => void;
  const waiting = new Promise<void>(resolve => { arrived = resolve; });
  const release = new Promise<void>(resolve => { resume = resolve; });
  pauseNextRead = async () => { arrived(); await release; };
  const hit = search(0);
  await waiting;
  try { await search(128); } finally { resume(); }
  await hit;
  assert.equal(rankCalls, 129);
  // The delayed hit became most-recently used after another request evicted it. Refreshing it
  // must now evict the next oldest page instead of retaining all 129 entries.
  await search(1);
  assert.equal(rankCalls, 130);
});
