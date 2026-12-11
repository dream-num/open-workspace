import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { accountsServer } from "../apps/api/src/testing.ts";
import { createSearchEngine, type SearchDocument } from "../engines/search/index.ts";
import { fileRef } from "../platform/core/src/files.ts";
import { resourceKey } from "../platform/database/src/knowledge.ts";
import { filesAccess } from "../modules/drive/server/access.ts";
import { drivePassages } from "../modules/drive/server/knowledge.ts";
import { officePassages } from "../modules/office/server/knowledge.ts";
import { indexWords, passageId } from "../modules/knowledge/server/service.ts";
import { passageSources } from "../modules/knowledge/server/sources.ts";

// SRC-004 / KNO-050. Keep all readable documents in Drive and SQLite. Generate the private
// background directly in the index so the benchmark fits on a developer's machine. The full
// PostgreSQL source-corpus benchmark remains scripts/knowledge-reference.mjs.
const workspace = "default";
const p95 = (values: number[]) => Number(values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1].toFixed(2));
const target = Number(process.env.KNO_PASSAGES ?? 10_000_000);

test("KNO-050: selective access to a frequent keyword with live Drive checks", async t => {
  assert.ok(Number.isSafeInteger(target) && target >= 100_000);
  const site = await accountsServer(t, { WORKSPACE_MODULES: "organization,authorization,files,drive,office,exchange,knowledge" });
  const reader = await site.person("reader", "owner", workspace, 3_600_000);
  const engine = createSearchEngine({ directory: join(site.data, "search-index") });
  assert.ok(engine, "Build or fetch the native engine first.");
  const { files, knowledge } = site.database;
  const { port } = passageSources();
  port.registerProjection(["doc"], officePassages);
  const source = drivePassages(files, filesAccess(files, undefined), port);
  const terms = ["renewal", "shipment", "agreement", "inventory", "vendor"];
  const documents: SearchDocument[] = [];
  const accessible = Math.max(100, Math.floor(target / 1000));
  const start = performance.now();
  try {
    for (let n = 0; documents.length < accessible; n++) {
      const id = "agreement-" + n;
      const resource = fileRef(workspace, id);
      await files.put(workspace, "reader", { id, kind: "doc", name: "Contract " + n, parentId: null, createdAt: 1, modifiedAt: 1 });
      const dataStream = Array.from({ length: 99 }, (_, i) => terms.join(" ") + " item " + i).join("\r") + "\r\n";
      await files.putContent(workspace, id, { kind: "snapshot", body: JSON.stringify({ id, locale: "enUS", body: { dataStream } }) });
      const snapshot = await source.read(resource);
      assert.ok(snapshot);
      const { revision, updatedAt, places } = snapshot;
      const passages = snapshot.passages.map(({ key, ...entry }) => ({
        passage: { ...entry, resource, id: passageId(resource, key), revision, updatedAt }, words: indexWords(entry.text, entry.language),
      }));
      await knowledge.replace(resource, await knowledge.begin(resource), { resource, module: "drive", revision, updatedAt, places, passages });
      for (const { passage, words } of passages) documents.push({ pid: passage.id, resource: resourceKey(resource), revision,
        module: "drive", type: resource.type, field: "body", places: [], updatedAt, words: words.join(" "),
        aclTokens: ["user:reader"], labels: [], version: 1 });
    }
    const initial = { version: 0, key: "" };
    const checkpoint = (await knowledge.searchChanges(workspace, initial, documents.length)).at(-1)!;
    await engine.applyBatch(workspace, { documents, resources: [], checkpoint });
    await knowledge.saveSearchCheckpoint(workspace, "local:tantivy:v1", initial, checkpoint);
    const visible = documents.length;
    let total = visible;
    for (const count of [...new Set([Math.min(target, 300_000), target])]) {
      while (total < count) {
        const batch = Array.from({ length: Math.min(20_000, count - total) }, (_, i) => {
          const ordinal = total + i;
          return { ...documents[1], pid: createHash("sha256").update(String(ordinal)).digest("hex"),
            resource: "private-" + Math.floor(ordinal / 100), aclTokens: ["user:private-" + (ordinal % 300)] };
        });
        await engine.applyBatch(workspace, { documents: batch, resources: [], previous: checkpoint, checkpoint });
        total += batch.length;
        if (total % 1_000_000 === 0) t.diagnostic("Indexed " + total);
      }
      const stats = await engine.stats(workspace);
      assert.equal(stats.docs, count);
      const status = await site.capability("knowledge.searchbackend.status", {}, reader);
      assert.equal(status.body.local?.state, "active");
      assert.equal(status.body.local.docs, count);
      const native: number[] = [], api: number[] = [];
      for (let i = 0; i < 50; i++) {
        const query = terms[i % terms.length];
        const a = performance.now();
        const hits = await engine.search(workspace, [query], { aclTokens: ["user:reader", "org:default", "public:any"] }, 50);
        native.push(performance.now() - a);
        assert.equal(hits.length, 50);
        const b = performance.now();
        const page = await site.capability("knowledge.search", { query, ranking: "keyword", limit: 50 }, reader);
        api.push(performance.now() - b);
        assert.equal(page.status, 200);
        assert.deepEqual(page.body.passages.map((p: { id: string }) => p.id), hits.map(hit => hit.pid));
      }
      console.log(JSON.stringify({ count, visible, seconds: Math.round((performance.now() - start) / 1000),
        nativeP95Ms: p95(native), authorizedApiP95Ms: p95(api), peakRssKiB: process.resourceUsage().maxRSS, diskBytes: stats.diskBytes }));
    }
  } finally { await engine.close(); }
});
