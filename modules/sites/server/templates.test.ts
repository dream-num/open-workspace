import assert from "node:assert/strict";
import { test } from "node:test";
import { templateFiles, templateIds } from "./templates.ts";

test("every Chinese site starter keeps page paths and translates navigation and page text", () => {
  for (const id of templateIds) {
    const english = templateFiles(id, "A & B");
    const draft = templateFiles(id, "A & B", "zh-CN");
    assert.deepEqual(draft.files.map(file => file.path), english.files.map(file => file.path));
    assert.deepEqual(draft.navigation.map(item => item.target), english.navigation.map(item => item.target));
    for (const item of draft.navigation) assert.match(item.label, /\p{Script=Han}/u);
    for (const file of draft.files.filter(file => file.path.endsWith(".html"))) {
      assert.match(file.content!, /<html lang="zh-CN">/);
      assert.match(file.content!, /<title>.*A &amp; B<\/title>/);
      assert.match(file.content!, /<h1>\p{Script=Han}/u);
      assert.doesNotMatch(file.content!.split("<body>")[1], />[a-zA-Z]/);
    }
    assert.deepEqual(templateFiles(id, "A & B", "en-US"), english);
  }
});
