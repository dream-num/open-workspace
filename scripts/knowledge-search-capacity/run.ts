import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { statfs } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createSearchEngine, type SearchDocument, type SearchEngine } from "../../engines/search/index.ts";
import type { KnowledgeSearchPage } from "../../platform/core/src/knowledge.ts";
import { fixture, mail, products, workspace, type Product } from "./fixture.ts";

// KNO-050 / SRC-002a. Only the readable sample goes through the product stores.
// Background passages exercise the same native index but are private to unrelated principals.
// Mail remains a live provider. No mailbox contents go into the index.
const target = Number(process.env.KNO_PASSAGES ?? 50_000_000);
const samples = Number(process.env.KNO_SAMPLES ?? 32);
const log = (event: string, data: object) => console.log(JSON.stringify({ event, ...data }));
const round = (value: number) => Number(value.toFixed(2));
const terms = (p: Product) => ({ common: p.common, rare: p.rare, miss: "nonexistentterm" });

const group = "group:capacity";

// Each generated passage of a given product has the same number of words. All
// matches for one query therefore tie on score. Retain only the first 20 IDs
// in the engine's ascending tie-break order as an independent result oracle.
function broadSample() {
  const ids: Record<string, string[]> = { common: [], rare: [], miss: [] };
  const matches = { common: 0, rare: 0, miss: 0 };
  return { ids, matches, visible: 0 };
}

async function background(engine: SearchEngine, directory: string, readable: number) {
  const checkpoint = await engine.checkpoint(workspace);
  assert.ok(checkpoint);
  const started = performance.now();
  const counts = Object.fromEntries(products.map(p => [p.product, 0]));
  const broad = Object.fromEntries(products.map(p => [p.product, broadSample()]));
  const size = target - readable;
  for (let offset = 0; offset < size; offset += 50_000) {
    const documents: SearchDocument[] = [];
    const end = Math.min(size, offset + 50_000);
    for (let i = offset; i < end; i++) {
      const p = products[i % products.length];
      const n = counts[p.product]++;
      const pid = createHash("sha256").update("private-" + i).digest("hex");
      const term = n % 10_000 === 0 ? p.rare : n % 4 === 0 ? p.common : "regional";
      const aclTokens = ["user:private-" + (n % 997)];
      // Seven is coprime with both term periods, so the group sees about a seventh of each.
      if (n % 7 === 0) {
        aclTokens.push(group);
        const sample = broad[p.product];
        sample.visible++;
        if (term === p.common || term === p.rare) {
          const key = term === p.common ? "common" : "rare";
          sample.matches[key]++;
          const ids = sample.ids[key];
          if (ids.length < 20 || pid < ids[19]) {
            ids.push(pid);
            ids.sort();
            if (ids.length > 20) ids.pop();
          }
        }
      }
      documents.push({
        pid, module: p.module, type: p.type, resource: p.product + "-" + n, revision: "1", version: 1,
        words: term + " " + p.text + " account" + (n % 100_003), field: "body", updatedAt: 1_800_000_000_000 + n,
        aclTokens, labels: [], places: [],
      });
    }
    await engine.applyBatch(workspace, { resources: [], documents, checkpoint, previous: checkpoint });
    if (end % 1_000_000 === 0 || end === size) {
      const stats = await engine.stats(workspace);
      assert.equal(stats.docs, end + readable);
      const { bavail, bsize } = await statfs(directory);
      const freeBytes = bavail * bsize;
      log("index", { ...stats, freeBytes, seconds: round((performance.now() - started) / 1000) });
      assert.ok(freeBytes > 4 * 1024 ** 3, "Reserve disk for segment merges and the database.");
    }
  }
  log("corpus", { target, productStorePassages: readable, privateIndexOnly: counts });
  for (const [product, { visible, matches }] of Object.entries(broad)) log("group", { product, visible, matches });
  return broad;
}

type Reads = Awaited<ReturnType<typeof fixture>>["reads"];
async function measure(read: () => Promise<string[]>, expected: string[], concurrency: number, info: object, reads?: Reads) {
  assert.deepEqual(await read(), expected);
  const before = reads?.();
  const durations: number[] = [];
  const start = performance.now();
  let sent = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (sent++ < samples) {
      const at = performance.now();
      const page = await read();
      durations.push(performance.now() - at);
      assert.deepEqual(page, expected);
    }
  }));
  const elapsed = performance.now() - start;
  assert.equal(durations.length, samples);
  durations.sort((a, b) => a - b);
  log("cell", { ...info, concurrency, samples, hits: expected.length,
    ...(reads && before && { threadReadsPerPage: (reads().threadReads - before.threadReads) / samples,
      detailBatchesPerPage: (reads().detailReads - before.detailReads) / samples }),
    p95Ms: round(durations[Math.ceil(samples * 0.95) - 1]), qps: round(1000 * samples / elapsed) });
}

test("KNO-050: compare product searches with a mixed private index", async t => {
  assert.ok(Number.isSafeInteger(target) && target >= 10_000 && target <= 50_000_000);
  assert.ok(Number.isSafeInteger(samples) && samples >= 8 && samples <= 1000);
  const { api, ada, bob, mailReader, reads, ok, grant, tokens, store } = await fixture(t);
  const directory = join(api.data, "search-index");
  const engine = createSearchEngine({ directory, writerHeapBytes: 128 * 1024 * 1024 });
  assert.ok(engine, "Build the native search engine first.");
  t.after(() => engine.close());
  const address = await api.server.app.listen({ host: "127.0.0.1", port: 0 });
  const http = async (p: Product, query: string, who = p === mail ? mailReader : ada) => {
    const response = await fetch(address + "/workspace-api/capabilities/knowledge.search", { method: "POST",
      headers: { ...who, "content-type": "application/json" },
      body: JSON.stringify({ query, module: p.module, type: p.type, ranking: "keyword", limit: 20 }) });
    assert.equal(response.status, 200);
    const page = await response.json() as KnowledgeSearchPage;
    assert.ok(!page.unavailableModules?.length);
    return page.passages.map(hit => {
      assert.equal(hit.resource.type, p.type);
      assert.equal(hit.id.startsWith("source."), p === mail);
      return hit.id;
    }).sort();
  };
  const status = async () => (await ok("knowledge.searchbackend.status", {})).local;
  const cases = [...products, mail].flatMap(p => Object.entries(terms(p)).map(([term, query]) => ({ p, term, query })));
  const baseline = new Map<string, string[]>();
  const key = (p: Product, term: string) => p.product + "/" + term;
  const sql = t.mock.method(store, "search");
  const hydration = t.mock.method(store, "searchPassages");
  await t.waitFor(async () => {
    sql.mock.resetCalls();
    const initial = await engine.checkpoint(workspace);
    assert.equal((await status()).state, "active");
    for (const { p, term, query } of cases) {
      const hits = await http(p, query);
      if (term === "miss") assert.deepEqual(hits, []);
      else assert.ok(hits.length > 0, key(p, term));
      baseline.set(key(p, term), hits);
    }
    assert.equal((await status()).state, "active");
    assert.deepEqual(await engine.checkpoint(workspace), initial, "Wait for all product events to settle");
    assert.equal(sql.mock.callCount(), 0, "Wait for all baseline searches to use the index");
  }, { timeout: 120_000 });
  hydration.mock.resetCalls();
  const readable = (await status()).docs;
  const broad = await background(engine, directory, readable);
  assert.equal((await status()).docs, target);
  for (const { p, term, query } of cases) {
    const expected = baseline.get(key(p, term))!;
    const native = async () => (await engine.search(workspace, [query], { modules: [p.module], types: [p.type],
      aclTokens: tokens.allow, blockedLabels: tokens.blockedLabels }, 20)).map(hit => hit.pid).sort();
    const groupSearch = async () => (await engine.search(workspace, [query], { modules: [p.module], types: [p.type],
      aclTokens: [group] }, 20)).map(hit => hit.pid);
    const info = { product: p.product, term };
    for (const concurrency of [1, 4, 8]) {
      if (p !== mail) {
        await measure(native, expected, concurrency, { ...info, path: "native" });
        await measure(groupSearch, broad[p.product].ids[term], concurrency, { ...info, path: "native-group" });
      }
      await measure(() => http(p, query), expected, concurrency, { ...info, path: p === mail ? "live-http" : "http" },
        p === mail ? reads : undefined);
      if (sql.mock.callCount()) log("fallback", { ...info, concurrency, status: await status(),
        hydration: hydration.mock.callCount(), calls: sql.mock.callCount(), checkpoint: await engine.checkpoint(workspace) });
      assert.equal(sql.mock.callCount(), 0, "Unexpected database ranking fallback");
      if (p !== mail && expected.length) assert.ok(hydration.mock.callCount() >= samples, "Expected indexed candidate hydration");
      hydration.mock.resetCalls();
    }
  }
  const office = products.find(p => p.product === "office")!;
  const [shared] = await http(office, office.rare, bob);
  assert.ok(shared);
  await ok("drive.access.revoke", grant);
  assert.deepEqual(await http(office, office.rare, bob), []);
  assert.equal((await api.capability("knowledge.passage.get", { id: shared }, bob)).status, 404);
  assert.deepEqual(await http(office, office.rare), [shared]);
  assert.ok(reads().detailReads > 0, "Mail search must read the original messages from the live provider.");
  assert.equal(reads().threadReads, 0, "Native search must not expand entire conversations.");
  assert.deepEqual(await http(mail, mail.rare, bob), []);
  const [letter] = baseline.get(key(mail, "rare"))!;
  assert.equal((await api.capability("knowledge.passage.get", { id: letter }, bob)).status, 404);
  log("complete", { target, indexedProducts: products.length, liveProducts: 1, revocationVerified: true, peakRssKiB: process.resourceUsage().maxRSS });
});
