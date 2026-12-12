import assert from "node:assert/strict";
import { test } from "node:test";
import type { SearchReplicas } from "@open-workspace/server-core/search-replicas";
import { memoryChat } from "./memory.ts";
import { builtinChatProvider } from "./providers/builtin.ts";
import { serveChatSearch } from "./search-replica.ts";

function loopback(signal: AbortSignal): SearchReplicas {
  let execute: (input: unknown) => Promise<unknown>;
  let stats: () => Record<string, number>;
  return {
    serving: true, signal, routes: async () => [],
    register<I, O>(key: string, handler: (input: I) => Promise<O | undefined>) {
      assert.equal(key, "chat.events");
      execute = input => handler(input as I);
    },
    async query<O>(key: string, input: unknown) {
      assert.equal(key, "chat.events");
      return await execute(input) as O | undefined;
    },
    metrics(read) { stats = read; },
    stats: () => stats(),
  };
}

test("a Chat replica distinguishes an empty page from a lagging or unavailable index", async t => {
  const lifetime = new AbortController();
  const replicas = loopback(lifetime.signal);
  const repository = memoryChat();
  const provider = builtinChatProvider({ repository, replicas });
  const room = "builtin:room";
  const send = (id: string) => provider.send("acme", room, "ada", { id, text: "weekly", files: [], mentions: [], everyone: false }, id);
  const first = await send("m1");
  const sql = t.mock.method(repository, "searchProviderEvents");
  const close = serveChatSearch(replicas, repository, "unused", 60_000, () => ({
    async checkpoint() { return 0; },
    async append(rows) { assert.deepEqual(rows, [{ room, eventId: first.eventId, seq: 1, searchText: "weekly" }]); },
    async commit(seq) { assert.equal(seq, 1); },
    async remove() { assert.fail("Unexpected deletion"); },
    async search(rooms, tokens) {
      assert.deepEqual(rooms, [room]);
      return tokens[0] === "weekly" ? [{ room, eventId: first.eventId, seq: 1 }] : [];
    },
    async close() {},
  }));
  t.after(close);
  await t.waitFor(() => assert.equal(replicas.stats().chatReady, 1));
  const hits = async (term = "weekly") => (await provider.search("acme", [room], term)).hits.map(hit => hit.eventId);
  assert.deepEqual(await hits(), [first.eventId]);
  assert.deepEqual(await hits("missing"), []);
  assert.equal(sql.mock.callCount(), 0);
  const second = await send("m2");
  assert.deepEqual(await hits(), [second.eventId, first.eventId]);
  await provider.redact("acme", room, first.eventId, "recall");
  assert.deepEqual(await hits(), [second.eventId]);
  assert.equal(sql.mock.callCount(), 0);
  assert.deepEqual(await hits("missing"), []);
  assert.deepEqual((await provider.search("acme", [room], "weekly", "2")).hits, []);
  const other = await provider.send("acme", "builtin:else", "ada", { id: "else", text: "weekly", files: [], mentions: [], everyone: false }, "else");
  assert.ok(other.eventId);
  assert.deepEqual(await hits(), [second.eventId]);
  const gap = t.mock.method(repository, "latestProviderSeq", async () => 1000);
  assert.deepEqual(await hits(), [second.eventId]);
  gap.mock.restore();
  assert.equal(sql.mock.callCount(), 1);
  const incomplete = t.mock.method(repository, "providerSearchChanges", async () => []);
  assert.deepEqual(await hits(), [second.eventId]);
  incomplete.mock.restore();
  assert.equal(sql.mock.callCount(), 2);
  const unavailable = serveChatSearch(replicas, repository, "unused", 60_000, () => undefined);
  t.after(unavailable);
  await t.waitFor(() => assert.equal(replicas.stats().chatSyncFailures, 1));
  assert.deepEqual(await hits(), [second.eventId]);
  assert.equal(sql.mock.callCount(), 3);
  lifetime.abort();
});

test("removal during replay stops a Chat replica before another read or commit", async t => {
  const lifetime = new AbortController();
  const repository = memoryChat();
  const replicas = loopback(lifetime.signal);
  const heads = t.mock.method(repository, "providerSearchHeads", async () => [{ workspace: "acme", seq: 2 }]);
  const changes = t.mock.method(repository, "providerSearchChanges", async () => {
    lifetime.abort();
    return [{ room: "r", eventId: "e", seq: 1, searchText: "weekly" }];
  });
  const close = serveChatSearch(replicas, repository, "unused", 1, () => ({
    async checkpoint() { return 0; },
    async append() { assert.fail("No write after removal"); },
    async remove() { assert.fail("No removal after stop"); },
    async commit() { assert.fail("No commit after removal"); },
    async search() { assert.fail("No query after removal"); },
    async close() {},
  }));
  t.after(close);
  await t.waitFor(() => assert.ok(lifetime.signal.aborted));
  assert.equal(heads.mock.callCount(), 1);
  assert.equal(changes.mock.callCount(), 1);
  assert.equal(replicas.stats().chatSyncFailures, 0);
  assert.equal(replicas.stats().chatIndexed, 0);
});
