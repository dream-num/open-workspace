import assert from "node:assert/strict";
import { test } from "node:test";
import { draftPattern, emojiDraft, emojiQuery, emojiSpace } from "./emoji-draft.ts";
import { applyInput, createInputHistory } from "./mentions.ts";

const pattern = draftPattern(["🚀", "👍", "❤️"]);

test("CHAT-010: adjacent images each occupy one position and a real ideographic space stays text", () => {
  const source = "中:3d_fire::anim_wave:🚀" + emojiSpace + "文";
  const draft = emojiDraft(source, pattern);
  assert.equal(draft.value, "中" + emojiSpace.repeat(4) + "文");
  for (let at = 0; at <= draft.value.length; at++) assert.equal(draft.toField(draft.toSource(at)), at);
  const shorter = "中" + emojiSpace.repeat(3) + "文";
  assert.equal(draft.read(shorter, 1, { start: 2, end: 2, type: "deleteContentBackward" }).text, "中:anim_wave:🚀" + emojiSpace + "文");
  assert.equal(draft.read(shorter, 2, { start: 2, end: 2, type: "deleteContentForward" }).text, "中:3d_fire:🚀" + emojiSpace + "文");
  assert.equal(draft.read(shorter, 4, { start: 5, end: 5, type: "deleteContentBackward" }).text, "中:3d_fire::anim_wave:🚀文");
});

test("CHAT-011: a selection across art maps to the source range before a chosen name", () => {
  const text = "a:org_cheers:🚀 @all";
  const draft = emojiDraft(text, pattern);
  const change = draft.read("a你好 @all", 3, { start: 1, end: 3, type: "insertFromPaste" });
  const result = applyInput({ text, picked: [{ start: text.indexOf("@"), length: 4 }] }, change.text, change.caret, change.range);
  assert.deepEqual(result, { text: "a你好 @all", picked: [{ start: 4, length: 4 }] });
});

test("CHAT-010: undo restores the original image and redo deletes just that image", () => {
  const history = createInputHistory(source => emojiDraft(source, pattern).value);
  const draft = { text: ":3d_fire:🚀", picked: [] };
  const next = history(draft, ":3d_fire:", 9, "deleteContentBackward");
  const undo = history(next, ":3d_fire:" + emojiSpace, 10, "historyUndo");
  assert.deepEqual(undo, draft);
  assert.deepEqual(history(undo, next.text, 9, "historyRedo"), next);
});

test("CHAT-010: preserve literal code, URLs and joined emoji and cap the artwork in long pastes", () => {
  const literal = "👍🏽 ❤️‍🔥 `🚀` ```:3d_fire:``` [code]:org_cheers:[/code] https://example.org/:anim_wave: :3d_unknown:";
  assert.equal(emojiDraft(literal, pattern).value, literal);
  const long = emojiDraft(":anim_wave:".repeat(400), pattern);
  assert.equal(long.slots.length, 24);
  assert.equal(long.toSource(long.value.length), 400 * ":anim_wave:".length);
});

test("CHAT-010: colon suggestions respect the caret, Chinese text, times, code and URLs", () => {
  assert.deepEqual(emojiQuery(":", 1), { start: 0, query: "" });
  assert.deepEqual(emojiQuery("hi :3d_fire more", 11), { start: 3, query: "3d_fire" });
  assert.deepEqual(emojiQuery(":3d_fire::wave", 14), { start: 9, query: "wave" });
  assert.deepEqual(emojiQuery("🚀:fire", 7), { start: 2, query: "fire" });
  assert.deepEqual(emojiQuery("发射:火箭", 5), { start: 2, query: "火箭" });
  for (const value of ["12:30", "https:", "https://example.org/:fire", "`code :fire", "```\n:fire", "[code]:fire", ":3d_fire:"]) {
    assert.equal(emojiQuery(value, value.length), undefined);
  }
});
