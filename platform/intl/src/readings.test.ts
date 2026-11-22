import assert from "node:assert/strict";
import { test } from "node:test";
import { fold, matchesReading, nameOrder, readingsOf, romajiOf, type PinyinReader } from "./readings.ts";

/* Finding names by how they are read (PEO-001, PEO-052, PAT-09). Names in other scripts are test data, escaped. */

const zhangWei = "\u5f20\u4f1f";
const liNa = "\u674e\u5a1c";
const zhaoLei = "\u8d75\u78ca";
const chenJing = "\u9648\u9759";
// A dictionary's answer for the test's names, as the server's would give it.
const syllables: Record<string, string[]> = { [zhangWei]: ["zhang", "wei"], [liNa]: ["li", "na"], [zhaoLei]: ["zhao", "lei"], [chenJing]: ["chen", "jing"] };
const pinyin: PinyinReader = (text) => syllables[text] ?? [];

test("a Chinese name is found by its full pinyin, by its initial letters, and by its characters (PAT-09)", () => {
  const forms = readingsOf(zhangWei, { pinyin });
  for (const query of ["zhangwei", "Zhang Wei", "zhang", "wei", "weizhang", "zw", "ZW", "z", zhangWei, "\u4f1f"]) {
    assert.ok(matchesReading(query, forms), query);
  }
  for (const query of ["li", "zhw", "lei"]) assert.ok(!matchesReading(query, forms), query);
  // Without a dictionary, the collation alone still gives the initial letters.
  assert.ok(matchesReading("zw", readingsOf(zhangWei)));
  assert.ok(!matchesReading("zhangwei", readingsOf(zhangWei)));
});

test("a Korean name is found by its initial consonants and its romanization; a name in kana by its romaji", () => {
  const kimMinsu = "\uae40\ubbfc\uc218";
  const forms = readingsOf(kimMinsu);
  assert.ok(matchesReading("\u3131\u3141\u3145", forms), "initial consonants");
  assert.ok(matchesReading("gimminsu", forms));
  assert.ok(matchesReading("gim min", forms));
  // Kyouko, Satchan and Shouta, in hiragana and katakana.
  assert.equal(romajiOf("\u304d\u3087\u3046\u3053"), "kyouko");
  assert.equal(romajiOf("\u3055\u3063\u3061\u3083\u3093"), "satchan");
  assert.equal(romajiOf("\u30b7\u30e7\u30a6\u30bf"), "shouta");
  assert.ok(matchesReading("kyou", readingsOf("\u304d\u3087\u3046\u3053")));
});

test("names in Latin script are found by any word, with case, accents and apostrophes ignored", () => {
  const forms = readingsOf("Zo\u00eb O\u2019Brien");
  for (const query of ["zoe", "ZOE", "obrien", "o'brien", "zoe ob"]) assert.ok(matchesReading(query, forms), query);
  assert.ok(!matchesReading("brien", forms));
  assert.equal(fold("\u00c9MILE"), "emile");
  assert.ok(matchesReading("", forms));
});

test("names sort as the reader's language sorts them: Chinese by pinyin", () => {
  assert.deepEqual([zhaoLei, zhangWei, liNa, chenJing].sort(nameOrder("zh-CN")), [chenJing, liNa, zhangWei, zhaoLei]);
  assert.deepEqual(["\u00c9mile", "Zoe", "ada"].sort(nameOrder("en-US")), ["ada", "\u00c9mile", "Zoe"]);
});
