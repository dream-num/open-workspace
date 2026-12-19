import assert from "node:assert/strict";
import { test } from "node:test";
import { countText } from "./word-count.ts";

test("countText counts English words, characters and characters excluding spaces", () => {
  assert.deepEqual(countText("Hello world!\r\n"), {
    words: 2,
    characters: 12,
    charactersExcludingSpaces: 11,
  });
});

test("countText counts each CJK ideograph as a word alongside Latin words", () => {
  assert.deepEqual(countText("你好 Open Workspace 世界\r\n"), {
    words: 6,
    characters: 20,
    charactersExcludingSpaces: 17,
  });
});

test("countText strips Univer control markers without losing word boundaries", () => {
  assert.deepEqual(countText("First\r\u001aSecond\tThird\r\n"), {
    words: 3,
    characters: 16,
    charactersExcludingSpaces: 16,
  });
  assert.deepEqual(countText("\r\n"), {
    words: 0,
    characters: 0,
    charactersExcludingSpaces: 0,
  });
});
