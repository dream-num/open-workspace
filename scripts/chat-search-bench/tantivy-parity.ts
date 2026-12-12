import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createChatIndexStore } from "./chat-index.ts";
import { createTantivyCandidateStore, type CandidateEvent } from "./tantivy.ts";

const createStore = process.env.CHAT_BENCH_BACKEND === "chat" ? createChatIndexStore : createTantivyCandidateStore;

test("Chat candidates preserve literal substring matching, recency and recall across pages", async t => {
  const directory = await mkdtemp(join(tmpdir(), "chat-tantivy-"));
  const store = createStore(directory);
  t.after(async () => {
    try { await store.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  const event = (seq: number, searchText: string, room = "r", workspace = "w"): CandidateEvent => ({
    workspace, room, eventId: "e" + seq, seq, searchText,
  });
  const rows = [
    event(1, "ababa old %_\\\n\u{1f680}\u5317\u4eac"),
    event(2, "ababa later %x\\"),
    event(3, "ababa old", "other"),
    event(4, "ababa old", "r", "another"),
    // Both trigrams occur in every newer candidate, but the five-character substring does not.
    ...Array.from({ length: 80 }, (_, i) => event(i + 5, "babab old")),
  ];
  await store.append(rows);
  await store.commit();
  async function check(tokens: string[], rooms = ["r"], before?: number, limit = 2) {
    const expected = rows
      .filter(row => tokens.length && row.workspace === "w" && rooms.includes(row.room) &&
        (before === undefined || row.seq < before) && tokens.every(token => row.searchText.includes(token)))
      .sort((a, b) => b.seq - a.seq)
      .slice(0, limit)
      .map(({ room, eventId, seq }) => ({ room, eventId, seq }));
    assert.deepEqual(await store.searchProviderEvents("w", rooms, tokens, before, limit), expected);
  }
  await check(["\u5317"]);
  await check(["\u5317\u4eac"]);
  await check(["ababa"]);
  await check(["ababa", "old"], ["r", "other"]);
  await check(["ababa", "old"], ["r", "other"], 3);
  for (const query of ["%_\\", "%", "\\", "\u{1f680}\u5317", "bab", "absent"]) await check([query]);
  await check(["bab"], [], 50);
  await check([], ["r"], 50);
  await check(["old"], ["r"], 70, 40);
  await check(["old"], ["r"], 70, 0);

  rows[0] = { ...rows[0], searchText: "edited term", seq: 100 };
  await store.add([rows[0]]);
  const recalled = rows.splice(1, 1)[0];
  await store.remove(recalled.workspace, recalled.room, recalled.eventId);
  await store.commit();
  await check(["\u5317"]);
  await check(["\u5317\u4eac"]);
  await check(["ababa"]);
  await check(["edited"]);
  assert.equal((await store.stats("w")).docs, rows.filter(row => row.workspace === "w").length);
});

test("concurrent Chat searches stay ordered while new batches publish", async t => {
  const directory = await mkdtemp(join(tmpdir(), "chat-tantivy-write-"));
  const store = createStore(directory);
  t.after(async () => {
    try { await store.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  const append = async (seq: number) => {
    await store.add([{ workspace: "w", room: "r", eventId: String(seq), seq, searchText: "shared text" }]);
    await store.commit();
  };
  await append(1);
  let done = false;
  async function write() {
    try {
      for (let i = 2; i <= 18; i++) await append(i);
    } finally { done = true; }
  }
  async function observe() {
    let last = 0;
    do {
      const [latest] = await store.searchProviderEvents("w", ["r"], ["shared"], undefined, 1);
      assert.ok(latest.seq >= last);
      last = latest.seq;
    } while (!done);
  }
  const results = await Promise.allSettled([write(), observe(), observe(), observe()]);
  for (const result of results) if (result.status === "rejected") throw result.reason;
  assert.equal((await store.stats("w")).docs, 18);
});
