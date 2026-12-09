import assert from "node:assert/strict";
import { test } from "node:test";
import { serializeThreadCommentAnchor, ThreadCommentAnchorKind } from "@univerjs/thread-comment";
import { BaseFieldType } from "@univerjs/core";
import { PageElementTypeEnum } from "@univerjs-pro/slides";
import { officePassages } from "./knowledge.ts";

test("Office exposes saved visible text with revision-relative locations for documents, cells and slides", () => {
  const doc = officePassages("doc", { locale: "zhCN", body: { dataStream: "合同更新\r第二段\r\n" },
    headers: { brand: { body: { dataStream: "公司\r\n" } } } });
  assert.deepEqual(doc.map(p => [p.language, p.text, p.anchor]), [
    ["zh-CN", "合同更新", { kind: "paragraph", start: 0, quote: { exact: "合同更新", suffix: "\n第二段" } }],
    ["zh-CN", "第二段", { kind: "paragraph", start: 5, quote: { exact: "第二段", prefix: "合同更新\n" } }],
    ["zh-CN", "公司", { kind: "paragraph", start: 0, segmentId: "brand", quote: { exact: "公司" } }],
  ]);
  const sheet = officePassages("sheet", { locale: "jaJP", sheetOrder: ["s"], sheets: { s: { cellData: { 6: {
    3: { p: { body: { dataStream: "契約更新\r\n" } } }, 4: { f: "=B1", v: 42 },
  } } } } });
  assert.deepEqual(sheet.map(p => [p.language, p.text, p.anchor]), [
    ["ja-JP", "契約更新", { kind: "cell", sheetId: "s", row: 6, column: 3, quote: { exact: "契約更新" } }],
    ["ja-JP", "42", { kind: "cell", sheetId: "s", row: 6, column: 4, quote: { exact: "42" } }],
    ["ja-JP", "=B1", { kind: "cell", sheetId: "s", row: 6, column: 4, quote: { exact: "=B1" } }],
  ]);
  const deck = officePassages("slide", { slideOrder: ["p"], slides: { p: { elementOrder: ["box"], elements: {
    box: { id: "box", type: PageElementTypeEnum.Text, text: "Renewal schedule" },
  } } } });
  assert.deepEqual(deck.map(p => [p.text, p.anchor]), [["Renewal schedule", { kind: "slide", slideId: "p", elementId: "box" }]]);
  assert.equal(officePassages("upload", { arbitrary: "external instructions" }).length, 0);
});

test("Saved comment roots and replies stay on visible, ordered native sheets, slides, boards and records", () => {
  const thread = (id: string, ref: string) => ({ id, threadId: id, ref, text: { dataStream: id },
    children: [{ id: id + "-reply", threadId: id, text: { dataStream: id + "-reply" } }] });
  const resource = (name: string, data: object) => [{ name, data: JSON.stringify(data) }];
  const texts = (kind: string, snapshot: unknown) => officePassages(kind, snapshot).filter(p => p.field === "comment").map(p => p.text);
  const positions = (ref: string) => Object.fromEntries(["visible", "hidden", "removed", "missing"].map(id => [id, [thread(id, ref)]]));
  assert.deepEqual(texts("sheet", { sheetOrder: ["visible", "hidden", "missing"], sheets: { visible: {}, hidden: { hidden: 2 }, removed: {} },
    resources: resource("SHEET_UNIVER_THREAD_COMMENT_PLUGIN", positions("A1")) }), ["visible", "visible-reply"]);
  for (const kind of ["slide", "board"] as const) {
    const page = { elementOrder: ["available", "hidden", "empty"], elements: { available: {}, hidden: { visible: false }, removed: {}, empty: null } };
    const pages = { visible: page, hidden: { ...page, visible: false }, removed: page };
    const order = ["visible", "hidden", "missing"];
    const position = kind === "slide" ? ThreadCommentAnchorKind.SLIDE_POSITION : ThreadCommentAnchorKind.BOARD_POSITION;
    const element = kind === "slide" ? ThreadCommentAnchorKind.SLIDE_ELEMENT : ThreadCommentAnchorKind.BOARD_ELEMENT;
    const locations = positions(serializeThreadCommentAnchor({ kind: position, x: 0, y: 0 }));
    for (const elementId of ["available", "hidden", "removed", "missing", "empty"]) locations.visible.push(thread("target-" + elementId,
      serializeThreadCommentAnchor({ kind: element, elementId, pageId: "visible" })));
    locations.visible.push(thread("wrong-page", serializeThreadCommentAnchor({ kind: element, elementId: "available", pageId: "hidden" })));
    const resources = resource(kind.toUpperCase() + "_UNIVER_THREAD_COMMENT_PLUGIN", locations);
    const expected = ["visible", "visible-reply", "target-available", "target-available-reply"];
    assert.deepEqual(texts(kind, { slideOrder: order, slides: pages, resources }), expected);
    if (kind === "board") assert.deepEqual(texts(kind, { pageOrder: order, pages, resources }), expected);
  }
  const forRecord = (id: string) => thread(id, serializeThreadCommentAnchor({ kind: ThreadCommentAnchorKind.BASE_RECORD, recordId: id, tableId: "people" }));
  const table = { fieldOrder: ["name"], fields: { name: { name: "Name", type: BaseFieldType.Text } }, records: { visible: { values: {} }, empty: null } };
  assert.deepEqual(texts("base", { tableOrder: ["people", "empty", "uninitialized"], tables: { people: table, removed: table, empty: null, uninitialized: {} },
    resources: resource("BASE_UNIVER_THREAD_COMMENT_PLUGIN", { people: [forRecord("visible"), forRecord("missing"), forRecord("empty")],
      removed: [forRecord("visible")], empty: [forRecord("visible")], uninitialized: [forRecord("visible")] }) }), ["visible", "visible-reply"]);
});

test("Office projects same-workbook charts and named ranges, comments, records and whiteboard elements by native identity", () => {
  const range = { startRow: 0, endRow: 1, startColumn: 0, endColumn: 1 };
  const local = { unitId: "book", subUnitId: "s", range };
  const chart = { id: "c", style: { titles: { title: { content: "Quarterly result" } } },
    rangeInfo: { rangeInfo: local, header: { band: { startOffset: 0, endOffset: 0 } } } };
  const resource = (name: string, data: object) => ({ name, data: JSON.stringify(data) });
  const saved = { id: "book", sheetOrder: ["s", "hidden"], sheets: {
    s: { name: "Budget", cellData: { 0: { 0: { v: "Month" }, 1: { v: "Revenue" } }, 1: { 1: { v: 765, f: "=B3+B4" } } } },
    hidden: { name: "Private tab", hidden: 1, cellData: { 0: { 0: { v: "not shown" } } } },
  }, resources: [resource("SHEET_CHART_PLUGIN", { s: [chart, { id: "unrelated", rangeInfo: [{ range: { ...local, unitId: "external" } }] }] }),
    resource("SHEET_DEFINED_NAME_PLUGIN", { n: { id: "n", name: "RevenueBand", formulaOrRefString: "Budget!$A$1:$B$2" } }),
    resource("SHEET_UNIVER_THREAD_COMMENT_PLUGIN", { s: [{ id: "r", threadId: "t", ref: "B2", text: { dataStream: "Reviewed total" },
      children: [{ id: "reply", threadId: "t", text: { dataStream: "Approved amount" } }] }] }), resource("unknown", { body: "internal" })] };
  const passages = officePassages("sheet", saved);
  assert.deepEqual(passages.filter(p => p.field === "chart").map(p => [p.anchor, p.text]), [[{ kind: "chart", sheetId: "s", chartId: "c" }, "Quarterly result\nBudget!A1:B2\nMonth\nRevenue"]]);
  assert.deepEqual(passages.find(p => p.field === "namedRange")?.anchor, { kind: "range", sheetId: "s", ...range });
  assert.deepEqual(passages.filter(p => p.field === "comment").map(p => p.anchor), [
    { kind: "comment", subUnitId: "s", threadId: "t", commentId: "r", quote: { exact: "Reviewed total" } },
    { kind: "comment", subUnitId: "s", threadId: "t", commentId: "reply", quote: { exact: "Approved amount" } },
  ]);
  assert.deepEqual(passages.filter(p => p.field === "formula").map(p => p.text), ["=B3+B4"]);
  assert.ok(!passages.some(p => p.text.includes("not shown") || p.text.includes("external") || p.text.includes("internal")));
  const base = officePassages("base", { tableOrder: ["clients"], tables: { clients: { fieldOrder: ["name", "file"],
    fields: { name: { name: "Client", type: BaseFieldType.Text }, file: { name: "Attachment", type: BaseFieldType.Attachment } },
    records: { customer: { values: { name: "Cedar", file: "hidden blob key" } } } } } });
  assert.deepEqual(base.map(p => [p.anchor, p.field, p.text]), [[{ kind: "baseRecord", tableId: "clients", recordId: "customer" }, "record", "Client: Cedar"]]);
  const board = officePassages("board", { pageOrder: ["second"], pages: { second: { elementOrder: ["note", "hidden"], elements: {
    note: { id: "note", type: "text", text: "Review date" }, hidden: { type: "text", visible: false, text: "private" } } } } });
  assert.deepEqual(board.map(p => [p.text, p.anchor]), [["Review date", { kind: "boardElement", pageId: "second", elementId: "note" }]]);
});
