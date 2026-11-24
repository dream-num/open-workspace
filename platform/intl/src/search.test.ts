import assert from "node:assert/strict";
import { test } from "node:test";
import { contentLanguage, indexText, searchQuery, searchRules, type AliasProvider, type IndexedText } from "./search.ts";

/*
 * Search per content language (G5; GLB-048; GAT-26): the original text is kept, each language cuts and folds by
 * its own rules, and other spellings are derived entries that say they are.
 */

/** Whether a question finds a name, searched in the name's own language as a reader of `preferred` would. */
const finds = (question: string, name: string, preferred = "en-US") => Boolean(searchQuery(question).match([indexText("name", name, contentLanguage(name, preferred))]));

test("GAT-26: the original text is kept, and only a derived index is folded", () => {
  const original = "Résumé FINAL_v2.docx";
  const entry = indexText("name", original, "en-US");
  assert.equal(entry.original, original);
  assert.equal(entry.field, "name");
  assert.equal(entry.language, "en-US");
  assert.deepEqual(entry.terms, ["resume", "final_v2", "v2", "docx"]);
  // The same text and language give the same entry, made once.
  assert.equal(indexText("name", original, "en-US"), entry);
  assert.equal(searchQuery("resume").match([entry])?.original, original);
});

test("GAT-26: Chinese, Japanese and Korean are cut into their own words", () => {
  assert.deepEqual(searchRules("zh-CN").terms("季度销售报告"), ["季度销售报告", "销售报告", "报告"]);
  assert.ok(finds("报告", "季度销售报告2026最终版"));
  assert.ok(finds("销售报", "季度销售报告2026最终版"));
  assert.ok(finds("2026", "季度销售报告2026最终版"));
  assert.ok(finds("最终 季度", "季度销售报告2026最终版"));
  // A character from the middle of a word begins no word.
  assert.ok(!finds("度销", "季度销售报告2026最终版"));

  // Kyoto's two characters stand side by side in "Tokyo metropolis", where they are parts of two other words.
  assert.ok(!finds("京都", "東京都庁の地図", "ja-JP"));
  assert.ok(finds("東京", "東京都庁の地図", "ja-JP"));
  assert.ok(finds("東京都", "東京都庁の地図", "ja-JP"));
  assert.ok(finds("地図", "東京都庁の地図", "ja-JP"));
  assert.ok(finds("京都", "京都の地図", "ja-JP"));

  assert.ok(finds("보고서", "분기 매출 보고서를 검토"));
  assert.ok(finds("매출 분기", "분기 매출 보고서"));
  assert.ok(!finds("출", "분기 매출 보고서"));
});

test("GAT-26: each language folds letters as it compares them", () => {
  // English finds an accented word by its plain letters, in any case; Swedish holds its extra letters apart.
  assert.ok(finds("resume", "Résumé.docx"));
  assert.ok(finds("RÉSUMÉ", "resume.docx"));
  assert.ok(finds("angstrom", "Ångström", "en-US"));
  assert.ok(!finds("angstrom", "Ångström", "sv-SE"));
  assert.ok(finds("ångström", "ÅNGSTRÖM", "sv-SE"));
  // German finds the sharp s by two letters and an umlaut by its vowel with e, and not by the vowel alone.
  assert.ok(finds("strasse", "Straße", "de-DE"));
  assert.ok(finds("aerger", "Ärger", "de-DE"));
  assert.ok(finds("ärger", "AERGER", "de-DE"));
  // Turkish has two letters where English has one i: the capital I belongs to the dotless one.
  assert.ok(finds("ısparta", "ISPARTA", "tr-TR"));
  assert.ok(!finds("isparta", "ISPARTA", "tr-TR"));
  assert.ok(finds("istanbul", "İSTANBUL", "tr-TR"));
  assert.ok(finds("isparta", "ISPARTA", "en-US"));
  // Japanese finds katakana by hiragana and a half-width form by the full one.
  assert.ok(finds("れぽーと", "レポート.pdf"));
  assert.ok(finds("レポート", "ﾚﾎﾟｰﾄ.pdf"));
  assert.ok(finds("ＡＢＣ", "abc.txt"));
  // Arabic leaves out the marks for short vowels and the stretching stroke, and finds a word under its article.
  assert.ok(finds("تقرير", "تَقْرِير المبيعات"));
  assert.ok(finds("محمد", "مُحَـــمَّد.docx"));
  assert.ok(finds("مبيعات", "تقرير المبيعات الفصلي"));
  assert.ok(finds("المبيعات", "تقرير المبيعات الفصلي"));
  assert.deepEqual(searchRules("ar-SA").terms("المبيعات"), ["المبيعات", "مبيعات"]);
});

test("GAT-26: a question's pieces each begin a word, in any order; a file name's glued parts are words too", () => {
  assert.ok(finds("rep fin", "Final report"));
  assert.ok(!finds("port", "Final report"));
  assert.ok(!finds("final budget", "Final report"));
  assert.ok(finds("report", "QuarterlyReport_final-v2.xlsx"));
  assert.ok(finds("final", "QuarterlyReport_final-v2.xlsx"));
  assert.ok(finds("quarterlyrep", "QuarterlyReport_final-v2.xlsx"));
  assert.ok(finds("final_v2", "report_final_v2.xlsx"));
  assert.ok(finds("notes.md", "Release notes.md"));
  assert.ok(finds("md", "notes.md"));
  assert.ok(finds("Release notes", "Release notes"));
  assert.ok(finds("👍", "plan 👍"));
  // Nothing asked finds everything, and is said to be empty; punctuation alone asks for nothing and finds nothing.
  assert.equal(searchQuery("   ").empty, true);
  assert.equal(searchQuery("...").empty, false);
  assert.ok(!finds("...", "a.b"));
  assert.equal(searchQuery("  Final  ").text, "Final");
});

test("GAT-26: a short text's language follows its script, and the reader's language where a script serves several", () => {
  assert.equal(contentLanguage("東京都庁の地図", "en-US"), "ja");
  assert.equal(contentLanguage("東京都庁の地図", "ja-JP"), "ja-JP");
  assert.equal(contentLanguage("분기 보고서", "en-US"), "ko");
  assert.equal(contentLanguage("季度报告", "en-US"), "zh");
  assert.equal(contentLanguage("季度报告", "zh-TW"), "zh-TW");
  // Han characters without kana are read as the reader's own language when that is one written with them.
  assert.equal(contentLanguage("東京都", "ja-JP"), "ja-JP");
  assert.equal(contentLanguage("تقرير", "en-US"), "ar");
  assert.equal(contentLanguage("گزارش", "fa-IR"), "fa-IR");
  assert.equal(contentLanguage("สวัสดี", "en-US"), "th");
  assert.equal(contentLanguage("Quarterly report", "de-DE"), "de-DE");
  assert.equal(contentLanguage("Отчёт", "ru-RU"), "ru-RU");
});

test("GAT-26: an alias is a derived entry of its own, named as one, and never replaces the original", () => {
  // A stand-in for a deployment's table of readings: two names and how they are read in Latin letters.
  const readings: AliasProvider = (value) => ({ "季度报告": ["jidu baogao"], "東京の地図": ["toukyou no chizu"] })[value] ?? [];
  const entriesOf = (name: string, preferred: string): IndexedText[] => {
    const language = contentLanguage(name, preferred);
    return [indexText("name", name, language), ...readings(name, language).map((alias) => indexText("alias", alias, "und"))];
  };
  const report = entriesOf("季度报告", "zh-CN");
  assert.deepEqual(report.map(({ field, original }) => [field, original]), [["name", "季度报告"], ["alias", "jidu baogao"]]);
  const byReading = searchQuery("baogao").match(report);
  assert.equal(byReading?.field, "alias");
  assert.equal(byReading?.original, "jidu baogao");
  // What is shown and stored is the first entry, the name as it was written.
  assert.equal(report[0].original, "季度报告");
  assert.equal(searchQuery("报告").match(report)?.field, "name");
  assert.equal(searchQuery("chizu").match(entriesOf("東京の地図", "ja-JP"))?.field, "alias");
  assert.equal(searchQuery("baogao").match(entriesOf("年度报告", "zh-CN")), undefined);
});
