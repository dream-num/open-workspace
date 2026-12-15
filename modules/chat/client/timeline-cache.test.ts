import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatMessage } from "@open-workspace/chat-contracts";
import { mergeTimeline, timelineCache } from "./timeline-cache.ts";

const row = (position: number, text = String(position)): ChatMessage => ({
  id: String(position), position, conversation: "room", text, sentAt: position,
  sender: { kind: "person", id: "ada", name: "Ada" }, everyone: false, files: [], mentions: [], reactions: [],
});
const page = (reuse: number[] | undefined, ...messages: ChatMessage[]) => ({ windowToken: "window", reuse, messages, older: true, newer: false, firstPosition: 0 });

test("CHAT-122: mixed pages keep existing rows in server order, including after an edit and eviction", () => {
  const saved = page(undefined, row(1), row(2), row(3));
  const delta = page([-1, 2, -2, -1], row(2, "Edited"), row(4, "Fresh only"), row(5));
  const merged = mergeTimeline("room", saved, delta);
  assert.deepEqual(merged?.messages.map(message => message.text), ["Edited", "3", "Fresh only", "5"]);
  assert.equal(merged?.messages[1], saved.messages[2]);
  assert.deepEqual(mergeTimeline("room", saved, page([]))?.messages, []);
});

test("CHAT-155: an incomplete, reordered or foreign delta requires a fresh page", () => {
  const saved = page(undefined, row(1), row(2));
  assert.equal(mergeTimeline("room", saved, page([0, 2])), undefined);
  assert.equal(mergeTimeline("room", saved, page([0], row(3))), undefined);
  assert.equal(mergeTimeline("room", saved, page([1, 0])), undefined);
  assert.equal(mergeTimeline("other", saved, page([0])), undefined);
});

const room = { id: "room", kind: "space" as const, encrypted: false, historyEnabled: true, timelineRevision: "plain", people: [{ id: "ada", name: "Ada" }] };

test("CHAT-122: a warm read never extends the lifetime of a page, even while authorization is pending", async () => {
  let time = 0;
  const cache = timelineCache("test", () => time);
  const saved = { ...page(undefined, row(1)), timelineRevision: room.timelineRevision };
  cache.keep(room, saved);
  time = 86_400_000 - 1;
  assert.deepEqual((await cache.lookup(room.id)?.restore(room))?.messages, saved.messages);
  cache.keep(room, saved);
  const pending = cache.lookup(room.id);
  time++;
  assert.equal(await pending?.restore(room), undefined);
  assert.equal(cache.lookup(room.id), undefined);
});

test("CHAT-122: oversized UTF-8 pages drop the previous copy and remain available to the caller", () => {
  const cache = timelineCache("test");
  cache.keep(room, page(undefined, row(1)));
  assert.ok(cache.lookup(room.id));
  const large = { ...page(undefined, row(2, "👍".repeat(65_536))), windowToken: "large" };
  cache.keep(room, large);
  assert.equal(cache.lookup(room.id), undefined);
  assert.equal(large.messages[0].text.length, 131_072);
});

test("CHAT-155: clearing the cache invalidates an ongoing read", async () => {
  const cache = timelineCache("test");
  cache.keep(room, { ...page(undefined, row(1)), timelineRevision: room.timelineRevision });
  const pending = cache.lookup(room.id);
  assert.ok(pending);
  cache.clear();
  assert.equal(await pending.restore(room), undefined);
  assert.equal(cache.lookup(room.id), undefined);
});
