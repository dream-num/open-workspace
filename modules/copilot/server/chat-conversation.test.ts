import assert from "node:assert/strict";
import { test } from "node:test";
import { chatText } from "./chat-conversation.ts";

const first = { id: "root-id", sender: { name: "Ada", email: "private@example.test" }, text: "The pickup is Monday." };
const update = { id: "reply-id", sender: { name: "Grace", id: "private-account" }, text: "Pickup has moved to Friday.", files: [{ title: "Private attachment" }] };

test("a selected Chat thread supplies only its readable root and written replies in order", () => {
  const result = chatText({ root: first, messages: [
    { notice: { kind: "joined" }, text: "Internal notice" },
    { ...first, removed: { by: "author" }, text: "Removed text" },
    { ...update, text: "" }, update,
  ] });
  assert.deepEqual(result.messages, [{ from: "Ada", text: first.text }, { from: "Grace", text: update.text }]);
  assert.deepEqual(chatText({ messages: [update] }).messages, [{ from: "Grace", text: update.text }]);
});

test("a missing, unavailable or incomplete Chat timeline cannot be presented as a full summary", () => {
  for (const source of [null, { messages: [] }, { messages: [{ ...first, unavailable: true }] },
    { messages: [null] }, { messages: [{ ...first, sender: {} }] }, { older: true, messages: [first] }, { newer: true, messages: [update] }]) {
    assert.throws(() => chatText(source), { code: "invalid_input" });
  }
});
