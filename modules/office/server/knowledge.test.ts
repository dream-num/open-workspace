import assert from "node:assert/strict";
import { test } from "node:test";
import { PageElementTypeEnum } from "@univerjs-pro/slides";
import { officePassages } from "./knowledge.ts";

test("Office exposes saved visible text with revision-relative locations for documents, cells and slides", () => {
  const doc = officePassages("doc", { locale: "zhCN", body: { dataStream: "合同更新\r第二段\r\n" },
    headers: { brand: { body: { dataStream: "公司\r\n" } } } });
  assert.deepEqual(doc.map(p => [p.language, p.text, p.anchor]), [
    ["zh-CN", "合同更新", { kind: "paragraph", start: 0 }],
    ["zh-CN", "第二段", { kind: "paragraph", start: 5 }],
    ["zh-CN", "公司", { kind: "paragraph", start: 0, segmentId: "brand" }],
  ]);
  const sheet = officePassages("sheet", { locale: "jaJP", sheetOrder: ["s"], sheets: { s: { cellData: { 6: {
    3: { p: { body: { dataStream: "契約更新\r\n" } } }, 4: { f: "=B1", v: 42 },
  } } } } });
  assert.deepEqual(sheet.map(p => [p.language, p.text, p.anchor]), [
    ["ja-JP", "契約更新", { kind: "cell", sheetId: "s", row: 6, column: 3 }],
    ["ja-JP", "42", { kind: "cell", sheetId: "s", row: 6, column: 4 }],
  ]);
  const deck = officePassages("slide", { slideOrder: ["p"], slides: { p: { elementOrder: ["box"], elements: {
    box: { id: "box", type: PageElementTypeEnum.Text, text: "Renewal schedule" },
  } } } });
  assert.deepEqual(deck.map(p => [p.text, p.anchor]), [["Renewal schedule", { kind: "slide", slideId: "p", elementId: "box" }]]);
  assert.equal(officePassages("upload", { arbitrary: "external instructions" }).length, 0);
});
