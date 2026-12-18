import assert from "node:assert/strict";
import { test } from "node:test";
import { answerMarkdown, fenceJson, indentJson, isJsonContainer } from "./answer-code.ts";

test("prices and notebook citations stay text alongside formulas and structured messages", () => {
  assert.equal(answerMarkdown("$5-$9. Cost $12. Compute $x^2$."), "\\$5-\\$9. Cost \\$12. Compute $x^2$.");
  assert.equal(answerMarkdown("单价$30，运费$5。"), "单价\\$30，运费\\$5。");
  const source = "```json\n{\"value\":\"$5\"}\n```\n\n`$9`";
  assert.equal(answerMarkdown(source), source);
  assert.equal(answerMarkdown("[1]", true), "[1]");
  const data = '{"action":"send"}';
  assert.equal(answerMarkdown("[1]\n" + data + "\n[1,2]", true),
    ["[1]", "```json", data, "```", "```json", "[1,2]", "```"].join("\n"));
  assert.match(answerMarkdown("<details><summary>Why?</summary>Check the total.</details>"), /workspace-view/);
  const code = "```html\n<details><summary>Why?</summary>Check the total.</details>\n```";
  assert.equal(answerMarkdown(code), code);
});

test("raw objects and arrays become code even next to prose without a blank line", () => {
  const object = '{"action":"send","to":"a@example.com"}';
  const array = '[\n  {"name":"[item]","open":true},\n  {"name":"}","open":false}\n]';
  const nested = '{"rows": [\n {"name":"A"},\n {"name":"B"}\n]}';
  assert.equal(fenceJson(nested), "```json\n" + nested + "\n```");
  assert.equal(fenceJson(["Start", object, array, "End"].join("\n")),
    ["Start", "```json", object, "```", "```json", array, "```", "End"].join("\n"));
});

test("formatting preserves literals, duplicate keys, escapes and nested empty collections", () => {
  const numbers = '{"id":9007199254740993123,"id":-1.2e+3}';
  assert.equal(indentJson(numbers), '{\n  "id": 9007199254740993123,\n  "id": -1.2e+3\n}');
  const object = { text: 'a "quoted" [example]: {a, b}\nwith  spaces', list: [true, null, {}, [], ""] };
  assert.equal(indentJson(JSON.stringify(object)), JSON.stringify(object, null, 2));
  const deep = "[".repeat(90) + "0" + "]".repeat(90);
  assert.equal(indentJson(deep), deep);
});

test("existing fences, broken data, prose and inline code keep their meaning", () => {
  for (const text of [
    "```workspace-draft\n{\"key\":true}\n```", "~~~text\n[1, 2]\n~~~", "```js\n[1, 2]",
    "[guide](https://example.org)", "Look at `[1, 2]`.", "{placeholder}", '{"open":true', "false", "42",
  ]) {
    assert.equal(isJsonContainer(text), false);
    assert.equal(indentJson(text), text);
    assert.equal(fenceJson(text), text);
  }
});
