import assert from "node:assert/strict";
import { test } from "node:test";
import type { SearchReplicas } from "@open-workspace/server-core/search-replicas";
import { memoryChat } from "./memory.ts";
import { builtinChatProvider } from "./providers/builtin.ts";
import { serveChatSearch } from "./search-replica.ts";

function loopback(): SearchReplicas {
  let execute: (input: unknown) => Promise<unknown>;
  let stats: () => Record<string, number>;
  return {
    serving: true,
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
  const replicas = loopback();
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
  assert.equal(sql.mock.callCount(), 2);
  const unavailable = serveChatSearch(replicas, repository, "unused", 60_000, () => undefined);
  t.after(unavailable);
  await t.waitFor(() => assert.equal(replicas.stats().chatSyncFailures, 1));
  assert.deepEqual(await hits(), [second.eventId]);
  assert.equal(sql.mock.callCount(), 3);
});
