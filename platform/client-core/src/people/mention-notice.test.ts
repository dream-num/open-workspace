import assert from "node:assert/strict";
import { test } from "node:test";
import type { PendingMention } from "@open-workspace/core/mention";
import { inScope, mentionMade, noticeAt, noticeText, onMentionMade } from "./mention-notice.ts";

const held = (id: string, change: Partial<PendingMention> = {}): PendingMention => ({
  id, person: { id: "lina", name: "Lina" }, app: "chat", resource: { type: "chat.conversation", id: "room" }, anchor: { kind: "message", id: "m1" }, createdAt: 1000, dueAt: 11_000, ...change,
});

test("the notice names who is still to be told and counts whole seconds down to the first, by the server's clock", () => {
  assert.equal(noticeAt([], 1000), undefined);
  const one = noticeAt([held("a")], 1000)!;
  assert.deepEqual([one.mentions.map((mention) => mention.id), one.seconds], [["a"], 10]);
  assert.deepEqual(noticeText(one), { id: "workspace.mention.willNotifyOne", params: { name: "Lina", seconds: 10 } });
  // Part of a second is still a second to go; once due, the mention is the server's to tell and the notice is gone.
  assert.equal(noticeAt([held("a")], 10_001)!.seconds, 1);
  assert.equal(noticeAt([held("a")], 11_000), undefined);
  // Several: the soonest decides the seconds, and people are counted once however often each is named.
  const several = noticeAt([held("b", { dueAt: 14_000, person: { id: "omar", name: "Omar" } }), held("a"), held("c", { dueAt: 12_000 })], 5000)!;
  assert.deepEqual([several.mentions.map((mention) => mention.id), several.seconds], [["a", "c", "b"], 6]);
  assert.deepEqual(noticeText(several), { id: "workspace.mention.willNotifyMany", params: { count: 2, seconds: 6 } });
});

test("an app's notice is about its own mentions, and about one resource where it shows one", () => {
  const todo = held("t", { app: "todos", resource: { type: "todos.item", id: "t1" }, anchor: undefined });
  assert.equal(inScope(held("a"), {}), true);
  assert.equal(inScope(held("a"), { app: "chat" }), true);
  assert.equal(inScope(todo, { app: "chat" }), false);
  assert.equal(inScope(held("a"), { resource: { type: "chat.conversation" } }), true);
  assert.equal(inScope(held("a"), { resource: { type: "chat.conversation", id: "other" } }), false);
  assert.deepEqual(noticeAt([held("a"), todo], 1000, { app: "todos" })!.mentions.map((mention) => mention.id), ["t"]);
});

test("an app says a mention was made, and whoever listens is told until it stops listening", () => {
  let heard = 0;
  const stop = onMentionMade(() => { heard += 1; });
  mentionMade();
  mentionMade();
  stop();
  mentionMade();
  assert.equal(heard, 2);
});
