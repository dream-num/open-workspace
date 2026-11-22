import assert from "node:assert/strict";
import { test } from "node:test";
import { fold, matchesReading, nameOrder, readingsOf, romajiOf, type PinyinReader } from "./readings.ts";

/* Finding names by how they are read (PEO-001, PEO-052, PAT-09). Names in other scripts are test data, escaped. */

const zhangWei = "张伟";
const liNa = "李娜";
const zhaoLei = "赵磊";
const chenJing = "陈静";
// A dictionary's answer for the test's names, as the server's would give it.
const syllables: Record<string, string[]> = { [zhangWei]: ["zhang", "wei"], [liNa]: ["li", "na"], [zhaoLei]: ["zhao", "lei"], [chenJing]: ["chen", "jing"] };
const pinyin: PinyinReader = (text) => syllables[text] ?? [];

test("a Chinese name is found by its full pinyin, by its initial letters, and by its characters (PAT-09)", () => {
  const forms = readingsOf(zhangWei, { pinyin });
  for (const query of ["zhangwei", "Zhang Wei", "zhang", "wei", "weizhang", "zw", "ZW", "z", zhangWei, "伟"]) {
    assert.ok(matchesReading(query, forms), query);
  }
  for (const query of ["li", "zhw", "lei"]) assert.ok(!matchesReading(query, forms), query);
  // Without a dictionary, the collation alone still gives the initial letters.
  assert.ok(matchesReading("zw", readingsOf(zhangWei)));
  assert.ok(!matchesReading("zhangwei", readingsOf(zhangWei)));
});

test("a Korean name is found by its initial consonants and its romanization; a name in kana by its romaji", () => {
  const kimMinsu = "김민수";
  const forms = readingsOf(kimMinsu);
  assert.ok(matchesReading("ㄱㅁㅅ", forms), "initial consonants");
  assert.ok(matchesReading("gimminsu", forms));
  assert.ok(matchesReading("gim min", forms));
  // Kyouko, Satchan and Shouta, in hiragana and katakana.
  assert.equal(romajiOf("きょうこ"), "kyouko");
  assert.equal(romajiOf("さっちゃん"), "satchan");
  assert.equal(romajiOf("ショウタ"), "shouta");
  assert.ok(matchesReading("kyou", readingsOf("きょうこ")));
});

test("names in Latin script are found by any word, with case, accents and apostrophes ignored", () => {
  const forms = readingsOf("Zoë O’Brien");
  for (const query of ["zoe", "ZOE", "obrien", "o'brien", "zoe ob"]) assert.ok(matchesReading(query, forms), query);
  assert.ok(!matchesReading("brien", forms));
  assert.equal(fold("ÉMILE"), "emile");
  assert.ok(matchesReading("", forms));
});

test("names sort as the reader's language sorts them: Chinese by pinyin", () => {
  assert.deepEqual([zhaoLei, zhangWei, liNa, chenJing].sort(nameOrder("zh-CN")), [chenJing, liNa, zhangWei, zhaoLei]);
  assert.deepEqual(["Émile", "Zoe", "ada"].sort(nameOrder("en-US")), ["ada", "Émile", "Zoe"]);
});
