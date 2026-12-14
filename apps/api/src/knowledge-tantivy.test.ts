import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { KnowledgeSearchPage, LocalSearchStatus } from "@open-workspace/core/knowledge";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { KNOWLEDGE_REPOSITORY, type KnowledgeRepository } from "@open-workspace/knowledge-server/repository";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { accountsServer } from "./testing.ts";

const binding = existsSync(new URL("../../../engines/search/search.node", import.meta.url));
const rebuild = "knowledge.search.rebuild";

async function fixture(t: TestContext, database: "sqlite" | "postgres", forceDatabase = false) {
  const pg = database === "postgres" ? await startTestPostgres() : undefined;
  // Observe the server's real ranking calls. A passing search alone could be the database fallback.
  let store!: KnowledgeRepository;
  const observer: ServerModule = {
    manifest: { id: "searchobserver", platform: PLATFORM_API, version: "1.0.0", requires: [KNOWLEDGE_REPOSITORY] },
    start(_host, services) { store = services.get(KNOWLEDGE_REPOSITORY); return {}; },
  };
  const api = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,files,drive,knowledge,searchobserver",
    WORKSPACE_METRICS: "127.0.0.1:0", WORKSPACE_METRICS_TOKEN: "search-test-scrape",
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    ...(forceDatabase && { WORKSPACE_SEARCH_ENGINE: "database" }),
    ...(pg && { WORKSPACE_DATABASE: database, WORKSPACE_DATABASE_URL: await pg.database() }),
  }, [...installed, observer]).finally(() => { if (pg) t.after(() => pg.stop()); });
  const owner = await api.person("ada", "owner"), member = await api.person("bob", "member");
  const sql = t.mock.method(store, "search");
  const ok = async (id: string, input: object, who = owner) => {
    const result = await api.capability(id, input, who);
    assert.equal(result.status, 200, id + " " + JSON.stringify(result.body));
    return result.body;
  };
  const search = (query: string, who = owner, cursor?: string) =>
    ok("knowledge.search", { query, ranking: "keyword", module: "drive", limit: 7, cursor }, who) as Promise<KnowledgeSearchPage>;
  async function status(): Promise<LocalSearchStatus> {
    return (await ok("knowledge.searchbackend.status", {})).local;
  }
  async function health() {
    const expected = await status();
    const ready = await api.call("GET", "/workspace-api/health/ready");
    assert.equal(ready.status, 200);
    assert.deepEqual(ready.body, { ready: true, search: expected });
    const metrics = (await api.server.notes()).map(note => /Metrics for Prometheus at (http:\S+\/metrics)\./.exec(note)?.[1]).find(Boolean);
    assert.ok(metrics);
    const response = await fetch(metrics, { headers: { authorization: "Bearer search-test-scrape" } });
    assert.equal(response.status, 200);
    const text = await response.text();
    for (const [measure, value] of Object.entries({ [expected.state]: 1, documents: expected.docs, lag: expected.lag, disk_bytes: expected.diskBytes })) {
      assert.ok(text.includes(`workspace_module_measure{module="knowledge",measure="search_${measure}"} ${value}\n`), measure);
    }
    return expected;
  }
  return { api, owner, member, sql, ok, search, status, health };
}

for (const database of ["sqlite", "postgres"] as const) {
  test(database + ": explicit database ranking keeps search ready without a native copy (SRC-010)", async t => {
    const { api, ok, owner, sql, health, search } = await fixture(t, database, true);
    const file = await ok("drive.folder.create", { name: "Cypress" });
    await t.waitFor(async () => assert.equal((await search("Cypress")).passages[0]?.resource.id, file.id), { timeout: 20_000 });
    assert.ok(sql.mock.callCount() > 0);
    assert.deepEqual(await health(), { state: "fallback_database", docs: 0, lag: 0, diskBytes: 0 });
    assert.equal((await api.capability(rebuild, {}, owner)).body.code, "not_enabled");
    assert.ok(!existsSync(join(api.data, "search-index")));
  });

  test(database + ": default Tantivy ranking, live access, repeated rebuild and recovery (SRC-003, SRC-006, SRC-007, SRC-010)",
    { skip: !binding && "Build the local search binding to exercise native ranking." }, async t => {
      const { api, owner, member, sql, ok, search, status, health } = await fixture(t, database);
      const ids: string[] = [];
      // Two batches must be scheduled even when the previous rebuild already processed the same versions.
      for (let i = 0; i < 130; i++) {
        ids.push((await ok("drive.folder.create", { name: "Jasperite 契約更新 合同条款 " + i })).id);
      }
      async function caughtUp(phase: string) {
        await t.waitFor(async () => {
          const local = await status();
          assert.equal(local.state, "active", phase + " " + JSON.stringify(local));
          assert.equal(local.lag, 0);
          assert.equal(local.docs, ids.length, phase + " " + JSON.stringify(local));
          assert.ok(local.diskBytes > 0);
        }, { timeout: 30_000 });
      }
      await caughtUp("initial synchronization");
      assert.equal((await health()).state, "active");
      async function allPages(query: string) {
        const before = sql.mock.callCount();
        const actual: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await search(query, owner, cursor);
          assert.ok(page.passages.length > 0 && page.passages.length <= 7);
          actual.push(...page.passages.map(passage => passage.resource.id));
          assert.ok(actual.length <= ids.length);
          cursor = page.nextCursor;
        } while (cursor);
        assert.deepEqual(actual.sort(), [...ids].sort());
        assert.equal(sql.mock.callCount(), before, "Tantivy must rank every page.");
      }
      for (const query of ["Jasperite", "更新", "合同"]) await allPages(query);
      assert.deepEqual((await search("Jasperite", member)).passages, []);
      const grant = { id: ids[0], subject: { kind: "user", id: "bob" } };
      await ok("drive.access.grant", { ...grant, role: "viewer" });
      const shared = (await search("Jasperite", member)).passages;
      assert.deepEqual(shared.map(hit => hit.resource.id), [grant.id], "The first search after a grant must include the newly shared file.");
      // Once the ACL update reaches Tantivy, the same result must come from the native ranking path.
      await t.waitFor(async () => {
        const before = sql.mock.callCount();
        const hits = (await search("Jasperite", member)).passages;
        assert.deepEqual(hits.map(hit => hit.resource.id), [grant.id]);
        assert.equal(sql.mock.callCount(), before);
      }, { timeout: 20_000 });
      await ok("drive.access.revoke", grant);
      assert.deepEqual((await search("Jasperite", member)).passages, []);
      assert.equal((await api.capability("knowledge.passage.get", { id: shared[0].id }, member)).status, 404);

      assert.equal((await api.capability(rebuild, {}, member)).status, 403);
      const tool = (who: typeof owner) => api.mcp("tools/call", { name: "knowledge_search_rebuild", arguments: {} }, who);
      assert.equal((await tool(member)).body.result.isError, true);
      for (const channel of ["http", "mcp"]) {
        if (channel === "http") assert.deepEqual(await ok(rebuild, {}), { queued: true });
        else {
          const result = (await tool(owner)).body.result;
          assert.notEqual(result.isError, true, JSON.stringify(result));
          assert.deepEqual(JSON.parse(result.content[0].text), { queued: true });
        }
        assert.equal((await search("Jasperite")).passages.length, 7);
        await caughtUp(channel + " rebuild");
        await allPages("Jasperite");
      }

      // Damage only this fixture's derived copy. A real search should use SQL and enqueue repair without an edit.
      const workspace = createHash("sha256").update("default").digest("hex");
      await writeFile(join(api.data, "search-index", "v1", workspace, "meta.json"), "invalid");
      const before = sql.mock.callCount();
      assert.equal((await search("Jasperite")).passages.length, 7);
      assert.ok(sql.mock.callCount() > before);
      await caughtUp("corruption recovery");
      await allPages("Jasperite");
      assert.deepEqual((await search("Jasperite", member)).passages, []);

      // A contributor can be erased without deleting someone else's current document.
      const hit = (await search("Jasperite")).passages[0];
      const { knowledge } = api.database;
      await knowledge.replace(hit.resource, await knowledge.begin(hit.resource), {
        module: "drive", resource: hit.resource, revision: hit.revision, places: [], updatedAt: hit.updatedAt,
        passages: [{ passage: { ...hit, people: ["bob", "carol"] }, words: ["jasperite"] }],
      });
      const byPerson = async (person: string) => (await ok("knowledge.search", { query: "Jasperite", person, ranking: "keyword" })).passages;
      assert.equal((await byPerson("bob"))[0]?.id, hit.id);
      await caughtUp("participant publication");
      const ranked = sql.mock.callCount();
      assert.equal((await byPerson("bob"))[0]?.id, hit.id);
      assert.equal(sql.mock.callCount(), ranked);
      await ok("knowledge.person.erase", { reason: "Remove personal attribution" }, member);
      assert.deepEqual(await byPerson("bob"), []);
      await caughtUp("personal erasure");
      const afterErase = sql.mock.callCount();
      assert.deepEqual(await byPerson("bob"), []);
      assert.equal((await byPerson("carol"))[0]?.id, hit.id);
      assert.equal(sql.mock.callCount(), afterErase);
    });
}
