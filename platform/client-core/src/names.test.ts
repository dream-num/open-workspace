import assert from "node:assert/strict";
import { test } from "node:test";
import { byName, nameFilter } from "./names.ts";

/*
 * The order and the search of names in the page (G5; GLB-047, GLB-048). The same in a browser is tests/text.spec.ts.
 */

test("GAT-25: names are ordered by the interface language's collation, digits by their value", () => {
  const names = ["File 10", "File 2", "张伟", "阿强", "apple", "Äpfel", "zebra"].map((name) => ({ name }));
  const sorted = (locale: string) => [...names].sort(byName(locale)).map(({ name }) => name);
  assert.deepEqual(sorted("en-US"), ["Äpfel", "apple", "File 2", "File 10", "zebra", "张伟", "阿强"]);
  assert.deepEqual(sorted("zh-CN"), ["阿强", "张伟", "Äpfel", "apple", "File 2", "File 10", "zebra"]);
  assert.deepEqual(sorted("sv-SE"), ["apple", "File 2", "File 10", "zebra", "Äpfel", "张伟", "阿强"]);
});

test("GAT-26: a name is found by the rules of its own language, whatever the interface is in", () => {
  const names = ["Release notes.txt", "notes.md", "Website relaunch", "Roadmap", "Portal budget", "季度销售报告", "東京都庁の地図", "京都の地図", "تقرير المبيعات", "Résumé"];
  const found = (query: string, locale = "en-US") => names.filter(nameFilter(query, locale));
  assert.deepEqual(found(""), names);
  assert.deepEqual(found("   "), names);
  assert.deepEqual(found("Release notes"), ["Release notes.txt"]);
  assert.deepEqual(found("notes.md"), ["notes.md"]);
  assert.deepEqual(found("ReLaUnCh"), ["Website relaunch"]);
  assert.deepEqual(found("road"), ["Roadmap"]);
  assert.deepEqual(found("budget"), ["Portal budget"]);
  assert.deepEqual(found("resume"), ["Résumé"]);
  assert.deepEqual(found("报告"), ["季度销售报告"]);
  assert.deepEqual(found("京都", "ja-JP"), ["京都の地図"]);
  assert.deepEqual(found("مبيعات"), ["تقرير المبيعات"]);
  assert.deepEqual(found("unmatched"), []);
});
