import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { SearchEngine } from "@open-workspace/engine-search";
import type { KnowledgeRepository, SearchCheckpoint } from "./repository.ts";
import { tantivy } from "./tantivy.ts";

test("SRC-007 retries one failed publication without another read and yields on persistent failure", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const saved = new Map<string, SearchCheckpoint>();
  const attempts: string[] = [];
  const store: Partial<KnowledgeRepository> = {
    async searchCheckpoint(id) { return saved.get(id) ?? { version: 0, key: "" }; },
    async searchChanges(_id, cursor) { return cursor.version ? [] : [{ version: 1, key: "file" }]; },
    async searchExport() { return []; },
    async saveSearchCheckpoint(id, _target, _previous, cursor) { saved.set(id, cursor); },
    async searchLag() { return 0; },
  };
  const engine: Partial<SearchEngine> = {
    async checkpoint(id) { return saved.get(id); },
    async applyBatch(id) {
      attempts.push(id);
      if (id === "busy" || attempts.length === 1) throw new Error("writer unavailable");
    },
    async stats() { return { docs: 0, diskBytes: 1, segments: 1 }; },
    async close() {},
  };
  const local = tantivy(store as KnowledgeRepository, engine as SearchEngine, undefined);
  t.after(() => local.close());
  async function advance(ms: number) {
    t.mock.timers.tick(ms);
    await setImmediate();
  }

  await local.schedule("temporary");
  await local.schedule("busy");
  await advance(200);
  await advance(0);
  assert.deepEqual(attempts, ["temporary", "busy"]);
  assert.equal(saved.size, 0);
  await advance(200);
  assert.deepEqual(saved.get("temporary"), { version: 1, key: "file" });
  await advance(200);
  await advance(0);
  await advance(1000);
  assert.deepEqual(attempts, ["temporary", "busy", "temporary", "busy"]);
  assert.equal(saved.has("busy"), false);
});

test("SRC-007 a failed SQL acknowledgement cannot turn a retry into repeated native rebuilds", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const start = { version: 0, key: "" }, page = { version: 1, key: "file" };
  let disk: SearchCheckpoint | undefined;
  let saves = 0, drops = 0;
  const store: Partial<KnowledgeRepository> = {
    async searchCheckpoint() { return start; },
    async searchChanges() { return [page]; },
    async searchExport() { return []; },
    async saveSearchCheckpoint() { saves++; throw new Error("database unavailable"); },
    async resetSearchCheckpoint() {},
  };
  const engine: Partial<SearchEngine> = {
    async checkpoint() { return disk; },
    async applyBatch(_id, batch) { disk = batch.checkpoint; },
    async dropWorkspace() { drops++; disk = undefined; },
    async close() {},
  };
  const local = tantivy(store as KnowledgeRepository, engine as SearchEngine, undefined);
  t.after(() => local.close());
  await local.schedule("temporary");
  for (let step = 0; step < 8; step++) {
    t.mock.timers.tick(200);
    await setImmediate();
  }
  assert.equal(saves, 1);
  assert.equal(drops, 0);
  assert.deepEqual(disk, page);
  assert.equal(local.summary().state, "fallback_database");
});
