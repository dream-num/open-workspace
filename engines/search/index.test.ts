import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { createChatSearchIndex, createSearchEngine, isSearchCorruption, type SearchDocument } from "./index.ts";

// A cached or installed binding must never hide a broken build in the native matrix.
const required = process.env.WORKSPACE_TEST_REQUIRE_SEARCH === "1";
if (required) assert.equal(typeof createRequire(import.meta.url)("./search.node").createIndex, "function");
const probe = createSearchEngine({ directory: tmpdir() });
const test = probe || required || process.env.npm_lifecycle_event === "test:engines" ? nodeTest : nodeTest.skip;
await probe?.close();

nodeTest("Chat commits literal candidates and the provider cursor together across restarts", async t => {
  const directory = await mkdtemp(join(tmpdir(), "ows-chat-search-"));
  let index = createChatSearchIndex(directory);
  t.after(async () => {
    await index?.close();
    await rm(directory, { recursive: true, force: true });
  });
  if (!index && !required && process.env.npm_lifecycle_event !== "test:engines") return t.skip("Chat search binding unavailable");
  assert.ok(index);
  assert.equal(await index.checkpoint(), 0);
  await index.append([
    { room: "a", eventId: "a1", seq: 1, searchText: "caption 20% off" },
    { room: "a", eventId: "a2", seq: 2, searchText: "text 20% off" },
    { room: "b", eventId: "b3", seq: 3, searchText: "text 20% off" },
  ]);
  await index.commit(3);
  await index.append([{ room: "a", eventId: "pending", seq: 4, searchText: "20% off" }]);
  await index.close();
  index = createChatSearchIndex(directory);
  assert.ok(index);
  assert.equal(await index.checkpoint(), 3);
  assert.deepEqual(await index.search(["a"], ["20%", "off"], undefined, 2), [
    { room: "a", eventId: "a2", seq: 2 }, { room: "a", eventId: "a1", seq: 1 },
  ]);
  await index.remove(["a1"]);
  await index.commit(4);
  assert.equal(await index.checkpoint(), 4);
  assert.deepEqual(await index.search(["a"], ["20%"], 2, 2), []);
});

const workspace = "../workspace:one";
const cursor = (version: number) => ({ version, key: version ? "drive:file:" + version : "" });
const doc = (pid: string, data: Partial<SearchDocument> = {}): SearchDocument => ({
  pid, resource: "resource-" + pid, revision: "r1", version: 1,
  words: "planning meeting", module: "drive", type: "drive.file", field: "body",
  places: ["folder", "drive"], persons: ["author"], updatedAt: 100,
  aclTokens: ["user:alice"], labels: [], entityIds: ["project"], entityTypes: ["org.project"],
  ...data,
});

async function fixture(t: TestContext, maxOpenWriters = 8) {
  const directory = await mkdtemp(join(tmpdir(), "ows-search-"));
  const open = () => {
    const engine = createSearchEngine({ directory, maxOpenWriters });
    assert.ok(engine, "Build or install the search binding before testing native engines.");
    return engine;
  };
  const engine = open();
  t.after(async () => {
    await engine.close();
    await rm(directory, { recursive: true, force: true });
  });
  const path = join(directory, "v1", createHash("sha256").update(workspace).digest("hex"));
  return { engine, open, path };
}

test("SRC-003 indexes segmented words verbatim and ranks only permitted terms", async t => {
  const { engine } = await fixture(t);
  const words = ["计划", "会議", "문서", "قرار", "résumé", "sum(a1)", "x+y"];
  await engine.upsertBatch(workspace, [
    doc("a", { words: words.join(" ") }),
    doc("b", { words: words.join(" "), labels: ["restricted"] }),
    doc("c", { words: words.join(" "), aclTokens: ["group:editors"] }),
    doc("d", { words: words.join(" "), field: "formula" }),
  ]);
  await engine.commit(workspace);
  for (const word of words) {
    const hits = await engine.search(workspace, [word], { aclTokens: ["user:alice"], blockedLabels: ["restricted"] }, 5);
    assert.deepEqual(hits.map(hit => hit.pid), ["a"]);
    assert.deepEqual(hits[0].entityIds, ["project"]);
    assert.equal(hits[0].revision, "r1");
  }
  assert.deepEqual(await engine.search(workspace, words, { aclTokens: [] }, 5), []);
  assert.deepEqual(await engine.search("other", words, {}, 5), []);
  assert.deepEqual((await engine.search(workspace, words, { field: "formula" }, 5)).map(hit => hit.pid), ["d"]);
  const filters = {
    modules: ["drive"], types: ["drive.file"], places: ["drive"], persons: ["author"],
    updatedFrom: 100, updatedTo: 101, entityTypes: ["org.project"], entityIds: ["project"],
    aclTokens: ["group:editors", "user:nobody"],
  };
  assert.deepEqual((await engine.search(workspace, [], filters, 5)).map(hit => hit.pid), ["c"]);
  for (const mismatch of [{ modules: ["chat"] }, { types: ["chat.message"] }, { places: ["elsewhere"] },
    { field: "title" }, { persons: ["reader"] }, { updatedTo: 100 }, { updatedFrom: 101 },
    { entityIds: ["unknown"] }, { entityTypes: ["Policy"] }]) {
    assert.deepEqual(await engine.search(workspace, words, { ...filters, ...mismatch }, 5), []);
  }
});

test("SRC-002 orders ties by passage id across segments and retains published revisions", async t => {
  const { engine } = await fixture(t);
  for (const ids of [["d", "a", "f"], ["b", "c", "e"]]) {
    await engine.upsertBatch(workspace, ids.map(id => doc(id, { version: 2 })));
    await engine.commit(workspace);
  }
  await engine.upsertBatch(workspace, [doc("a", { words: "outdated" }), doc("z", { words: "planning planning planning" })]);
  await engine.commit(workspace);
  const all = await engine.search(workspace, ["planning"], {}, 20);
  assert.deepEqual(all.map(hit => hit.pid), ["z", "a", "b", "c", "d", "e", "f"]);
  const first = await engine.search(workspace, ["planning"], {}, 3);
  const next = await engine.search(workspace, ["planning"], {}, 3, first.at(-1));
  const last = await engine.search(workspace, ["planning"], {}, 3, next.at(-1));
  assert.deepEqual([...first, ...next, ...last], all);
  assert.deepEqual(await engine.search(workspace, ["planning"], {}, 3, last.at(-1)), []);
});

test("SRC-006 and SRC-007 publish ACL-only changes with the checkpoint across independent handles", async t => {
  const { engine, open } = await fixture(t);
  const other = open();
  try {
    assert.equal(await other.checkpoint(workspace), undefined);
    await engine.applyBatch(workspace, {
      documents: [doc("p"), doc("q")], resources: ["resource-p", "resource-q"],
      previous: cursor(0), checkpoint: cursor(1),
    });
    assert.deepEqual(await other.checkpoint(workspace), cursor(1));
    await engine.applyBatch(workspace, {
      documents: [], resources: [], previous: cursor(1), checkpoint: cursor(2),
      acls: [{ resource: "resource-p", aclTokens: ["user:bob"], labels: ["sensitive"] }],
    });
    const hits = await other.search(workspace, ["planning"], { aclTokens: ["user:bob"] }, 5);
    assert.deepEqual(hits.map(hit => hit.pid), ["p"]);
    assert.deepEqual(await other.search(workspace, ["planning"], { aclTokens: ["user:bob"], blockedLabels: ["sensitive"] }, 5), []);
    assert.deepEqual((await other.search(workspace, ["meeting"], { aclTokens: ["user:alice"] }, 5)).map(hit => hit.pid), ["q"]);
    assert.deepEqual(await other.checkpoint(workspace), cursor(2));
    await assert.rejects(other.applyBatch(workspace, {
      documents: [], resources: ["resource-p"], previous: cursor(1), checkpoint: cursor(3),
    }), /checkpoint changed/);
    const stats = await other.stats(workspace);
    assert.equal(stats.docs, 2);
    assert.ok(stats.diskBytes > 0 && stats.segments > 0);
    assert.deepEqual(stats.checkpoint, cursor(2));
  } finally {
    await other.close();
  }
});

test("SRC-007 respects database page order only from the exact published checkpoint", async t => {
  const { engine } = await fixture(t);
  // PostgreSQL en_US.utf8 sorts the numeric suffix before the hyphen in this pair.
  const first = { version: 1, key: "u28084-1" };
  const second = { version: 1, key: "u28-1" };
  const empty = { documents: [], resources: [] };
  await engine.applyBatch(workspace, { ...empty, previous: cursor(0), checkpoint: first });
  await assert.rejects(engine.commit(workspace, second), /moved backwards/);
  await assert.rejects(engine.applyBatch(workspace, { ...empty, checkpoint: second }), /checkpoint changed/);
  await engine.applyBatch(workspace, { ...empty, previous: first, checkpoint: second });
  await assert.rejects(engine.applyBatch(workspace, { ...empty, previous: first, checkpoint: cursor(2) }), /checkpoint changed/);
  await assert.rejects(engine.applyBatch(workspace, { ...empty, previous: second, checkpoint: cursor(0) }), /checkpoint changed/);
  assert.deepEqual(await engine.checkpoint(workspace), second);
});

test("SRC-008 physically replaces the affected segment and drops only the chosen workspace", async t => {
  const { engine, path } = await fixture(t);
  await engine.upsertBatch(workspace, [doc("erase", { words: "private" }), doc("keep")]);
  await engine.commit(workspace, cursor(1));
  const terms = (await readdir(path)).filter(file => file.endsWith(".term"));
  assert.ok(terms.length > 0);
  await engine.deleteByPids(workspace, ["erase"]);
  await engine.commit(workspace);
  const remaining = await readdir(path);
  assert.ok(terms.every(name => !remaining.includes(name)), "Deleted terms must leave the old segment.");
  assert.deepEqual(await engine.search(workspace, ["private"], {}, 1), []);
  assert.equal((await engine.stats(workspace)).docs, 1);
  assert.deepEqual(await engine.checkpoint(workspace), cursor(1));
  await engine.deleteByResources(workspace, ["resource-keep"]);
  await engine.commit(workspace);
  assert.equal((await engine.stats(workspace)).docs, 0);
  await engine.upsertBatch("other", [doc("other")]);
  await engine.commit("other");
  await engine.dropWorkspace(workspace);
  assert.equal(await engine.checkpoint(workspace), undefined);
  assert.equal((await engine.stats("other")).docs, 1);
});

test("SRC-007 distinguishes a busy writer from corruption and reopens after a rebuild", async t => {
  const { engine, open, path } = await fixture(t, 1);
  const other = open();
  try {
    await engine.upsertBatch(workspace, [doc("old")]);
    await assert.rejects(other.dropWorkspace(workspace), error => !isSearchCorruption(error));
    await engine.upsertBatch("another", [doc("next")]);
    assert.equal((await other.stats(workspace)).docs, 1, "Eviction must commit staged changes.");
    await writeFile(join(path, "meta.json"), "invalid");
    await assert.rejects(other.checkpoint(workspace), isSearchCorruption);
    await other.dropWorkspace(workspace);
    await other.applyBatch(workspace, { documents: [doc("new")], resources: ["resource-new"], checkpoint: cursor(2) });
    assert.deepEqual(await engine.checkpoint(workspace), cursor(2));
    assert.deepEqual((await engine.search(workspace, ["meeting"], {}, 1)).map(hit => hit.pid), ["new"]);
  } finally {
    await other.close();
  }
});

test("SRC-006 an ACL refresh never revives a staged deletion or overwrites newer content", async t => {
  const { engine } = await fixture(t);
  await engine.upsertBatch(workspace, [doc("old"), doc("deleted"), doc("partial"), doc("keep", { resource: "resource-partial" })]);
  await engine.commit(workspace);
  await engine.deleteByResources(workspace, ["resource-deleted"]);
  await engine.deleteByPids(workspace, ["partial"]);
  await engine.upsertBatch(workspace, [doc("old", { words: "current", version: 2 }), doc("new", { words: "current" })]);
  for (const id of ["old", "new", "deleted", "partial", "absent"]) {
    await engine.updateResourceAcl(workspace, "resource-" + id, ["user:bob"], []);
  }
  await engine.commit(workspace);
  const filter = { aclTokens: ["user:bob"] };
  assert.deepEqual((await engine.search(workspace, ["current"], filter, 10)).map(hit => hit.pid), ["new", "old"]);
  assert.deepEqual((await engine.search(workspace, ["planning"], filter, 10)).map(hit => hit.pid), ["keep"]);
  assert.equal((await engine.stats(workspace)).docs, 3);
});

test("SRC-008 a purge removes every dirty segment while a second reader holds the previous commit", async t => {
  const { engine, open, path } = await fixture(t);
  const other = open();
  try {
    for (let i = 0; i < 3; i++) {
      await engine.applyBatch(workspace, {
        documents: [doc("erase" + i, { words: "private" }), doc("keep" + i)], resources: [],
        previous: cursor(i), checkpoint: cursor(i + 1),
      });
    }
    assert.equal((await other.search(workspace, ["private"], {}, 5)).length, 3);
    const old = (await readdir(path)).filter(file => file.endsWith(".term"));
    assert.ok(old.length > 1);
    await engine.applyBatch(workspace, {
      resources: ["resource-erase0", "resource-erase1", "resource-erase2", "resource-keep2"],
      documents: [], previous: cursor(3), checkpoint: cursor(4), purge: true,
    });
    const current = await readdir(path);
    assert.ok(old.every(name => !current.includes(name)));
    assert.deepEqual(await other.search(workspace, ["private"], {}, 5), []);
    assert.deepEqual(await other.checkpoint(workspace), cursor(4));
    assert.equal((await other.stats(workspace)).docs, 2);
  } finally {
    await other.close();
  }
});

test("SRC-007 rejects a malformed segment footer even when commit metadata is intact", async t => {
  const { engine, path } = await fixture(t);
  await engine.applyBatch(workspace, { documents: [doc("p")], resources: [], checkpoint: cursor(1) });
  const terms = (await readdir(path)).find(name => name.endsWith(".term"));
  assert.ok(terms);
  await writeFile(join(path, terms), "truncated segment");
  await assert.rejects(engine.checkpoint(workspace), isSearchCorruption);
  await engine.dropWorkspace(workspace);
  assert.equal(await engine.checkpoint(workspace), undefined);
});

test("SRC-007 competing writers cannot both publish from the same checkpoint", async t => {
  const { engine, open } = await fixture(t);
  const other = open();
  try {
    const results = await Promise.allSettled([engine, other].map((writer, index) => writer.applyBatch(workspace, {
      resources: ["resource-p"], documents: [doc("p", { revision: "r" + index })],
      previous: cursor(0), checkpoint: cursor(index + 1),
    })));
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    const winner = results.findIndex(result => result.status === "fulfilled");
    const loser = results[1 - winner];
    assert.ok(loser.status === "rejected" && !isSearchCorruption(loser.reason));
    assert.deepEqual(await other.checkpoint(workspace), cursor(winner + 1));
    const hits = await engine.search(workspace, ["meeting"], {}, 2);
    assert.deepEqual(hits.map(hit => hit.revision), ["r" + winner]);
  } finally {
    await other.close();
  }
});
