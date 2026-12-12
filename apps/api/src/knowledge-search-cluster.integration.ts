import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { KnowledgeSearchBackend, KnowledgeSearchPage } from "@open-workspace/core/knowledge";
import { startSearchCluster } from "./testing-search-cluster.ts";

// Keyword continuations bind all three empty vector fields and the ranker ID into their signed payload.
// Inspect only cursors the API issues. The opaque signature is passed back unchanged.
const ranker = (id?: string) => createHash("sha256").update(JSON.stringify([null, null, null, ...(id ? [id] : [])])).digest("hex");
const sql = ranker(), tantivy = ranker("local:tantivy:v1");
function cursorModel(cursor: string): string {
  const [payload, signature] = cursor.split(".");
  assert.ok(signature);
  const { model } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  assert.equal(typeof model, "string");
  return model;
}

test("two API nodes rank locally, switch to OpenSearch and enforce grants through an outage and recovery", async t => {
  const { first, second, person, proxy } = await startSearchCluster(t, process.env.OPENSEARCH_TEST_URL ?? "http://127.0.0.1:9200");
  const owner = await person("ada", "owner", true), reader = await person("bob", "member");
  const nodes = [first, second];
  const settle = { timeout: 120_000, interval: 400 };
  async function ok<T>(node: typeof first, id: string, input: object, who = owner): Promise<T> {
    const response = await node.capability(id, input, who);
    assert.equal(response.status, 200, node.url + " " + id + " " + JSON.stringify(response.body));
    return response.body as T;
  }
  const term = "Jasperite";
  const search = (node: typeof first, who: typeof reader, limit: number, cursor?: string) =>
    ok<KnowledgeSearchPage>(node, "knowledge.search", { query: term, ranking: "keyword", type: "drive.file", limit, cursor }, who);
  const status = (node: typeof first) => ok<KnowledgeSearchBackend>(node, "knowledge.searchbackend.status", {});
  const subject = { kind: "user", id: "bob" };
  const grant = (node: typeof first, id: string) => ok(node, "drive.access.grant", { id, subject, role: "viewer" });
  async function visible(node: typeof first, ids: string[]) {
    const { passages, nextCursor } = await search(node, reader, 20);
    assert.deepEqual(passages.map(hit => hit.resource.id).sort(), [...ids].sort(), node.url);
    assert.equal(nextCursor, undefined);
    return passages;
  }
  async function rankedOn(node: typeof first, who: typeof reader, ids: string[], mode: "tantivy" | "opensearch") {
    const before = proxy.searches;
    const firstPage = await search(node, who, 1);
    assert.equal(firstPage.passages.length, 1);
    assert.ok(firstPage.nextCursor, node.url + " must issue a continuation for this fixture.");
    const model = cursorModel(firstPage.nextCursor);
    if (mode === "tantivy") {
      assert.equal(model, tantivy, node.url + " must rank from its local Tantivy copy.");
      assert.equal(proxy.searches, before, "No successful external search contributed this page.");
    } else {
      assert.notEqual(model, sql);
      assert.notEqual(model, tantivy);
      assert.ok(proxy.searches > before, node.url + " must obtain its page from the real OpenSearch service.");
    }
    const found = [firstPage.passages[0].resource.id];
    let cursor: string | undefined = firstPage.nextCursor;
    while (cursor) {
      const page = await search(node, who, 1, cursor);
      assert.equal(page.passages.length, 1);
      found.push(page.passages[0].resource.id);
      assert.ok(found.length <= ids.length, node.url + " returned extra pages.");
      cursor = page.nextCursor;
      if (cursor) assert.equal(cursorModel(cursor), model);
    }
    assert.deepEqual(found.sort(), [...ids].sort(), node.url + " must return every permitted source exactly once.");
  }

  const files: string[] = [];
  for (const name of ["Control one", "Control two", "Previous grant", "New grant", "Owner only"]) {
    files.push((await ok<{ id: string }>(first, "drive.folder.create", { name: term + " " + name })).id);
  }
  const [one, two, previous, added] = files;
  const initial = [one, two, previous], final = [one, two, added];
  for (const id of initial) await grant(first, id);
  async function synchronized(remote: boolean) {
    await t.waitFor(async () => {
      for (const node of nodes) {
        const state = await status(node);
        assert.equal(state.enabled, remote);
        if (remote) assert.equal(state.current, true);
        assert.equal(state.local?.state, "active", node.url);
        assert.equal(state.local.lag, 0);
        assert.ok(state.local.docs >= files.length && state.local.diskBytes > 0, node.url);
      }
    }, settle);
  }
  await synchronized(false);
  for (const node of nodes) {
    assert.equal((await status(node)).configured, false);
    await rankedOn(node, owner, files, "tantivy");
    await rankedOn(node, reader, initial, "tantivy");
  }
  t.diagnostic("Both nodes ranked all authorized pages with their local indexes before OpenSearch was configured.");

  const configure = (key: string, value: unknown) => ok(first, "admin.setting.change", { key, value, expectedVersion: 0 });
  await configure("knowledge.openSearchUrl", proxy.url);
  assert.deepEqual(await ok(first, "knowledge.searchbackend.test", {}), { ok: true, state: "ready" });
  proxy.online(false); // Hold the first synchronization after the real connection probe succeeds.
  await configure("knowledge.openSearchEnabled", true);
  for (const node of nodes) {
    await t.waitFor(async () => {
      const state = await status(node);
      assert.equal(state.configured, true);
      assert.equal(state.enabled, true);
      assert.equal(state.current, false);
    }, settle);
    await rankedOn(node, owner, files, "tantivy");
    await rankedOn(node, reader, initial, "tantivy");
  }
  t.diagnostic("OpenSearch was enabled and behind. Both nodes continued ranking locally.");
  proxy.online(true);
  for (const node of nodes) await visible(node, initial);
  await synchronized(true);
  for (const node of nodes) {
    await rankedOn(node, owner, files, "opensearch");
    await rankedOn(node, reader, initial, "opensearch");
  }
  t.diagnostic("Both nodes returned complete authorized pages from OpenSearch after its first synchronization.");

  proxy.online(false);
  const oldCitation = (await visible(first, initial)).find(hit => hit.resource.id === previous)!;
  for (const node of nodes) await rankedOn(node, reader, initial, "tantivy");
  await grant(first, added);
  await visible(second, [...initial, added]); // First read on the other node, before waiting for its writer.
  await ok(second, "drive.access.revoke", { id: previous, subject });
  await visible(first, final);
  for (const node of nodes) {
    assert.equal((await node.capability("knowledge.passage.get", { id: oldCitation.id }, reader)).status, 404);
    await visible(node, final);
  }
  await t.waitFor(async () => {
    for (const node of nodes) {
      const state = await status(node);
      assert.equal(state.current, false, "The disconnected external index cannot acknowledge the changed grants.");
      assert.equal(state.local?.state, "active");
      await rankedOn(node, reader, final, "tantivy");
    }
  }, settle);

  t.diagnostic("Both nodes ranked locally during the outage. Cross-node grants and revocations applied on the first read.");
  proxy.online(true);
  for (const node of nodes) await visible(node, final); // The first recovery reads must already honor the new grants.
  await synchronized(true);
  for (const node of nodes) {
    await rankedOn(node, reader, final, "opensearch");
    await rankedOn(node, owner, files, "opensearch");
    assert.equal((await node.capability("knowledge.passage.get", { id: oldCitation.id }, reader)).status, 404);
  }
  t.diagnostic("Both nodes resumed OpenSearch ranking with the updated grants. The revoked citation remained inaccessible.");
});
