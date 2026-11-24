import assert from "node:assert/strict";
import { test } from "node:test";
import { readCsv, regionConventions, serial1900, split } from "./csv.ts";

/*
 * GAT-20: a CSV with ambiguous dates, decimal commas, leading zeros and different encodings. The preview says what
 * it assumed and why, asks what it cannot know, and a type is never misjudged.
 */

const utf8 = (text: string) => new TextEncoder().encode(text);

test("a region's separators and date order come from Intl, as what the region writes", () => {
  assert.deepEqual(regionConventions("en-US"), { decimal: ".", group: ",", order: "MDY" });
  assert.deepEqual(regionConventions("de-DE"), { decimal: ",", group: ".", order: "DMY" });
  assert.deepEqual(regionConventions("fr-FR"), { decimal: ",", group: " ", order: "DMY" });
  assert.deepEqual(regionConventions("ja-JP").order, "YMD");
});

test("fields are split as RFC 4180 has it: quotes, doubled quotes, line breaks inside quotes", () => {
  assert.deepEqual(split("a,\"b,c\",\"say \"\"hi\"\"\"\r\n1,\"two\nlines\",3\n", ",", "\""), [["a", "b,c", "say \"hi\""], ["1", "two\nlines", "3"]]);
  assert.deepEqual(split("a;b\n", ";", "none"), [["a", "b"]]);
});

test("01/02/2026 is asked, never guessed, and the answer is kept with its source", () => {
  const bytes = utf8("Date;Amount\n01/02/2026;1,5\n03/04/2026;2,25\n");
  const first = readCsv(bytes, {}, "en-US");
  assert.equal(first.choices.delimiter, ";");
  assert.equal(first.preview.choices.delimiter.source, "detected");
  // 1,5 can only be a decimal comma; the region's point is overruled by what the text says.
  assert.deepEqual([first.choices.decimalSeparator, first.preview.choices.decimalSeparator.source], [",", "detected"]);
  const [question] = first.preview.questions;
  assert.equal(question.field, "dateOrder");
  assert.deepEqual(question.readings, { DMY: ["2026-02-01", "2026-04-03"], MDY: ["2026-01-02", "2026-03-04"] });
  assert.match(question.message, /never guessed/);

  const answered = readCsv(bytes, { dateOrder: "DMY" }, "en-US");
  assert.deepEqual(answered.preview.questions, []);
  assert.equal(answered.preview.choices.dateOrder.source, "given");
  assert.deepEqual(answered.columns.map((column) => [column.name, column.type]), [["Date", "date"], ["Amount", "number"]]);
  assert.deepEqual(answered.values, [[serial1900({ year: 2026, month: 2, day: 1 }), 1.5], [serial1900({ year: 2026, month: 4, day: 3 }), 2.25]]);
  assert.equal(answered.preview.rows[0][0].display, "2026-02-01");
});

test("a date that can only be read one way settles the order for the whole file", () => {
  const reading = readCsv(utf8("when\n25/12/2026\n01/02/2026\n"), {}, "en-US");
  assert.deepEqual([reading.choices.dateOrder, reading.preview.choices.dateOrder.source], ["DMY", "detected"]);
  assert.deepEqual(reading.preview.questions, []);
  assert.equal(reading.preview.rows[1][0].display, "2026-02-01");
  // ISO dates need nothing: year first is plain.
  assert.deepEqual(readCsv(utf8("d\n2026-01-02\n"), {}, "de-DE").preview.questions, []);
});

test("leading zeros stay text, and a number column with one other value stays text and says why", () => {
  const reading = readCsv(utf8("code,count,note\n00123,7,=SUM(A1)\n04567,N/A,plain\n"), {}, "en-US");
  const [code, count, note] = reading.columns;
  assert.equal(code.type, "text");
  assert.match(code.reason, /00123 in row 2 starts with a zero/);
  assert.equal(count.type, "text");
  assert.match(count.reason, /Row 3 holds N\/A/);
  assert.equal(note.type, "text");
  assert.match(note.reason, /never formulas/);
  assert.deepEqual(reading.values[0], ["00123", "7", "=SUM(A1)"]);
  // Asked to, leading zeros are numbers.
  assert.equal(readCsv(utf8("code\n00123\n"), { leadingZeros: "number", header: true }, "en-US").values[0][0], 123);
});

test("1,234 is asked when nothing in the file says which separator marks decimals", () => {
  const bytes = utf8("amount\n1,234\n5,678\n");
  const open = readCsv(bytes, {}, "de-DE");
  assert.equal(open.preview.questions[0].field, "decimalSeparator");
  assert.deepEqual(open.preview.questions[0].readings, { ".": ["1234", "5678"], ",": ["1.234", "5.678"] });
  assert.deepEqual(readCsv(bytes, { decimalSeparator: "." }, "de-DE").values, [[1234], [5678]]);
  assert.deepEqual(readCsv(bytes, { decimalSeparator: "," }, "de-DE").values, [[1.234], [5.678]]);
});

test("an amount keeps its number, its currency code and its decimals; a shared symbol is asked", () => {
  const euros = readCsv(utf8("item;price\npaper;1.234,50 €\nink;7,00 €\n"), {}, "de-DE");
  const price = euros.columns[1];
  assert.deepEqual([price.type, price.currency, price.decimals, price.pattern], ["currency", "EUR", 2, "#,##0.00 \"€\""]);
  assert.deepEqual(euros.values.map((row) => row[1]), [1234.5, 7]);
  const dollars = readCsv(utf8("price\n$12.50\n$3.00\n"), {}, "en-US");
  assert.equal(dollars.preview.questions[0].field, "currency");
  assert.ok(dollars.preview.questions[0].options.includes("USD"));
  assert.equal(readCsv(utf8("price\n$12.50\n"), { currency: "cad" }, "en-US").columns[0].currency, "CAD");
});

test("encodings: a byte order mark, UTF-8, and the region's legacy encoding when the text is not UTF-8", () => {
  const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8("name\nZoë\n")]);
  const bom = readCsv(withBom, { header: true }, "en-US");
  assert.deepEqual([bom.choices.encoding, bom.preview.choices.encoding.source, bom.values[0][0]], ["utf-8", "detected", "Zoë"]);
  // "Zoë" in windows-1252, which is not valid UTF-8.
  const latin = readCsv(new Uint8Array([0x6e, 0x61, 0x6d, 0x65, 0x0a, 0x5a, 0x6f, 0xeb, 0x0a]), { header: true }, "fr-FR");
  assert.deepEqual([latin.choices.encoding, latin.preview.choices.encoding.source, latin.values[0][0]], ["windows-1252", "region", "Zoë"]);
  // "中文" in GB18030, read for a Chinese region.
  const chinese = readCsv(new Uint8Array([0xd6, 0xd0, 0xce, 0xc4, 0x0a]), { header: false }, "zh-CN");
  assert.deepEqual([chinese.choices.encoding, chinese.values[0][0]], ["gb18030", "中文"]);
  const utf16 = new Uint8Array([0xff, 0xfe, ...[..."a\tb\n1\t2\n"].flatMap((character) => [character.charCodeAt(0), 0])]);
  const wide = readCsv(utf16, {}, "en-US");
  assert.deepEqual([wide.choices.encoding, wide.choices.delimiter, wide.values], ["utf-16le", "\t", [[1, 2]]]);
  assert.throws(() => readCsv(utf8("a"), { encoding: "ebcdic" }, "en-US"), /not an encoding this import reads/);
});

test("the same bytes and choices read the same for every caller, whatever their region", () => {
  const bytes = utf8("d,n\n2026-01-02,3.5\n");
  const given = { decimalSeparator: "." as const, dateOrder: "YMD" as const };
  assert.deepEqual(readCsv(bytes, given, "de-DE").values, readCsv(bytes, given, "ja-JP").values);
});
