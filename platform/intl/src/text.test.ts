import assert from "node:assert/strict";
import { test } from "node:test";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { baseDirection, byCodeUnit, createTextService, hasDirectionControls, hasRightToLeft, intlTextProvider, isolate, text, withoutDirectionControls, type TextProvider } from "./text.ts";

/*
 * Text as people see it (G5; GLB-044, GLB-045, GLB-047): graphemes, words, direction and collation in Chinese,
 * Japanese, Korean and Arabic and with emoji sequences. Each case is named by the scenario it holds up.
 */

const family = "👨\u200D👩\u200D👧\u200D👦";
const thumb = "👍🏽";
const flag = "🇯🇵";
const accented = "e\u0301";
// A Korean syllable written as its three letters, which a keyboard on macOS produces in a file's name.
const syllable = "\u1100\u1161\u11A8";

test("GAT-24: a length counts what a person sees, not UTF-16 units", () => {
  assert.equal(family.length, 11);
  assert.equal(text.count(family), 1);
  assert.equal(text.count(thumb), 1);
  assert.equal(text.count(flag), 1);
  assert.equal(text.count(accented), 1);
  assert.equal(text.count(syllable), 1);
  assert.equal(text.count("季度报告"), 4);
  assert.equal(text.count("レポート"), 4);
  assert.equal(text.count("보고서"), 3);
  // Arabic letters carry their vowel marks: six letters, each with its marks, and never eleven.
  assert.equal(text.count("مُحَمَّد"), 4);
  assert.equal(text.count("plain ASCII"), 11);
  assert.equal(text.count(""), 0);
  assert.equal(text.count("a\r\nb"), 3);
  assert.deepEqual(text.graphemes(`${family}${thumb}${accented}${flag}${syllable}`), [family, thumb, accented, flag, syllable]);
});

test("GAT-24: cutting a text short never breaks a grapheme", () => {
  const name = `${family}${thumb}${accented}${flag}${syllable} 季度报告`;
  for (let max = 0; max <= text.count(name); max++) {
    const cut = text.limit(name, max);
    assert.equal(text.count(cut), max);
    // Whatever was kept is whole graphemes of the original, in order.
    assert.deepEqual(text.graphemes(cut), text.graphemes(name).slice(0, max));
  }
  assert.equal(text.limit(name, 100), name);
  assert.equal(text.limit("abcdef", 3), "abc");
  assert.equal(text.limit(name, -1), "");

  assert.equal(text.truncate(`${family}${thumb}${accented}${flag}`, 3), `${family}${thumb}…`);
  assert.equal(text.truncate("季度销售报告最终版", 5), "季度销售…");
  assert.equal(text.truncate("Quarterly report", 10), "Quarterly…");
  assert.equal(text.truncate("short", 10), "short");
  assert.equal(text.truncate("تقرير المبيعات الفصلي", 7, "..."), "تقري...");
  assert.equal(text.count(text.truncate(`${family}`.repeat(30), 12)), 12);
  // A plain slice at the same place would have left half of an emoji.
  assert.notEqual(`${family}${thumb}`.slice(0, 3), text.limit(`${family}${thumb}`, 1));
});

test("GAT-24: a cursor moves, and backspace removes, one grapheme", () => {
  const value = `a${thumb}${accented}b`;
  const afterThumb = 1 + thumb.length;
  assert.equal(text.after(value, 0), 1);
  assert.equal(text.after(value, 1), afterThumb);
  // From inside the emoji a cursor leaves to its end, and backspace there removes all of it.
  assert.equal(text.after(value, 2), afterThumb);
  assert.equal(text.before(value, afterThumb), 1);
  assert.equal(text.before(value, afterThumb + accented.length), afterThumb);
  assert.equal(text.before(value, 0), 0);
  assert.equal(text.after(value, value.length), value.length);
  assert.equal(text.before(value, 999), value.length - 1);
});

test("GAT-24, GAT-26: words are cut by the language they are in", () => {
  assert.deepEqual(text.words("季度销售报告2026最终版", "zh-CN"), ["季度", "销售", "报告", "2026", "最终", "版"]);
  assert.deepEqual(text.words("東京都庁の地図", "ja-JP"), ["東京", "都庁", "の", "地図"]);
  assert.deepEqual(text.words("분기 매출 보고서", "ko-KR"), ["분기", "매출", "보고서"]);
  assert.deepEqual(text.words("تقرير المبيعات الفصلي", "ar-SA"), ["تقرير", "المبيعات", "الفصلي"]);
  assert.deepEqual(text.words("Release notes, final.", "en-US"), ["Release", "notes", "final"]);
  // A tag the runtime does not know is cut by the rules of every language, and never refused or guessed.
  assert.deepEqual(text.words("one two", "tlh"), ["one", "two"]);
});

test("GAT-25: a collation says which order it is, and names its locale, rules and data", () => {
  const names = ["张伟", "王芳", "李娜", "赵敏", "阿强", "Zoë", "apple", "Äpfel", "zebra", "10 plan", "2 plan"];
  const chinese = text.collation("zh-CN", { numeric: true });
  const english = text.collation("en-US", { numeric: true });
  // Chinese puts its own script first and orders it by pinyin; "Äpfel" stands before "apple" because f is before p.
  assert.deepEqual([...names].sort(chinese.compare), ["2 plan", "10 plan", "阿强", "李娜", "王芳", "张伟", "赵敏", "Äpfel", "apple", "zebra", "Zoë"]);
  // The same names in English stand in another order: Latin first, and Chinese by its strokes.
  assert.deepEqual([...names].sort(english.compare), ["2 plan", "10 plan", "Äpfel", "apple", "zebra", "Zoë", "张伟", "李娜", "王芳", "赵敏", "阿强"]);
  assert.deepEqual(["张", "王", "李", "赵", "阿"].sort(text.collation("zh-TW").compare), ["王", "张", "李", "阿", "赵"]);
  assert.deepEqual(["z", "ä", "a"].sort(text.collation("sv-SE").compare), ["a", "z", "ä"]);
  assert.deepEqual(["z", "ä", "a"].sort(text.collation("de-DE").compare), ["a", "ä", "z"]);
  assert.deepEqual(["かな", "カナ", "漢字", "アイ"].sort(text.collation("ja-JP").compare), ["アイ", "かな", "カナ", "漢字"]);
  assert.deepEqual(["나", "가", "다"].sort(text.collation("ko-KR").compare), ["가", "나", "다"]);
  assert.deepEqual(["ب", "ا", "ت"].sort(text.collation("ar-SA").compare), ["ا", "ب", "ت"]);

  assert.equal(chinese.locale, "zh-CN");
  assert.equal(chinese.rules, "default");
  assert.equal(chinese.numeric, true);
  assert.equal(chinese.version, intlTextProvider.version);
  assert.match(chinese.version, /^icu-\d+(\.\d+)*\/cldr-\d+(\.\d+)*\/unicode-\d+(\.\d+)*$/);
  // The id changes with the locale, with the rules asked for by the tag, with numeric ordering and with the data.
  const ids = [chinese.id, english.id, text.collation("zh-CN").id, text.collation("zh-CN-u-co-stroke").id, text.collation("de-DE-u-co-phonebk").id];
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(text.collation("zh-cn", { numeric: true }).id, chinese.id);
  assert.equal(text.collation("zh-CN-u-co-stroke").rules, "stroke");
  const older: TextProvider = { ...intlTextProvider, version: "icu-70.1/cldr-40.0/unicode-14.0" };
  assert.notEqual(createTextService(older).collation("zh-CN", { numeric: true }).id, chinese.id);
});

test("GAT-25: no order depends on the language the process runs in, and ids are never ordered by a language", () => {
  // A language without rules of its own is ordered by the root order, named as such, on every server.
  const unknown = text.collation("tlh");
  assert.equal(unknown.locale, "en");
  assert.deepEqual(["b", "A", "a"].sort(unknown.compare), ["a", "A", "b"]);
  assert.throws(() => text.collation("not a tag"), (error) => isWorkspaceError(error) && error.code === "invalid_input");

  // Turkish holds I and the dotless i for one letter, and Lithuanian ignores no case: an id is none of their business.
  const turkish = text.collation("tr-TR").compare;
  assert.notEqual(turkish("FILE-I", "file-i"), 0);
  assert.deepEqual(["file-b", "FILE-a", "file-A", "File-a"].sort(byCodeUnit), ["FILE-a", "File-a", "file-A", "file-b"]);
  assert.equal(byCodeUnit("id-1", "id-1"), 0);
  assert.equal(byCodeUnit("id-10", "id-9"), -1);
});

test("GAT-23: the direction of a text comes from its first strong character", () => {
  assert.equal(baseDirection("تقرير 2026.xlsx"), "rtl");
  assert.equal(baseDirection("Report تقرير.xlsx"), "ltr");
  assert.equal(baseDirection("2026 (1) تقرير"), "rtl");
  assert.equal(baseDirection("דוח"), "rtl");
  assert.equal(baseDirection("季度报告"), "ltr");
  // Digits, Arabic-Indic ones too, and punctuation have no direction of their own.
  assert.equal(baseDirection("2026-11-24 (3)"), undefined);
  assert.equal(baseDirection("٢٠٢٦"), undefined);
  assert.equal(baseDirection(""), undefined);
});

test("GAT-23: a name put into other text is isolated, and cannot turn what follows it around", () => {
  const arabic = "تقرير 2026.xlsx";
  assert.equal(isolate(arabic), `\u2068${arabic}\u2069`);
  assert.equal(isolate(arabic, "rtl"), `\u2067${arabic}\u2069`);
  assert.equal(isolate("report.pdf", "ltr"), "\u2066report.pdf\u2069");
  // A name that opens an override and never closes it, to show "exe.txt" where the file is "txt.exe".
  const spoof = "invoice\u202Etxt.exe";
  assert.equal(isolate(spoof), `\u2068${spoof}\u202C\u2069`);
  assert.equal(isolate("a\u2067b"), "\u2068a\u2067b\u2069\u2069");
  // A stray closing character would end the wrapper early, and is left out.
  assert.equal(isolate("a\u2069b\u202Cc"), "\u2068abc\u2069");
  assert.equal(isolate(""), "\u2068\u2069");
  assert.ok(hasRightToLeft("Report تقرير.xlsx") && !hasRightToLeft("Report 2026 季度.xlsx"));
  assert.ok(hasDirectionControls(spoof));
  assert.ok(!hasDirectionControls(arabic));
  assert.equal(withoutDirectionControls(spoof), "invoicetxt.exe");
  assert.equal(withoutDirectionControls(isolate(arabic)), arabic);
});

test("another provider stands in for the runtime's data without a caller changing", () => {
  // A segmenter that cuts at every UTF-16 unit and an order by length: nothing a person wants, and plainly not Intl.
  const provider: TextProvider = {
    version: "stand-in-1",
    segment: (value) => Array.from({ length: value.length }, (_, index) => ({ segment: value[index], index, isWordLike: value[index] !== " " })),
    collator: (locale) => ({ compare: (a, b) => a.length - b.length, locale, collation: "length", numeric: false, caseFirst: "false" }),
  };
  const service = createTextService(provider);
  assert.equal(service.count("naïve"), 5);
  assert.deepEqual(service.words("a b", "en"), ["a", "b"]);
  const order = service.collation("en-US");
  assert.deepEqual(["ccc", "a", "bb"].sort(order.compare), ["a", "bb", "ccc"]);
  assert.equal(order.id, "en-US;co=length;kn=false;kf=false;data=stand-in-1");
});
