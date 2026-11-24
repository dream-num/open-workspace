import assert from "node:assert/strict";
import { test } from "node:test";
import { byName, composing, embedded, limited, limitedInput, nameFilter, NAME_LENGTH } from "./text.ts";

/*
 * What the page does with text people wrote (G5; GLB-044, GLB-045, GLB-047, GLB-048): keys pressed while an input
 * method composes, lengths in graphemes, names isolated inside messages, and the order and search of names. The
 * same in a browser is tests/text.spec.ts.
 */

const family = "👨\u200D👩\u200D👧\u200D👦";

test("GAT-24: a key pressed while an input method composes is the input method's", () => {
  // Chrome and Firefox say so on the event; React hands the browser's event on as nativeEvent.
  assert.equal(composing({ key: "Enter", isComposing: true }), true);
  assert.equal(composing({ key: "Enter", nativeEvent: { isComposing: true } }), true);
  // Safari reports the Enter that confirmed a candidate after the composition ended, by the key code 229 alone.
  assert.equal(composing({ key: "Enter", isComposing: false, keyCode: 229 }), true);
  assert.equal(composing({ key: "Enter", nativeEvent: { isComposing: false, keyCode: 229 } }), true);
  assert.equal(composing({ key: "Escape", nativeEvent: { isComposing: true } }), true);
  // A plain Enter sends.
  assert.equal(composing({ key: "Enter", isComposing: false, keyCode: 13 }), false);
  assert.equal(composing({ key: "Enter", nativeEvent: { isComposing: false, keyCode: 13 } }), false);
  assert.equal(composing({ key: "Enter" }), false);
});

test("GAT-24: a name is held to its length in graphemes, and never while it is being composed", () => {
  assert.equal(NAME_LENGTH, 200);
  const long = family.repeat(250);
  // Two hundred families are 2200 UTF-16 units: a limit on units would have cut the name to eighteen and a piece.
  assert.equal(limited(long, NAME_LENGTH), family.repeat(200));
  assert.equal(limited("季度报告", 3), "季度报");
  assert.equal(limited("e\u0301e\u0301e\u0301", 2), "e\u0301e\u0301");
  assert.equal(limited("short", NAME_LENGTH), "short");
  const change = (value: string, isComposing: boolean) => ({ target: { value }, nativeEvent: { isComposing } as unknown as Event });
  // While pinyin is being typed the field holds letters that are not text yet: they are left alone.
  assert.equal(limitedInput(change("季度报gao", true), 3), "季度报gao");
  // The change that ends the composition holds the field to the limit.
  assert.equal(limitedInput(change("季度报告", false), 3), "季度报");
  assert.equal(limitedInput(change(`${family}${family}`, false), 1), family);
});

test("GAT-23: a right-to-left name inside a message is isolated, and a plain name stays the string it was", () => {
  assert.equal(embedded("Budget 2026.xlsx"), "Budget 2026.xlsx");
  assert.equal(embedded("季度报告"), "季度报告");
  assert.equal(embedded("تقرير 2026.xlsx"), "\u2068تقرير 2026.xlsx\u2069");
  // Arabic after a Latin start still reorders what follows it, and is isolated too.
  assert.equal(embedded("Report تقرير"), "\u2068Report تقرير\u2069");
  // A name that turns direction by an invisible character cannot reach past its end.
  assert.equal(embedded("invoice\u202Etxt.exe"), "\u2068invoice\u202Etxt.exe\u202C\u2069");
});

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
