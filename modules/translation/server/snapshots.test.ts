import assert from "node:assert/strict";
import { test } from "node:test";
import { translateSnapshot } from "./snapshots.ts";

const dictionary: Record<string, string> = { Red: "Rouge", boat: "bateau", Head: "Titre", footer: "pied", Notes: "Remarques" };
const translate = async (parts: string[]) => parts.map(text => {
  assert.ok(Object.hasOwn(dictionary, text), "unexpected content sent to the translator: " + text);
  return dictionary[text];
});

test("document terms grow across formatting, paragraph and annotation offsets without changing controls or links", async () => {
  const original = { id: "report", body: {
    dataStream: "Red boat\r\n", paragraphs: [{ startIndex: 8, paragraphStyle: { headingId: "h1" } }],
    textRuns: [{ st: 0, ed: 3, ts: { bl: 1 } }, { st: 4, ed: 8, ts: { it: 1 } }],
    customRanges: [{ startIndex: 4, endIndex: 7, rangeId: "link", properties: { url: "https://example.org/boat" } }],
  }, headers: { owner: { body: { dataStream: "Head\r\n" } } }, footers: { page: { body: { dataStream: "footer\r\n" } } } };
  const out = await translateSnapshot("doc", original, translate);
  assert.equal(original.body.dataStream, "Red boat\r\n");
  assert.equal(out.body.dataStream, "Rouge bateau\r\n");
  assert.deepEqual(out.body.paragraphs, [{ startIndex: 12, paragraphStyle: { headingId: "h1" } }]);
  assert.deepEqual(out.body.textRuns, [{ st: 0, ed: 5, ts: { bl: 1 } }, { st: 6, ed: 12, ts: { it: 1 } }]);
  assert.deepEqual(out.body.customRanges, [{ startIndex: 6, endIndex: 11, rangeId: "link", properties: { url: "https://example.org/boat" } }]);
  assert.equal(out.headers.owner.body.dataStream, "Titre\r\n");
  assert.equal(out.footers.page.body.dataStream, "pied\r\n");
});

test("only workbook text cells reach the translator; formulas, caches and sheet names remain valid", async () => {
  const cells = {
    0: { t: 1, v: "boat", s: "currency", custom: { opaque: "Red" } },
    1: { f: '=IF(A1="boat","Red","")', v: "Red", t: 1 }, 2: { si: "shared", t: 1, v: "private" },
    3: { v: 42, t: 2 }, 4: { v: "Red", p: { body: { dataStream: "Red\r\n" } } },
  };
  const workbook = { sheets: { a: { name: "boat", cellData: { 0: cells } } }, definedNames: { ship: "boat!A1" } };
  const out = await translateSnapshot("sheet", workbook, translate);
  const row = out.sheets.a.cellData[0];
  assert.deepEqual(row[0], { ...cells[0], v: "bateau" });
  assert.deepEqual([row[1], row[2], row[3]], [cells[1], cells[2], cells[3]]);
  assert.deepEqual(row[4], { v: "Rouge", p: { body: { dataStream: "Rouge\r\n" } } });
  assert.equal(out.sheets.a.name, "boat");
  assert.deepEqual(out.definedNames, workbook.definedNames);
});

test("presentation text and notes are translated, while layouts and drawing positions are kept", async () => {
  const slide = { slides: { intro: { elements: { title: { type: "text", text: "Red", textData: { body: { dataStream: "Red\r\n" } }, transform: { x: 10 } },
    item: { type: "placeholder", text: "boat", placeholder: { id: "body" } } }, speakerNotes: "Notes" } }, slideOrder: ["intro"] };
  const out = await translateSnapshot("slide", slide, translate);
  assert.deepEqual(out.slides.intro.elements.title, { ...slide.slides.intro.elements.title, text: "Rouge", textData: { body: { dataStream: "Rouge\r\n" } } });
  assert.equal(out.slides.intro.elements.item.text, "bateau");
  assert.equal(out.slides.intro.speakerNotes, "Remarques");
  assert.deepEqual(out.slideOrder, slide.slideOrder);
});

test("a missing response, control character or invalid anchor cannot publish a partial document", async () => {
  const doc = { body: { dataStream: "Red\r\n" } };
  for (const reply of [[], Array<string>(1), [""], ["new\rparagraph"], ["extra", "answer"]]) {
    await assert.rejects(translateSnapshot("doc", doc, async () => reply), { code: "unavailable" });
    assert.equal(doc.body.dataStream, "Red\r\n");
  }
  await assert.rejects(translateSnapshot("doc", { body: { ...doc.body, textRuns: [{ st: 10, ed: 12 }] } }, translate), { code: "invalid_input" });
});

test("slide table cell documents are translated without changing the table theme, column widths or unrelated resources", async () => {
  const source = { slides: {}, resources: [
    { name: "SLIDE_TABLE_PLUGIN", data: JSON.stringify({ tables: { inventory: { columns: [{ width: 124 }], rows: [{ cells: [{ rowSpan: 2, textData: { body: { dataStream: "boat\r\n" } } }] }] } }, themes: { navy: "fixed" } }) },
    { name: "SLIDE_CHART_PLUGIN", data: '{"title":"boat"}' },
  ] };
  const out = await translateSnapshot("slide", source, translate);
  const expected = JSON.parse(source.resources[0].data);
  expected.tables.inventory.rows[0].cells[0].textData.body.dataStream = "bateau\r\n";
  assert.deepEqual(JSON.parse(out.resources[0].data), expected);
  assert.deepEqual(out.resources[1], source.resources[1]);
});

test("UTF-16 offsets include supplementary characters and opaque imported runs never leave the workspace", async () => {
  const source = { body: { dataStream: "🚤boatField\r\n", textRuns: [{ st: 0, ed: 6, ts: { fs: 18 } }],
    docxExportExcludedRanges: [{ start: 6, end: 11 }], docxRawBlocks: [{ startIndex: 6, xml: "<private/>" }] } };
  const out = await translateSnapshot("doc", source, async (parts) => {
    assert.deepEqual(parts, ["🚤boat"]);
    return ["Bateau 🚤"];
  });
  assert.equal(out.body.dataStream, "Bateau 🚤Field\r\n");
  assert.deepEqual(out.body.textRuns, [{ st: 0, ed: 9, ts: { fs: 18 } }]);
  assert.deepEqual(out.body.docxExportExcludedRanges, [{ start: 9, end: 14 }]);
  assert.deepEqual(out.body.docxRawBlocks, [{ startIndex: 9, xml: "<private/>" }]);
});

test("XLSX translation preserves array caches and the SDK can recalculate them from translated text", async () => {
  const { readFile } = await import("node:fs/promises");
  const { UniverInstanceType } = await import("@univerjs/core");
  const { importBuffer, exportToBuffer, ExchangeFormat, FormulaCalculationMode } = await import("@univerjs-pro/exchange-node");
  const type = UniverInstanceType.UNIVER_SHEET;
  const options = { type: UniverInstanceType.UNIVER_SHEET, fileName: "array-cache.xlsx" } as const;
  const source = await importBuffer(await readFile(new URL("./fixtures/array-cache.xlsx", import.meta.url)), options);
  const out = await translateSnapshot("sheet", source, async parts => {
    assert.deepEqual(parts, ["boat"]);
    return ["bateau"];
  });
  // The array formula compares A1 with "boat". Only recalculation should select the other branch.
  for (const formulaCalculation of [FormulaCalculationMode.NO, undefined]) {
    const bytes = await exportToBuffer(out, { type, format: ExchangeFormat.XLSX, formulaCalculation });
    const reopened = await importBuffer(bytes, { ...options, formulaCalculation });
    const row = Object.values((reopened as import("@univerjs/core").IWorkbookData).sheets)[0]!.cellData![0]!;
    assert.equal(row[0].v, "bateau");
    assert.match(row[1].f!, /^=IF\(/u);
    assert.equal(row[2].ref, "C1:D1");
    assert.deepEqual([row[2].v, row[3].v], formulaCalculation === FormulaCalculationMode.NO ? ["Ocean", "Lake"] : ["Left", "Right"]);
  }
});
