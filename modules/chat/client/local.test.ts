import assert from "node:assert/strict";
import { test } from "node:test";
import { chatStorage } from "./local.ts";

test("only the composing person in the same organization restores drafts and queued messages", (context) => {
  const values = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  } });
  context.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });

  const draft = { text: "private draft", picked: [] };
  const entry = { id: "offline-message", conversation: "space", thread: "root", at: 100, text: "queued" };
  values.set("open-workspace.chat.drafts", JSON.stringify({ "space/root": draft }));
  values.set("open-workspace.chat.outbox", JSON.stringify([entry]));
  const ada = chatStorage("acme", "ada");
  assert.equal(ada.drafts.get("space", "root"), undefined);
  assert.deepEqual(ada.outbox.all(), []);

  ada.drafts.set("space", "root", draft);
  ada.outbox.put(entry);
  assert.equal(ada.drafts.get("space"), undefined);
  assert.deepEqual(ada.outbox.of("space"), []);
  for (const other of [chatStorage("acme", "grace"), chatStorage("studio", "ada")]) {
    assert.equal(other.drafts.get("space", "root"), undefined);
    assert.deepEqual(other.outbox.of("space", "root"), []);
    other.drafts.clear("space", "root");
    other.outbox.remove(entry.id);
  }
  const restored = chatStorage("acme", "ada");
  assert.deepEqual(restored.drafts.get("space", "root"), draft);
  assert.deepEqual(restored.outbox.of("space", "root"), [entry]);
  restored.drafts.clear("space", "root");
  restored.outbox.remove(entry.id);
  assert.deepEqual(ada.outbox.all(), []);
  assert.equal(ada.drafts.get("space", "root"), undefined);
});

test("a range from before the edit decides which identical mention survives", async () => {
  const { applyInput, editMessage, readDraft, replaceText } = await import("./mentions.ts");
  const first = { user: "grace", start: 3, length: 4 };
  const second = { user: "other", start: 8, length: 4 };
  const draft = { text: "🎉 @Lee @Lee", picked: [first, second] };
  assert.deepEqual(applyInput(draft, draft.text, 7, { start: 3, end: 7, type: "insertFromPaste" }).picked, [second]);
  assert.deepEqual(applyInput(draft, "🎉 @Lee", 3, { start: 8, end: 8, type: "deleteWordBackward" }).picked, [{ ...second, start: 3 }]);
  assert.deepEqual(replaceText(draft, 7, 7, "山").picked, [{ ...second, start: 9 }]);
  const changed = replaceText(draft, 5, 6, "a");
  assert.deepEqual(replaceText(changed, 5, 6, "e").picked, [second]);
  assert.deepEqual(readDraft(JSON.parse('{"text":"@Lee @Lee","picked":[{"name":"Lee","user":"grace"}]}')), { text: "@Lee @Lee", picked: [] });
  assert.deepEqual(editMessage({ ...draft, mentions: [second], everyone: false }).picked, [second]);
  assert.deepEqual(editMessage({ text: "@all @all", mentions: [], everyone: true }).picked, []);
  assert.deepEqual(editMessage({ text: "Hi @all", mentions: [], everyone: true }).picked, [{ start: 3, length: 4 }]);
});
