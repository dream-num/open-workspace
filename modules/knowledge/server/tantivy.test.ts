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
