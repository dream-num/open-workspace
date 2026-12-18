import assert from "node:assert/strict";
import { test } from "node:test";
import { answerMarkdown, fenceJson, illustrateSections, indentJson, isJsonContainer, recoverControl } from "./answer-code.ts";

test("recover a plain reply only for an unambiguous draft request and a complete greeting", () => {
  const answer = "```\nThank you for asking. We will check on Friday.\n```";
  const draft = answer.replace("```", "```workspace-draft");
  assert.equal(recoverControl(answer, "Please reply to the customer"), draft);
  assert.equal(recoverControl(answer, "What did they say?"), answer);
  assert.equal(recoverControl(answer, "Show the raw reply"), answer);
  for (const sample of [answer.slice(0, -1), answer.replace("```", "```text"), "```\n{\"reply\":\"Hi!\"}\n```", "```\nHi(x) { return x; }.\n```"]) {
    assert.equal(recoverControl(sample, "Draft a reply"), sample);
  }
});

test("only a complete interactive preview with a surrounding introduction can recover an HTML fence", () => {
  const page = "Preview\n```html\n<style>summary{color:teal}</style><main><details><summary>Start</summary>Now</details></main>\n```";
  assert.equal(recoverControl(page, "Make a display"), page.replace("```html", "```workspace-html"));
  assert.equal(recoverControl(page, "Give me HTML code"), page);
  for (const source of [page.slice(0, -1), page + "\n" + page, page.replace("Preview", "Example"), page.replace("<details>", "")]) {
    assert.equal(recoverControl(source, "Make a display"), source);
  }
});

test("only unambiguous ordered image headings get links to this turn's images", () => {
  const captions = "**第一张图：甲**\n\n35\n\n**第二张图：乙**\n\n20";
  assert.match(illustrateSections(captions, 2), /#attachment-1[\s\S]*35[\s\S]*#attachment-2/);
  assert.match(illustrateSections("## Image 1\nA\n## Image 2\nB", 2), /#attachment-2/);
  assert.equal(illustrateSections(captions, 3), captions);
  for (const source of [captions.replace("第一", "第二"), "```md\n" + captions + "\n```", "![](#attachment-1)\n" + captions]) {
    assert.equal(illustrateSections(source, 2), source);
  }
});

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
