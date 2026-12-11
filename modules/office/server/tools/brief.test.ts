import assert from "node:assert/strict";
import { test } from "node:test";
import { NamedStyleType, type IDocumentData, type IWorkbookData } from "@univerjs/core";
import { readConfig } from "@open-workspace/server-core/config";
import { initialContent } from "./initial-content.ts";

const license = readConfig({ WORKSPACE_DATA: "/tmp/workspace-unused" }).browserLicense;

test("a dashboard styles its header and total without moving formulas or hiding data", async () => {
  const file = { id: "stores", name: "Launch", kind: "sheet" as const };
  const build = async (rows: unknown[][], brief = true) => {
    const { snapshot } = await initialContent(license, file, { rows, brief });
    const book = snapshot as IWorkbookData;
    return book.sheets[book.sheetOrder[0]]!;
  };
  const rows = [["Launch"], ["City", "Open"], ["London", 3], ["Total", "=SUM(B3:B3)"]];
  const dashboard = await build(rows);
  assert.deepEqual(dashboard.mergeData, [{ startRow: 0, endRow: 0, startColumn: 0, endColumn: 1 }]);
  assert.ok(dashboard.cellData);
  assert.equal(dashboard.cellData[1][0]?.s, "brief-header");
  assert.equal(dashboard.cellData[3][1]?.s, "brief-total");
  assert.equal(dashboard.cellData[3][1]?.f, "=SUM(B3:B3)");
  assert.equal((await build(rows, false)).mergeData?.length ?? 0, 0);
  const offset = await build([["", "Value"], ...rows.slice(1)]);
  assert.equal(offset.mergeData?.length ?? 0, 0);
  assert.equal(offset.cellData?.[0][1]?.v, "Value");
});

test("a document brief keeps its heading levels and a smart brief keeps the native checklist and table", async () => {
  const file = { id: "report", name: "Report" };
  const text = "# Launch\nSummary\n## Actions\nReview the estimate";
  const doc = (await initialContent(license, { ...file, kind: "doc" }, { text, brief: true })).snapshot as IDocumentData;
  const paragraphs = doc.body!.paragraphs!;
  assert.equal(paragraphs[0].paragraphStyle?.namedStyleType, NamedStyleType.HEADING_1);
  assert.equal(paragraphs[2].paragraphStyle?.namedStyleType, NamedStyleType.HEADING_2);
  assert.ok(paragraphs[0].paragraphStyle?.borderBottom);
  const markdown = "# Launch\n\n| Day | Owner |\n| --- | --- |\n| Friday | Ali |\n\n- [ ] Review the estimate";
  const smart = (await initialContent(license, { ...file, kind: "smartdoc" }, { text: markdown, brief: true })).snapshot as IDocumentData;
  assert.equal(smart.body?.tables?.length, 1);
  assert.ok(smart.body?.paragraphs?.some(p => p.bullet?.listType === "CHECK_LIST"));
  assert.ok(smart.body?.dataStream.includes("Review the estimate"));
});
