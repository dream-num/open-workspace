import { removeTestDirectory } from "./testing/directory.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { GraphEntity, GraphFact, KnowledgeRepository, ResourceIndex } from "@open-workspace/knowledge-server/repository";
import { nodeRecord } from "@open-workspace/server-core/cluster/testing";
import { postgresCluster } from "./postgres/cluster.ts";
import { expandKnowledgeHistory } from "./tools/knowledge-history.ts";
import { workspaceMigrations } from "./schema/index.ts";
import { postgresWordsQuery } from "./knowledge.ts";
import { sourceTermCounts } from "./knowledge-terms.ts";
import { openPostgres } from "./postgres/database.ts";
import { postgresKnowledge } from "./postgres/knowledge.ts";
import { openDatabase } from "./sqlite/database.ts";
import { sqliteKnowledge } from "./sqlite/knowledge.ts";
import { openTestDatabase } from "./testing/sqlite.ts";
import { startTestPostgres } from "./testing/postgres.ts";

const file: ResourceRef = { workspace: "default", type: "drive.file", id: "f" };
const folder = { ...file, id: "folder" };
test("sqlite: keyword search fetches the ranked page by workspace and passage ID", async t => {
  const database = openTestDatabase("workspace-knowledge-page-");
  const repository = sqliteKnowledge(database);
  const prepare = t.mock.method(database, "prepare");
  await repository.search({ workspace: file.workspace, words: ["renewal"], limit: 20 });
  const query = prepare.mock.calls.map(call => call.arguments[0]).find(sql => sql.includes("knowledge_fts"));
  assert.ok(query);
  const plan = database.prepare("EXPLAIN QUERY PLAN " + query).all(...Array(query.split("?").length - 1).fill(1)) as { detail: string }[];
  assert.match(plan.map(row => row.detail).join("\n"), /SEARCH p .*workspace_id=\? AND id=\?/);
});

test("source vocabularies preserve duplicate terms through deletion and leave oversized or unknown content eligible", () => {
  const first = sourceTermCounts([["ledger", "ledger", "__proto__"], ["ledger", "surname"]]);
  assert.ok(first);
  const next = sourceTermCounts([["budget"]], first, ["ledger ledger __proto__"]);
  assert.deepEqual(JSON.parse(next!), { ledger: 1, surname: 1, budget: 1 });
  assert.equal(sourceTermCounts([["incoming"]], null, ["unrepresented"]), null);
  assert.equal(sourceTermCounts([Array.from({ length: 3500 }, (_, index) => "x".repeat(30) + index)]), null);
});
const vector = (values: number[]) => ({ connection: "provider", model: "model-a", values });
const index = (resource: ResourceRef, id: string, text: string, values: number[] = [1, 0], places: ResourceRef[] = [folder]): ResourceIndex => ({
  resource, module: "drive", places, passages: [{ passage: { id, resource, anchor: { kind: "file" }, revision: id, updatedAt: 1, language: "en", text }, words: text.split(" "), vector: vector(values) }],
});

type LegacyWrite = (sql: string, args: string[]) => Promise<void>;
async function store(context: TestContext, kind: "sqlite" | "postgres", observeWrites?: (write: LegacyWrite, count: (sql: string) => Promise<number>, target: Parameters<typeof expandKnowledgeHistory>[0]) => void) {
  const organization = "INSERT INTO workspaces(id,name,join_policy,created_at,created_by) VALUES('other','Other','anyone',1,'system')";
  if (kind === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "knowledge-index-"));
    const db = openDatabase(dir, workspaceMigrations);
    context.after(() => {
      try {
        assert.match(String((db.prepare("SELECT vec_version() AS version").get() as { version: string }).version), /^v0\.1\./);
      } finally { db.close(); removeTestDirectory(dir); }
    });
    db.exec(organization);
    observeWrites?.(async (sql, args) => { db.prepare(sql.replace(/\$\d+/g, "?")).run(...args); },
      async sql => Number((db.prepare(sql).get() as { n: number }).n), { directory: dir });
    return sqliteKnowledge(db);
  }
  const server = await startTestPostgres();
  const url = await server.database();
  const db = await openPostgres(url, workspaceMigrations);
  context.after(async () => { try { await db.close(); } finally { await server.stop(); } });
  if (process.env.WORKSPACE_TEST_REQUIRE_PGVECTOR === "1") {
    await db.pool.query("CREATE EXTENSION IF NOT EXISTS vector");
    assert.equal((await db.pool.query("SELECT '[1,0]'::vector <=> '[1,0]'::vector AS distance")).rows[0].distance, 0);
  }
  await db.pool.query(organization);
  observeWrites?.(async (sql, args) => { await db.pool.query(sql, args); },
    async sql => Number((await db.pool.query(sql)).rows[0].n), { url });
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

const person = (id: string): GraphEntity => ({ id: "person-" + id, type: "Person", principal: id });
const thing = (type: string, resource: ResourceRef): GraphEntity => ({ id: type.toLowerCase() + "-" + resource.id, type, resource });
const fact = (type: string, from: GraphEntity, to: GraphEntity, module = "drive"): GraphFact => ({ id: [type, from.id, to.id].join(":"), type, from, to, module, origin: "module" });

for (const kind of ["sqlite", "postgres"] as const) {
  test(kind + ": history preserves every passage across full batches, the tail and repeat publication", async t => {
    const repository = await store(t, kind);
    const before = index(file, "first", "before");
    before.documentVersion = "v1";
    before.updatedAt = 10;
    before.recordedAt = 11;
    before.revision = "snapshot1";
    before.passages = Array.from({ length: 129 }, (_, n) => index(file, "p" + n, "before " + n).passages[0]);
    before.passages[0].passage.anchor = { kind: "cell", sheetId: "sheet", row: 1, column: 2, quote: { exact: "before 0" } };
    await publish(repository, before);
    const next = { ...index(file, "latest", "after"), documentVersion: "v2", updatedAt: 20, recordedAt: 21 };
    await publish(repository, next);
    await publish(repository, next);
    const live = await repository.search({ workspace: file.workspace, words: [], vector: vector([1, 0]), limit: 5 });
    assert.deepEqual(live.map(hit => hit.passage.id), ["latest"]);
    const versions = await repository.listPassageVersions!("default", file);
    assert.equal(versions.length, before.passages.length);
    const archived = new Map(versions.map(row => [row.passageId, row]));
    for (const { passage } of before.passages) {
      const row = archived.get(passage.id);
      assert.ok(row);
      assert.equal(row.passage.text, passage.text);
      assert.equal(row.words, passage.text);
      assert.equal(row.documentVersion, "v1");
      assert.deepEqual([row.versionValidFrom, row.versionValidTo, row.recordedAt], [10, 20, 11]);
    }
    assert.equal(await repository.purgePassageVersion!("default", file, "v1", 50), before.passages.length);
    const purged = (await repository.listPassageVersions!("default", file)).find(v => v.passageId === "p0");
    assert.equal(purged?.passage.text, "");
    assert.deepEqual(purged?.passage.anchor, { kind: "cell", sheetId: "sheet", row: 1, column: 2 });
  });

  test(kind + ": sparse history shares unchanged cells, preserves time windows and retires only the last reference", async t => {
    let count!: (sql: string) => Promise<number>;
    const repository = await store(t, kind, (_, read) => { count = read; });
    const cell = (id: string, text: string) => index(file, id, text).passages[0];
    const write = (n: number, passages: ResourceIndex["passages"], ids?: string[]) => publish(repository, {
      ...index(file, "a", "initial"), revision: "r" + n, documentVersion: "v" + n,
      checkpoint: "head" + n, updatedAt: n * 10, recordedAt: n * 10 + 2, passages,
      ...(ids && { delta: { previous: "head" + (n - 1), ids } }),
    });
    const search = async (term: string, validAt: number, knownAt = 100) =>
      repository.searchPassageVersions!({ workspace: file.workspace, validAt, knownAt, words: [term], limit: 20 });
    const retired = "SELECT COUNT(*) AS n FROM knowledge_passage_versions";
    await write(1, [cell("a", "stable"), cell("b", "previous"), cell("c", "discard")]);
    await publish(repository, { ...index(file, "a", "initial"), revision: "r1", documentVersion: "v1", checkpoint: "head1",
      updatedAt: 10, recordedAt: 18, passages: [], delta: { previous: "head1", ids: [] } });
    await write(2, [cell("b", "replaced")], ["b"]);
    await write(3, [cell("d", "added")], ["c", "d"]);
    const live = await repository.search({ workspace: file.workspace, words: [], vector: vector([1, 0]), limit: 5 });
    assert.equal(live.length, 3);
    assert.equal(await count(retired), 2);
    assert.equal(await count("SELECT COUNT(*) AS n FROM knowledge_passages WHERE id='a' AND document_version='v1'"), 1);
    assert.deepEqual((await search("stable", 25, 21)).passages, []);
    assert.deepEqual((await search("stable", 35, 31)).passages, []);
    for (const n of [1, 2, 3]) {
      const [p] = (await search("stable", n * 10 + 1)).passages;
      assert.equal(p.documentVersion, "v" + n);
      assert.equal(p.revision, n === 3 ? "r3" : "v" + n);
      assert.equal(p.updatedAt, n * 10);
    }
    assert.equal((await search("previous", 21)).passages.length, 0);
    assert.equal((await search("discard", 29)).passages.length, 1);
    assert.equal((await search("discard", 30)).passages.length, 0);
    assert.equal((await search("added", 29)).passages.length, 0);
    const versions = await repository.listPassageVersions!(file.workspace, file);
    assert.equal(versions.length, 6);
    assert.equal(versions[0].recordedAt, 12);
    assert.equal(await repository.purgePassageVersion!(file.workspace, file, "v1", 44), 3);
    assert.equal(await count(retired), 1, "v2 still needs the deleted cell");
    assert.deepEqual((await search("stable", 15)).purgedResources, [file]);
    assert.equal((await search("stable", 15)).passages.length, 0);
    await write(4, [cell("a", "replacement")]);
    assert.equal((await search("stable", 25)).passages.length, 1);
    assert.equal((await search("stable", 35)).passages.length, 1);
    assert.equal((await search("stable", 45)).passages.length, 0);
    await repository.setEnabled({ workspace: file.workspace, module: "drive", place: folder }, false);
    assert.equal(await count("SELECT COUNT(*) AS n FROM knowledge_document_versions"), 0);
    assert.equal(await count(retired), 0);
    assert.deepEqual((await search("stable", 25)).passages, []);
  });

  test(kind + ": offline rollback preserves shared values and purged windows and permits later edits", async t => {
    let target!: Parameters<typeof expandKnowledgeHistory>[0];
    let count!: (sql: string) => Promise<number>;
    const repository = await store(t, kind, (_, read, database) => { target = database; count = read; });
    const first = index(file, "a", "stable");
    first.passages.push(index(file, "b", "obsolete").passages[0]);
    await publish(repository, { ...first, revision: "one", checkpoint: "one", updatedAt: 10, recordedAt: 11 });
    await publish(repository, { ...index(file, "b", "second"), revision: "two", checkpoint: "two", updatedAt: 20,
      recordedAt: 21, delta: { previous: "one", ids: ["b"] } });
    await publish(repository, { ...index(file, "b", "third"), revision: "three", checkpoint: "three", updatedAt: 30,
      recordedAt: 31, delta: { previous: "two", ids: ["b"] } });
    await repository.purgePassageVersion!(file.workspace, file, "one", 40);
    const search = (validAt: number) => repository.searchPassageVersions!({
      workspace: file.workspace, validAt, knownAt: 60, words: ["stable", "second"], limit: 5,
    });
    const before = await Promise.all([search(15), search(25), search(35)]);
    const expected = { versions: 3, retained: 2, purged: 1, excluded: 0 };
    assert.deepEqual(await expandKnowledgeHistory(target), expected);
    assert.equal(await count("SELECT COUNT(*) AS n FROM knowledge_document_versions"), 3);
    assert.deepEqual(await expandKnowledgeHistory(target, true), expected);
    assert.deepEqual(await expandKnowledgeHistory(target, true), { versions: 0, retained: 0, purged: 0, excluded: 0 });
    assert.deepEqual(await Promise.all([search(15), search(25), search(35)]), before);
    assert.equal(await count("SELECT COUNT(*) AS n FROM knowledge_passages WHERE document_version='three' AND recorded_at=31 AND first_generation IS NULL"), 2);
    assert.equal(await count("SELECT COUNT(*) AS n FROM knowledge_passage_versions WHERE retained=1 AND document_version='two' AND recorded_at=21 AND first_generation IS NULL"), 2);
    assert.equal(await count("SELECT COUNT(*) AS n FROM knowledge_passage_versions WHERE passage LIKE '%obsolete%'"), 0);
    assert.equal(await count("SELECT COUNT(*) AS n FROM knowledge_resources WHERE history_generation IS NOT NULL"), 0);
    await publish(repository, { ...index(file, "after", "after"), revision: "four", updatedAt: 50 });
    assert.equal((await search(35)).passages[0].documentVersion, "three");
    assert.equal((await repository.search({ workspace: file.workspace, words: [], vector: vector([1, 0]), limit: 5 })).length, 1);
  });

  test(kind + ": offline rollback leaves no current-only text or quotes for older readers", async t => {
    let target!: Parameters<typeof expandKnowledgeHistory>[0];
    let count!: (sql: string) => Promise<number>;
    const repository = await store(t, kind, (_, read, database) => { target = database; count = read; });
    const first = index(file, "reply", "private");
    // A legacy comment predates the currentOnly marker, including in the complete archive.
    first.passages[0].passage.anchor = { kind: "comment", subUnitId: "s", threadId: "t", commentId: "c", quote: { exact: "withdrawn" } };
    first.passages.push(index(file, "body", "public").passages[0]);
    await publish(repository, { ...first, revision: "one", updatedAt: 10 });
    const second = index(file, "ocr", "private");
    second.passages[0].passage.currentOnly = true;
    second.passages[0].passage.anchor = { kind: "paragraph", start: 1 };
    second.passages.push(index(file, "body", "public").passages[0]);
    await publish(repository, { ...second, revision: "two", checkpoint: "second", updatedAt: 20 });
    await publish(repository, { ...second, revision: "three", checkpoint: "third", updatedAt: 30 });
    const plan = await expandKnowledgeHistory(target);
    assert.equal(plan.excluded, 3);
    assert.equal(plan.retained, 1);
    assert.equal(await repository.checkpoint!(file), "third");
    assert.deepEqual(await expandKnowledgeHistory(target, true), plan);
    assert.equal(await repository.checkpoint!(file), undefined);
    for (const table of ["knowledge_passages", "knowledge_passage_versions"]) {
      assert.equal(await count(`SELECT COUNT(*) AS n FROM ${table} WHERE words LIKE '%private%' OR passage LIKE '%withdrawn%'`), 0);
      assert.equal(await count(`SELECT COUNT(*) AS n FROM ${table} WHERE words='public'`), table === "knowledge_passages" ? 1 : 2);
    }
    assert.equal((await repository.search({ workspace: file.workspace, words: [], vector: vector([1, 0]), limit: 5 })).length, 1);
  });

  test(kind + ": the first repeated checkpoint after migration preserves the original record time", async t => {
    let legacy!: LegacyWrite;
    const repository = await store(t, kind, write => { legacy = write; });
    const first = { ...index(file, "a", "original"), checkpoint: "one", revision: "v1", updatedAt: 10, recordedAt: 11 };
    await publish(repository, first);
    await legacy("DELETE FROM knowledge_document_versions WHERE workspace_id=$1", [file.workspace]);
    await legacy("UPDATE knowledge_passages SET first_generation=NULL WHERE workspace_id=$1", [file.workspace]);
    await publish(repository, { ...first, passages: [], recordedAt: 18, delta: { previous: "one", ids: [] } });
    const search = () => repository.searchPassageVersions!({ workspace: file.workspace, validAt: 12, knownAt: 15, words: ["original"], limit: 1 });
    assert.equal((await search()).passages[0].documentVersion, "v1");
    await publish(repository, { ...index(file, "b", "newer"), checkpoint: "two", revision: "v2", updatedAt: 20, recordedAt: 21,
      delta: { previous: "one", ids: ["b"] } });
    assert.equal((await search()).passages[0].documentVersion, "v1");
    assert.equal((await repository.search({ workspace: file.workspace, words: [], vector: vector([1, 0]), limit: 5 })).length, 2);
  });

  test(kind + ": erasure withdraws attributed sparse history without removing co-authored live content", async t => {
    const repository = await store(t, kind);
    const entry = index(file, "a", "shared");
    entry.passages[0].passage.people = ["ada", "bob"];
    await publish(repository, { ...entry, revision: "r1", checkpoint: "one", updatedAt: 10 });
    await publish(repository, { ...index(file, "b", "second"), revision: "r2", checkpoint: "two", updatedAt: 20,
      delta: { previous: "one", ids: ["b"] } });
    const history = () => repository.listPassageVersions!(file.workspace, file);
    assert.equal((await history()).length, 1);
    await repository.erasePersonFacts!(file.workspace, "ada", "person-ada", []);
    assert.deepEqual(await history(), []);
    assert.deepEqual((await repository.passage(file.workspace, "a"))?.people, ["bob"]);
    assert.equal((await repository.search({ workspace: file.workspace, words: [], vector: vector([1, 0]), limit: 5 })).length, 2);
    await publish(repository, { ...index(file, "a", "latest"), revision: "r3", checkpoint: "three", updatedAt: 30 });
    const shared = (await history()).filter(v => v.passageId === "a");
    assert.deepEqual(shared.map(v => [v.documentVersion, v.passage.people]), [["r2", ["bob"]]]);
  });

  test(kind + ": batched facts enforce the same window, tie order and per-source limit", async t => {
    const repository = await store(t, kind);
    await publish(repository, index(file, "a", "word"));
    await repository.search({ workspace: file.workspace, words: [], vector: vector([1, 0]), limit: 1 });
    for (const source of [file, folder]) for (const [suffix, at] of [["c", 1], ["b", 1], ["a", 2], ["future", 90]] as const) {
      const id = source.id + suffix;
      await repository.insertFact!({ id, workspace: file.workspace, factKey: id, subjectId: "thing", subjectType: "Document",
        predicate: "value", sourceResource: source, sourceModule: "drive", origin: "module", validFrom: 0, validTo: 30,
        recordedAt: at, supersededAt: null, extracted: false, inConflict: false });
    }
    const facts = await repository.factsBySources!(file.workspace, [folder, file, folder], 20, 20, 2);
    assert.deepEqual(facts.map(f => f.id), ["foldera", "folderb", "fa", "fb"]);
    assert.deepEqual(await repository.factsBySources!(file.workspace, [file, folder], 30, 20, 2), []);
  });

  test(kind + ": an existing remote search checkpoint survives the upgrade without advancing the local index", async context => {
    const before = workspaceMigrations.filter(step => step.id < 837);
    const seed = "INSERT INTO knowledge_search_checkpoints(workspace_id,target,version,resource_key) VALUES('default','remote',42,'through')";
    let repository: KnowledgeRepository;
    if (kind === "sqlite") {
      const dir = mkdtempSync(join(tmpdir(), "knowledge-checkpoint-"));
      const previous = openDatabase(dir, before);
      try { previous.exec(seed); } finally { previous.close(); }
      const db = openDatabase(dir, workspaceMigrations);
      context.after(() => { db.close(); removeTestDirectory(dir); });
      repository = sqliteKnowledge(db);
    } else {
      const server = await startTestPostgres();
      const url = await server.database();
      const previous = await openPostgres(url, before);
      try { await previous.pool.query(seed); } finally { await previous.close(); }
      const db = await openPostgres(url, workspaceMigrations);
      context.after(async () => { try { await db.close(); } finally { await server.stop(); } });
      repository = postgresKnowledge(db);
    }
    assert.deepEqual(await repository.searchCheckpoint("default", "remote"), { version: 42, key: "through" });
    assert.deepEqual(await repository.searchCheckpoint("default", "local"), { version: 0, key: "" });
  });

  test(kind + ": keyword targets advance independently and an ACL publication skips only content already exported", async context => {
    const repository = await store(context, kind);
    const start = { version: 0, key: "" };
    const local = "local:tantivy:v1", remote = "cluster";
    const entry = index(file, "ledger", "april ledger");
    entry.passages[0].passage.people = ["ada", "Ada@Example.com"];
    entry.facts = [fact("authorOf", person("ada"), thing("Document", file))];
    await publish(repository, entry);
    const [first] = await repository.searchChanges("default", start, 1);
    await repository.saveSearchCheckpoint("default", local, start, first);
    assert.deepEqual(await repository.searchCheckpoint("default", remote), start);
    assert.deepEqual(await repository.resourcesInPlace("default", folder), [file]);
    assert.deepEqual(await repository.resourcesInPlace("other", folder), []);
    await repository.refreshSearchAcl(folder);
    const [acl] = await repository.searchChanges("default", first, 1);
    assert.ok(acl.aclOnly);
    assert.deepEqual(acl.resource, file);
    assert.equal(acl.key, first.key);
    assert.ok(acl.version > first.version);
    const [content] = await repository.searchChanges("default", start, 1);
    assert.deepEqual(content, first, "an ACL refresh cannot move pending content past a page boundary");
    const [backfill] = await repository.searchChanges("default", content, 1);
    assert.deepEqual(backfill, acl);
    await repository.saveSearchCheckpoint("default", remote, start, backfill);
    assert.deepEqual(await repository.searchCheckpoint("default", local), first);
    assert.equal(await repository.searchLag("default", first), 1);
    assert.equal(await repository.searchLag("default", backfill), 0);
    assert.equal(await repository.searchLag("other", start), 0);
    const [published] = await repository.searchExport("default", first.key, "", 5);
    assert.deepEqual(published, {
      id: "ledger", resource: file, places: [folder], words: "april ledger", revision: "ledger", field: "body", updatedAt: 1,
      module: "drive", type: file.type, persons: ["ada", "ada@example.com"], entityIds: ["document-" + file.id, "person-ada"], entityTypes: ["Document", "Person"],
    });
    assert.deepEqual(await repository.searchExport("other", first.key, "", 5), []);
    const page = await repository.searchExportPage!("default", [first.key, first.key, "absent"]);
    assert.deepEqual(page, new Map([[first.key, [published]]]));
    assert.deepEqual(await repository.searchExportPage!("other", [first.key]), new Map());
    assert.equal(await repository.searchExportPage!("default", Array(129).fill(first.key)), undefined);
    assert.deepEqual((await repository.search({ workspace: "default", words: [], vector: vector([1, 0]), limit: 1 })).map(hit => hit.passage.id), ["ledger"]);
    await repository.resetSearchCheckpoint("default", local);
    await repository.saveSearchCheckpoint("default", local, first, acl);
    assert.deepEqual(await repository.searchCheckpoint("default", local), start);
    assert.deepEqual(await repository.searchCheckpoint("default", remote), { version: backfill.version, key: backfill.key });
    const erased = await repository.erasePersonFacts!("default", "ada", "person-ada", ["ada@example.com"]);
    assert.deepEqual(erased.erasedPassageIds, ["ledger"]);
    assert.equal(await repository.searchLag("default", backfill), 1);
    const [remaining] = await repository.searchExport("default", first.key, "", 5);
    assert.deepEqual(remaining.persons, []);
    assert.deepEqual((await repository.searchExportPage!("default", [first.key]))?.get(first.key), [remaining]);
    assert.deepEqual(remaining.entityIds, []);
    assert.equal((await repository.passage("default", "ledger"))?.people, undefined);
  });

  test(kind + ": a bounded page merges tied access changes, erasure and later content in cursor order", async context => {
    const repository = await store(context, kind);
    const entry = index(file, "ledger", "ledger");
    entry.passages[0].passage.people = ["ada"];
    await publish(repository, entry);
    for (const id of ["b", "c"]) await publish(repository, index({ ...file, id }, id, id));
    const before = await repository.searchChanges("default", { version: 0, key: "" }, 3);
    const start = before.at(-1)!;
    await repository.refreshSearchAcl(folder);
    await repository.erasePersonFacts!("default", "ada", "person-ada", []);
    for (const id of ["d", "e"]) await publish(repository, index({ ...file, id }, id, id));

    const changes = await repository.searchChanges("default", start, 10);
    assert.deepEqual(changes.map(change => change.aclOnly ? "acl" : change.purge ? "purge" : "content"),
      ["acl", "acl", "purge", "content", "content"]);
    assert.equal(changes[0].version, changes[1].version);
    for (const size of [1, 2, 3]) {
      let cursor = start;
      for (let offset = 0; offset < changes.length; offset += size) {
        assert.equal(await repository.searchLag("default", cursor), changes.length - offset);
        const page = await repository.searchChanges("default", cursor, size);
        assert.deepEqual(page, changes.slice(offset, offset + size));
        cursor = page.at(-1)!;
      }
      assert.equal(await repository.searchLag("default", cursor), 0);
    }
    // Removing an attribution must keep all five originals searchable.
    const hits = await repository.search({ workspace: "default", words: [], vector: vector([1, 0]), limit: 10 });
    assert.deepEqual(hits.map(hit => hit.passage.id).sort(), ["b", "c", "d", "e", "ledger"]);
  });

  test(kind + ": small exports preserve per-source metadata and large exports retain their cursor", async context => {
    const repository = await store(context, kind);
    const other = { ...file, id: "other-file" };
    const first = index(file, "a", "first");
    first.passages[0].passage.people = ["ada"];
    await publish(repository, first);
    await publish(repository, index(other, "b", "second", [0, 1], []));
    const start = { version: 0, key: "" };
    const changes = await repository.searchChanges("default", start, 10);
    assert.equal(changes.length, 2);
    const keys = changes.map(change => change.key);
    const page = await repository.searchExportPage!("default", keys);
    assert.equal(page?.size, 2);
    const hits = await repository.search({ workspace: "default", words: [], vector: vector([1, 0]), limit: 1 });
    assert.deepEqual(hits.map(hit => hit.passage.id), ["a"]);
    for (const key of keys) {
      assert.deepEqual(page?.get(key), await repository.searchExport("default", key, "", 256));
    }
    const large = index(other, "many", "entry");
    large.passages = Array.from({ length: 257 }, (_, i) => index(other, "part-" + i, "entry").passages[0]);
    await publish(repository, large);
    assert.equal(await repository.searchExportPage!("default", keys), undefined);
    const head = await repository.searchExport("default", keys[1], "", 256);
    assert.equal(head.length, 256);
    assert.equal((await repository.searchExport("default", keys[1], head.at(-1)!.id, 256)).length, 1);
  });

  test(kind + ": every search host purges erased attributions, even after a retry or a later publication", async context => {
    const repository = await store(context, kind);
    const workspace = "default", fast = "local:one", slow = "local:two";
    const left = { ...file, id: "a" }, right = { ...file, id: "z" };
    const original = index(left, "shared", "shared text");
    original.passages[0].passage.people = ["ada", "bob", "Ada@Example.com"];
    await publish(repository, original);
    const other = index(right, "other", "other text");
    other.facts = [fact("authorOf", person("ada"), thing("Document", right))];
    await publish(repository, other);
    const start = { version: 0, key: "" };
    const changes = (after: typeof start, limit = 10) => repository.searchChanges(workspace, after, limit);
    const [before, through] = await changes(start);
    assert.equal(before.purge, undefined);
    for (const host of [fast, slow]) await repository.saveSearchCheckpoint(workspace, host, start, through);
    const pending = await repository.begin(left);
    const erased = await repository.erasePersonFacts!(workspace, "ada", "person-ada", ["ada@example.com"]);
    assert.deepEqual(erased.erasedPassageIds.sort(), ["other", "shared"]);
    assert.equal(await repository.replace(left, pending, original), false, "a pre-erasure worker cannot restore attribution");
    assert.deepEqual(await repository.passage(workspace, "shared"), { ...original.passages[0].passage, people: ["bob"] });
    assert.deepEqual((await repository.search({ workspace, words: [], vector: vector([1, 0]), person: "bob", limit: 2 }))
      .map(hit => hit.passage.id), ["shared"]);
    const [first, second] = await changes(through);
    assert.deepEqual([first.purge, second.purge], [true, true]);
    assert.equal(first.version, second.version);
    assert.deepEqual(await changes(start), [first, second], "a fresh cursor also observes outstanding purges");
    await repository.saveSearchCheckpoint(workspace, fast, through, second);
    await publish(repository, index({ ...file, id: "middle" }, "unrelated", "intervening change"));
    await publish(repository, index(left, "revised", "revised text"));
    await repository.refreshSearchAcl(right);
    const lagging = await repository.searchCheckpoint(workspace, slow);
    assert.deepEqual(await changes(lagging, 1), [first], "the newer edit cannot move the purge behind an intervening page");
    assert.deepEqual(await changes(lagging, 1), [first], "retrying before acknowledgement repeats the purge");
    await repository.saveSearchCheckpoint(workspace, slow, lagging, first);
    assert.deepEqual(await changes(await repository.searchCheckpoint(workspace, slow), 1), [second]);
    const caughtUp = await changes(await repository.searchCheckpoint(workspace, fast));
    assert.equal(caughtUp.length, 3);
    assert.ok(caughtUp.every(change => !change.purge));
    assert.ok(caughtUp.at(-1)?.aclOnly);
    assert.deepEqual(await changes(caughtUp.at(-1)!), []);
  });

  test(kind + ": the graph keeps a relation while a source states it and an entity while a relation names it", async context => {
    const repository = await store(context, kind);
    const report = { ...file, id: "report" }, memo = { ...file, id: "memo" };
    const ada = person("ada"), reportEntity = thing("Document", report), memoEntity = thing("Document", memo), project = thing("Project", { workspace: "default", type: "projects.project", id: "apollo" });
    const wrote = fact("authorOf", ada, reportEntity), about = fact("about", reportEntity, project), also = fact("about", memoEntity, project, "chat");
    await publish(repository, { ...index(report, "report-name", "quarterly report"), facts: [wrote, about] });
    // The same relation from a second source, and the same fact stated twice, are each kept once.
    await publish(repository, { ...index(memo, "memo-name", "memo"), facts: [also, { ...about, module: "chat" }, also] });
    const sorted = (entities: GraphEntity[]) => [...entities].sort((left, right) => left.id.localeCompare(right.id));
    assert.deepEqual(sorted(await repository.entities("default", [ada.id, project.id, "nobody", ada.id])), sorted([ada, project]));
    assert.deepEqual(await repository.entities("other", [ada.id]), []);
    assert.deepEqual(await repository.entitiesOf("default", [report, { ...report, workspace: "other" }, folder]), [reportEntity]);
    const ofProject = await repository.relationsOf("default", [project.id], { limit: 10 });
    assert.deepEqual(ofProject.map(relation => [relation.id, relation.type, relation.from, relation.to]), [also, about].sort((a, b) => a.id.localeCompare(b.id)).map(f => [f.id, f.type, f.from.id, f.to.id]));
    assert.deepEqual(ofProject.find(relation => relation.id === about.id)?.sources, [
      { resource: memo, module: "chat", origin: "module" }, { resource: report, module: "drive", origin: "module" }]);
    // By id, a page at a time, for several ends at once, of chosen types only, and never across organizations.
    const [first] = await repository.relationsOf("default", [project.id, ada.id], { limit: 1 });
    const rest = await repository.relationsOf("default", [project.id, ada.id], { limit: 10, after: first.id });
    assert.deepEqual([first, ...rest].map(relation => relation.id), [also.id, about.id, wrote.id].sort());
    assert.deepEqual((await repository.relationsOf("default", [project.id, ada.id], { limit: 10, types: ["authorOf"] })).map(relation => relation.id), [wrote.id]);
    assert.deepEqual(await repository.relationsOf("default", [project.id], { limit: 10, types: [] }), []);
    assert.deepEqual(await repository.relationsOf("other", [project.id], { limit: 10 }), []);
    assert.deepEqual(await repository.relationsOf("default", [], { limit: 10 }), []);

    // The passage that is a resource as a whole names it; search can be limited to entities' passages, and to one entity's.
    assert.deepEqual((await repository.titles("default", [report, memo, folder])).map(passage => passage.id), ["memo-name", "report-name"]);
    const cell: ResourceIndex = { ...index(folder, "cell", "quarterly numbers"), places: [] };
    cell.passages[0].passage.anchor = { kind: "cell", sheetId: "s", row: 0, column: 0 };
    await publish(repository, cell);
    assert.deepEqual(await repository.titles("default", [folder]), []);
    const ids = async (query: object) => (await repository.search({ workspace: "default", words: ["quarterly", "memo"], limit: 10, ...query })).map(hit => hit.passage.id).sort();
    assert.deepEqual(await ids({}), ["cell", "memo-name", "report-name"]);
    assert.deepEqual(await ids({ entities: {} }), ["memo-name", "report-name"]);
    assert.deepEqual(await ids({ entities: { type: "Project" } }), []);
    assert.deepEqual(await ids({ words: [], vector: vector([1, 0]), entities: { type: "Document" } }), ["memo-name", "report-name"]);
    assert.deepEqual(await ids({ about: reportEntity.id }), ["memo-name", "report-name"]);
    assert.deepEqual(await ids({ about: project.id }), ["memo-name", "report-name"]);
    assert.deepEqual(await ids({ about: ada.id }), ["report-name"]);
    assert.deepEqual(await ids({ entityType: "Person" }), ["report-name"]);
    assert.deepEqual(await ids({ entityType: "Project" }), ["memo-name", "report-name"]);
    assert.deepEqual(await ids({ entityType: "org.unknown" }), []);
    assert.deepEqual(await ids({ about: project.id, words: [] }), ["memo-name", "report-name"]);
    assert.deepEqual(await ids({ about: project.id, words: [], after: { score: 1, id: "memo-name" } }), ["report-name"]);
    assert.deepEqual(await ids({ about: project.id, words: [], entityType: "Person" }), ["report-name"]);
    assert.deepEqual(await ids({ about: "nobody" }), []);

    // Indexed again, a resource keeps its facts; a stale reservation adds none.
    const stale = await repository.begin(report);
    await publish(repository, index(report, "report-name", "quarterly report, revised"));
    assert.equal(await repository.replace(report, stale, { ...index(report, "report-name", "old"), facts: [fact("owns", ada, reportEntity)] }), false);
    assert.deepEqual((await repository.relationsOf("default", [ada.id], { limit: 10 })).map(relation => relation.id), [wrote.id]);
    // The report leaves: what only it stated goes, with the person nothing names any more. What the memo also states
    // stays, with the entities it names, the report's among them.
    assert.equal(await repository.replace(report, await repository.begin(report)), true);
    assert.deepEqual(await repository.entities("default", [ada.id, reportEntity.id]), [reportEntity]);
    const left = await repository.relationsOf("default", [project.id], { limit: 10 });
    assert.deepEqual(left.map(relation => [relation.id, relation.sources.map(source => source.resource.id)]), [[also.id, ["memo"]], [about.id, ["memo"]]]);
    assert.equal(await repository.replace(memo, await repository.begin(memo)), true);
    assert.deepEqual(await repository.entities("default", [project.id, memoEntity.id, reportEntity.id]), []);
    assert.deepEqual(await repository.relationsOf("default", [project.id], { limit: 10 }), []);
  });
  test(kind + ": switching a module or a place off removes the facts taken from its resources, and none are added while it is off", async context => {
    const repository = await store(context, kind);
    const inside = { ...file, id: "inside" }, outside = { ...file, id: "outside" }, message: ResourceRef = { workspace: "default", type: "chat.message", id: "m" };
    const ada = person("ada");
    const facts = (resource: ResourceRef) => [fact("authorOf", ada, thing("Document", resource))];
    await publish(repository, { ...index(inside, "inside", "inside"), facts: facts(inside) });
    await publish(repository, { ...index(outside, "outside", "outside", [1, 0], []), facts: facts(outside) });
    await publish(repository, { ...index(message, "message", "hello", [1, 0], []), module: "chat", facts: [fact("authorOf", ada, thing("Message", message), "chat")] });
    const stated = async () => (await repository.relationsOf("default", [ada.id], { limit: 10 })).map(relation => relation.sources[0].resource.id).sort();
    assert.deepEqual(await stated(), ["inside", "m", "outside"]);
    await repository.setEnabled({ workspace: "default", module: "drive", place: folder }, false);
    assert.deepEqual(await stated(), ["m", "outside"]);
    assert.deepEqual(await repository.entities("default", [thing("Document", inside).id]), []);
    assert.equal(await repository.replace(inside, await repository.begin(inside), { ...index(inside, "inside", "inside"), facts: facts(inside) }), false);
    await repository.setEnabled({ workspace: "default", module: "drive" }, false);
    assert.deepEqual(await stated(), ["m"]);
    await repository.setEnabled({ workspace: "default", module: "chat" }, false);
    assert.deepEqual(await stated(), []);
    assert.deepEqual(await repository.entities("default", [ada.id]), []);
    assert.deepEqual(await repository.search({ workspace: "default", words: [], vector: vector([1, 0]), limit: 5 }), []);
  });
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
  test(kind + ": a sparse publication preserves untouched vectors, applies all pinned filters and rejects stale checkpoints", async context => {
    const repository = await store(context, kind);
    const original = index(file, "chart", "budget", [1, 0]);
    const chart = original.passages[0];
    chart.passage = { ...chart.passage, field: "chart", people: ["Ada@Example.com", "ada@example.com"] };
    const formula = index(file, "formula", "budget", [0, 1]).passages[0];
    formula.passage = { ...formula.passage, field: "formula" };
    const old = index(file, "old", "removed").passages[0];
    const entity = thing("Document", file);
    await publish(repository, { ...original, passages: [chart, formula, old], facts: [fact("authorOf", person("ada"), entity)],
      revision: "r1", updatedAt: 15, checkpoint: "sheet:1" });
    const scope = { module: "drive", type: file.type, place: folder, person: "ADA@example.com", field: "chart" as const, from: 15, to: 16, about: entity.id };
    const query = { workspace: file.workspace, words: ["budget"], limit: 10 };
    const ids = ["chart", "formula", "old"];
    assert.deepEqual((await repository.search(query)).map(hit => hit.passage.id), ["chart"]);
    assert.deepEqual((await repository.search({ ...query, field: "formula" })).map(hit => hit.passage.id), ["formula"]);
    assert.deepEqual((await repository.search({ ...query, ...scope })).map(hit => hit.passage.id), ["chart"]);
    assert.deepEqual((await repository.searchPassages(file.workspace, ids, scope)).map(row => row.passage.id), ["chart"]);
    assert.equal((await repository.searchPassages(file.workspace, ids)).length, 3);
    assert.equal((await repository.searchPassages(file.workspace, ids, {})).length, 2);
    for (const mismatch of [{ module: "chat" }, { type: "mail.message" }, { place: { ...folder, id: "other" } }, { about: "unknown" },
      { field: "comment" as const }, { person: "bob" }, { from: 16 }, { to: 15 }]) {
      assert.deepEqual(await repository.search({ ...query, ...scope, ...mismatch }), []);
      assert.deepEqual(await repository.searchPassages(file.workspace, ids, { ...scope, ...mismatch }), []);
    }
    const delta: ResourceIndex = { module: "drive", resource: file, places: [folder], revision: "r2", updatedAt: 20, checkpoint: "sheet:2",
      delta: { previous: "sheet:1", ids: ["formula", "old"] }, passages: [] };
    await publish(repository, delta);
    assert.equal(await repository.checkpoint(file), "sheet:2");
    assert.equal(await repository.passage("default", "formula"), undefined);
    assert.deepEqual(await repository.lexicalResources!({ workspace: file.workspace, words: ["removed"], limit: 1 }), []);
    assert.deepEqual(await repository.lexicalResources!({ workspace: file.workspace, words: ["budget"], limit: 1 }), [{ resource: file, revision: "r2" }]);
    assert.deepEqual(await repository.searchPassages(file.workspace, ids, scope), []);
    const [retained] = await repository.search({ ...query, ...scope, from: 20, to: 21, words: [], vector: vector([1, 0]) });
    assert.deepEqual([retained.passage.id, retained.passage.revision, retained.passage.updatedAt], ["chart", "r2", 20]);
    assert.equal((await repository.titles(file.workspace, [file]))[0].revision, "r2");
    assert.equal(await repository.replace(file, await repository.begin(file), { ...delta, checkpoint: "stale" }), false);
    assert.equal(await repository.checkpoint(file), "sheet:2");
    await repository.setEnabled({ workspace: file.workspace, module: "drive", place: folder }, false);
    assert.equal(await repository.checkpoint(file), undefined);
    assert.deepEqual(await repository.searchPassages(file.workspace, ids), []);
  });
  test(kind + ": a pre-upgrade worker's full publication supersedes a newer worker's checkpoint and dates", async t => {
    let oldWrite!: LegacyWrite;
    const repository = await store(t, kind, write => { oldWrite = write; });
    const entry = index(file, "a", "before");
    await publish(repository, { ...entry, revision: "main:1", updatedAt: 20, checkpoint: "sparse:1" });
    assert.equal((await repository.search({ workspace: file.workspace, words: ["before"], limit: 1 }))[0].passage.revision, "main:1");
    await oldWrite("UPDATE knowledge_epochs SET generation=generation+1 WHERE workspace_id=$1", [file.workspace]);
    await oldWrite("DELETE FROM knowledge_passages WHERE workspace_id=$1 AND id=$2", [file.workspace, "a"]);
    await oldWrite("UPDATE knowledge_resources SET search_version=search_version+1 WHERE workspace_id=$1", [file.workspace]);
    const legacy = { ...entry.passages[0].passage, revision: "main:2", updatedAt: 30, text: "after" };
    await oldWrite(`INSERT INTO knowledge_passages(workspace_id,resource_key,id,module,resource_type,passage,words)
      SELECT workspace_id,resource_key,'a',module,'drive.file',$1,$2 FROM knowledge_resources WHERE workspace_id=$3`, [JSON.stringify(legacy), "after", file.workspace]);
    assert.equal(await repository.checkpoint(file), undefined);
    assert.deepEqual(await repository.passage(file.workspace, "a"), legacy);
    assert.deepEqual(await repository.search({ workspace: file.workspace, words: ["before"], limit: 1 }), []);
    const candidate = { workspace: file.workspace, words: ["after"], module: "drive", limit: 1 };
    assert.deepEqual(await repository.lexicalResources!(candidate), [{ resource: file, revision: undefined }]);
    assert.deepEqual(await repository.lexicalResources!({ ...candidate, module: "chat" }), []);
    assert.deepEqual((await repository.search({ workspace: file.workspace, words: ["after"], from: 30, to: 31, limit: 1 }))[0].passage, legacy);
    assert.deepEqual(await repository.searchPassages(file.workspace, ["a"], { to: 30 }), []);
    assert.equal((await repository.searchPassages(file.workspace, ["a"], { from: 30, to: 31 }))[0].passage.revision, "main:2");
    assert.equal(await repository.replace(file, await repository.begin(file), { ...entry, delta: { previous: "sparse:1", ids: ["a"] } }), false);
    await publish(repository, { ...entry, revision: "main:3", updatedAt: 40, checkpoint: "sparse:3" });
    assert.equal(await repository.checkpoint(file), "sparse:3");
    assert.deepEqual((await repository.search({ workspace: file.workspace, words: [], vector: vector([1, 0]), limit: 1 })).map(hit => hit.passage.id), ["a"]);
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

test("postgres: rolling upgrades wait for older writers and roll back stale full publications", async t => {
  const pg = await startTestPostgres();
  const db = await openPostgres(await pg.database(), workspaceMigrations);
  t.after(async () => { try { await db.close(); } finally { await pg.stop(); } });
  const roster = postgresCluster(db);
  const repository = postgresKnowledge(db);
  const entry = index(file, "a", "stable");
  const edit = (n: number, writer = repository) => publish(writer, {
    ...index(file, "b", "edit" + n), checkpoint: "head" + n, revision: "version" + n, updatedAt: n * 10,
    delta: { previous: "head" + (n - 1), ids: ["b"] },
  });
  const heads = async () => (await db.pool.query("SELECT generation FROM knowledge_document_versions")).rowCount;
  const reader = nodeRecord("old", { state: "draining" });
  await roster.addNode(reader);
  await publish(repository, { ...entry, checkpoint: "head1", revision: "version1", updatedAt: 10 });
  await edit(2);
  assert.equal(await heads(), 0, "older draining nodes still use complete archives");
  const restricted = index({ ...file, id: "private" }, "note", "restricted");
  restricted.passages[0].passage.currentOnly = true;
  await assert.rejects(publish(repository, restricted), /require all readers/);
  assert.equal(await repository.passage(file.workspace, "note"), undefined);
  await roster.setNodeRelease(reader.id, { version: "2.0.0", features: reader.features });
  async function waitingFor(mode: string) {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const waiting = await db.pool.query(`SELECT 1 FROM pg_locks WHERE NOT granted AND mode=$1
        AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
        AND relation='knowledge_document_versions'::regclass`, [mode]);
      if (waiting.rowCount) return;
      await delay(10);
    }
    assert.fail("Expected a waiting " + mode);
  }
  // An older process starts announcing itself while the first shared publication is about to run.
  const arriving = await db.pool.connect();
  try {
    await arriving.query("BEGIN");
    await arriving.query("UPDATE cluster_nodes SET version='1.0.0' WHERE id=$1", [reader.id]);
    const publication = edit(3);
    try {
      await waitingFor("RowExclusiveLock");
    } finally {
      await arriving.query("COMMIT");
      await publication;
    }
    assert.equal(await heads(), 0, "the publication observed the older release after the lock was released");
  } finally {
    arriving.release();
  }
  await roster.setNodeRelease(reader.id, { version: "2.0.0", features: reader.features });
  // Reverse the order. The older release must see the newly committed history before it can serve.
  let denied!: Promise<void>;
  await repository.bitemporalAtomically!(async tx => {
    await edit(4, tx);
    denied = assert.rejects(db.pool.query("UPDATE cluster_nodes SET version='1.0.0' WHERE id=$1", [reader.id]),
      /cannot read shared knowledge history/);
    await waitingFor("ShareLock");
  });
  await denied;
  await edit(5);
  assert.equal(await heads(), 2);
  const old = await db.pool.connect();
  try {
    await old.query("BEGIN");
    await old.query("DELETE FROM knowledge_passages WHERE workspace_id=$1", [file.workspace]);
    await assert.rejects(old.query(`UPDATE knowledge_resources SET search_version=search_version+1,
      projection_version=search_version+1, passage_revision='old', source_checkpoint='old' WHERE workspace_id=$1`,
    [file.workspace]), /preserve its history/);
  } finally {
    await old.query("ROLLBACK");
    old.release();
  }
  assert.equal((await repository.passage(file.workspace, "a"))?.revision, "version5");
  assert.equal((await roster.node(reader.id))?.version, "2.0.0");
  await roster.setNodeRelease(reader.id, { version: "2.0.1", features: reader.features });
  await edit(6);
  assert.equal(await heads(), 3);
  const history = await repository.listPassageVersions!(file.workspace, file);
  assert.deepEqual(history.filter(v => v.passage.text === "stable").map(v => v.documentVersion),
    ["version1", "version2", "version3", "version4", "version5"]);
});

test("postgres: warm lexical pages observe another server's publications and indexing switches", async context => {
  const pg = await startTestPostgres();
  const url = await pg.database();
  const readDb = await openPostgres(url, workspaceMigrations);
  const writeDb = await openPostgres(url, workspaceMigrations);
  context.after(async () => { await Promise.all([readDb.close(), writeDb.close()]); await pg.stop(); });
  const reader = postgresKnowledge(readDb);
  const writer = postgresKnowledge(writeDb);
  const sent = context.mock.method(readDb.pool, "query");
  const ranks = () => sent.mock.calls.filter(call => String(call.arguments[0]).includes("FROM knowledge_lexical_groups CROSS JOIN")).length;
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
    if (sql.includes("FROM knowledge_lexical_groups CROSS JOIN")) rankCalls++;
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

test("postgres: grouped rankings and cursors agree with native rank across unique, repeated and filtered passages", async t => {
  const pg = await startTestPostgres();
  const db = await openPostgres(await pg.database(), workspaceMigrations);
  t.after(async () => { try { await db.close(); } finally { await pg.stop(); } });
  const repository = postgresKnowledge(db);
  const entry = index(file, "seed", "seed");
  entry.passages = Array.from({ length: 360 }, (_, i) => {
    const id = String(i).padStart(4, "0");
    const words = (i % 4 === 0 ? "budget delivery budget" : "delivery") + (i % 3 === 0 ? " 東京" : "") + (i % 5 === 0 ? "" : " memo" + i);
    const row = index(file, id, words, []).passages[0];
    if (i % 11 === 0) row.passage.field = "formula";
    if (i % 7 === 0) row.passage.people = ["sam"];
    return row;
  });
  await publish(repository, entry);
  for (const [words, onlySam] of [[["budget", "delivery"], false], [["東京", "budget"], true]] as const) {
    const expected = (await db.pool.query(`SELECT p.id,0.5+0.5*ts_rank_cd(knowledge_words_vector(p.words),q,32) AS score
      FROM knowledge_passages p CROSS JOIN (SELECT ${postgresWordsQuery("$1")} AS q) search
      WHERE p.workspace_id='default' AND p.field<>'formula' AND knowledge_words_vector(p.words) @@ q
        AND (NOT $2::boolean OR EXISTS(SELECT 1 FROM knowledge_passage_people a WHERE a.workspace_id=p.workspace_id AND a.passage_id=p.id AND a.person='sam'))
      ORDER BY score DESC,p.id`, [JSON.stringify(words), onlySam])).rows;
    const result: { id: string; score: number }[] = [];
    do {
      const page = await repository.search({ workspace: "default", words: [...words], person: onlySam ? "sam" : undefined, limit: 23, after: result.at(-1) });
      result.push(...page.map(hit => hit.cursor));
      if (page.length < 23) break;
      assert.ok(result.length <= expected.length);
    } while (true);
    assert.deepEqual(result, expected);
  }
});

test("postgres: the last group's lower bound can settle a full lexical page without ranking all groups again", async t => {
  const pg = await startTestPostgres();
  const db = await openPostgres(await pg.database(), workspaceMigrations);
  t.after(async () => { try { await db.close(); } finally { await pg.stop(); } });
  const repository = postgresKnowledge(db);
  const entry = index(file, "seed", "seed");
  entry.passages = Array.from({ length: 64 }, (_, n) =>
    index(file, String(n).padStart(3, "0"), "shipment account" + n, []).passages[0]);
  // The first group's smallest ID can outlive the passage. Its only remaining match belongs after this page.
  entry.passages.push(index(file, "zzz", "shipment account0", []).passages[0]);
  await publish(repository, { ...entry, checkpoint: "one" });
  await publish(repository, { ...entry, checkpoint: "two", delta: { previous: "one", ids: ["000"] }, passages: [] });
  const queries = t.mock.method(db.pool, "query");
  const hits = await repository.search({ workspace: file.workspace, words: ["shipment"], limit: 10 });
  assert.deepEqual(hits.map(hit => hit.cursor.id), entry.passages.slice(1, 11).map(row => row.passage.id));
  assert.equal(queries.mock.calls.filter(call => String(call.arguments[0]).includes("FROM knowledge_lexical_groups CROSS JOIN")).length, 1);
});

test("postgres: upgrading keeps unknown vocabularies eligible until replaced and excludes unpublished sources", async t => {
  const server = await startTestPostgres();
  const url = await server.database();
  const before = await openPostgres(url, workspaceMigrations.filter(step => step.id < 867));
  try {
    const repository = postgresKnowledge(before);
    await publish(repository, index(file, "first", "ledger"));
    await before.pool.query("UPDATE knowledge_resources SET term_counts=NULL WHERE workspace_id='default'");
    await repository.begin({ ...file, id: "unpublished" });
  } finally { await before.close(); }

  const db = await openPostgres(url, workspaceMigrations);
  t.after(async () => { try { await db.close(); } finally { await server.stop(); } });
  const repository = postgresKnowledge(db);
  const candidates = async (module?: string) => (await repository.lexicalResources!({
    workspace: "default", words: ["absent"], module, limit: 10,
  })).map(hit => hit.resource.id);
  assert.deepEqual(await candidates(), ["f"]);
  assert.deepEqual(await candidates("drive"), ["f"]);
  assert.deepEqual(await candidates("chat"), []);
  await publish(repository, index(file, "second", "ledger"));
  assert.deepEqual(await candidates(), []);
  assert.deepEqual((await repository.lexicalResources!({ workspace: "default", words: ["ledger"], limit: 10 })).map(hit => hit.resource.id), ["f"]);
});

test("postgres: locale-independent lexical indexing matches Chinese terms, special tokens and backfills pre-440 rows", async t => {
  const pg = await startTestPostgres();
  const url = await pg.database();
  // Simulate an existing database upgraded from before migration 440, then apply migration 440.
  const before440 = workspaceMigrations.filter(step => step.id < 440);
  const legacyDb = await openPostgres(url, before440);
  t.after(async () => { await legacyDb.close().catch(() => {}); await pg.stop(); });
  const legacyRepo = postgresKnowledge(legacyDb);
  const msg: ResourceRef = { workspace: "default", type: "chat.message", id: "cjk-1" };
  const special: ResourceRef = { workspace: "default", type: "chat.message", id: "special-1" };
  await publish(legacyRepo, { ...index(msg, "p-cjk", "renewalterms for the contract 契約 更新", [1, 0, 0], []), module: "chat" });
  // Simulate a database locale where to_tsvector('simple', ...) dropped CJK terms before migration 440.
  await legacyDb.pool.query("UPDATE knowledge_lexical_groups SET terms = to_tsvector('simple', 'renewalterms for the contract') WHERE workspace_id = 'default'");
  await legacyDb.close();

  const db = await openPostgres(url, workspaceMigrations);
  t.after(() => db.close());
  const repository = postgresKnowledge(db);

  // Migration 440 backfilled the existing lexical group and source terms without relying on to_tsvector('simple', ...).
  assert.deepEqual((await repository.search({ workspace: "default", words: ["更新"], limit: 10 })).map(hit => hit.passage.id), ["p-cjk"]);
  // Orthogonal query vector (cosine similarity 0) proves hybrid rankedPassages matched via knowledge_words_vector.
  assert.deepEqual((await repository.search({ workspace: "default", words: ["契約"], vector: vector([0, 0, 1]), limit: 10 })).map(hit => hit.passage.id), ["p-cjk"]);
  assert.deepEqual((await repository.lexicalResources!({ workspace: "default", words: ["更新"], module: "chat", limit: 10 })).map(r => r.resource.id), ["cjk-1"]);

  // New publications keep CJK terms, punctuation/escapes and case normalization across lexical, hybrid and source-term paths.
  await publish(repository, { ...index(special, "p-special", "合同 条款 a'b c\\d x&y|z!w(q):1", [0, 1, 0], []), module: "chat" });
  for (const term of ["合同", "条款", "a'b", "c\\d", "x&y|z!w(q):1"]) {
    assert.deepEqual((await repository.search({ workspace: "default", words: [term], limit: 10 })).map(hit => hit.passage.id), ["p-special"], term);
    assert.deepEqual((await repository.search({ workspace: "default", words: [term], vector: vector([0, 0, 1]), limit: 10 })).map(hit => hit.passage.id), ["p-special"], "hybrid " + term);
    assert.deepEqual((await repository.lexicalResources!({ workspace: "default", words: [term], module: "chat", limit: 10 })).map(r => r.resource.id), ["special-1"], "source " + term);
  }
  assert.deepEqual(await repository.search({ workspace: "default", words: ["", "   "], limit: 10 }), []);
});
