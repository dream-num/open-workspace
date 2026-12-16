import assert from "node:assert/strict";
import { test } from "node:test";
import { readRich, toggleMark, writeRich } from "./rich-draft.ts";
import { breakLine, formatLines } from "./rich-lines.ts";

const draft = (text: string) => readRich({ text, picked: [] });

test("CHAT-010: continue list markers and quotes, leave empty items, and respect soft breaks", () => {
  for (const [line, prefix] of [["- One", "- "], ["* One", "* "], ["• One", "• "], ["9) One", "10) "], ["> One", "> "]]) {
    const { next, caret } = breakLine(draft(line), line.length, line.length);
    assert.equal(next.text, line + "\n" + prefix);
    assert.equal(caret, next.text.length);
    assert.equal(breakLine(next, caret, caret).next.text, line + "\n");
    assert.equal(breakLine(draft(line), line.length, line.length, true).next.text, line + "\n");
  }
});

test("CHAT-011: splitting a numbered item renumbers the rest and keeps the next formatted mention", () => {
  const text = "8. First item\n9. *@all*\nEnd";
  const original = readRich({ text, picked: [{ start: text.indexOf("@"), length: 4 }] });
  const { next, caret } = breakLine(original, 8, 9);
  assert.equal(caret, 12);
  const saved = writeRich(next);
  assert.equal(saved.text, "8. First\n9. item\n10. *@all*\nEnd");
  assert.deepEqual(saved.picked, [{ start: saved.text.indexOf("@"), length: 4 }]);
});

test("CHAT-010: toggling whole lines keeps a caret collapsed and excludes a trailing unselected line", () => {
  const first = formatLines(draft("One\nTwo"), 2, 2, "bullet");
  assert.equal(first.next.text, "- One\nTwo");
  assert.deepEqual([first.start, first.end], [4, 4]);
  const second = formatLines(first.next, 0, 6, "number");
  assert.equal(second.next.text, "1. One\nTwo");
  assert.equal(formatLines(second.next, second.start, second.end, "number").next.text, "One\nTwo");
});

test("CHAT-010: a code block keeps list characters literal and a second Enter leaves the block", () => {
  const code = formatLines(draft("Intro\n- literal"), 15, 15, "pre");
  const line = breakLine(code.next, 15, 15);
  assert.equal(writeRich(line.next).text, "Intro\n```\n- literal\n\n```");
  const exit = breakLine(readRich(writeRich(line.next)), line.caret, line.caret);
  assert.equal(writeRich(exit.next).text, "Intro\n```\n- literal\n```\n");
});

test("CHAT-011: code makes picked names literal without dropping mentions outside the selection", () => {
  const ref = { kind: "person" as const, id: "ada", resource: { workspace: "default", type: "chat.conversation", id: "room" } };
  const original = readRich({ text: "@all @Ada\n@Ada", picked: [
    { start: 0, length: 4 }, { ref, start: 5, length: 4 }, { ref, start: 10, length: 4 },
  ] });
  for (const next of [formatLines(original, 0, 9, "pre").next, toggleMark(original, 0, 9, "`")]) {
    const saved = writeRich(next);
    assert.deepEqual(saved.picked, [{ ref, start: saved.text.lastIndexOf("@Ada"), length: 4 }]);
  }
});
