import assert from "node:assert/strict";
import { test } from "node:test";
import {
  aiCellBatches, aiCellEvalSchema, aiCellMessages, checkedSheetCanvas, checkedSheetEdits, checkedSheetPlan, expandRangeCells, layoutSheetCanvas,
  parseAiFormula, parsedAiCellAnswers, parseRangeBounds, sanitizeAiCellValue,
} from "./sheets-ai.ts";

test("parseAiFormula parses =AI(prompt) and =AI(prompt, range) strictly and preserves contextSheet", () => {
  assert.deepEqual(parseAiFormula('=AI("Summarize feedback")'), { prompt: "Summarize feedback" });
  assert.deepEqual(parseAiFormula('=ai("Classify ""VIP"" tier", A2:B2)'), { prompt: 'Classify "VIP" tier', contextRange: "A2:B2" });
  assert.deepEqual(parseAiFormula('=AI("Score", Sheet1!$A$2:$C$5)'), { prompt: "Score", contextSheet: "Sheet1", contextRange: "A2:C5" });
  assert.deepEqual(parseAiFormula(`=AI("Score", 'Q3 Data'!$A$2:$C$5)`), { prompt: "Score", contextSheet: "Q3 Data", contextRange: "A2:C5" });
  assert.deepEqual(parseAiFormula(`=AI("Score", 'Bob''s Sheet'!A1:B2)`), { prompt: "Score", contextSheet: "Bob's Sheet", contextRange: "A1:B2" });
  assert.equal(parseAiFormula("=SUM(A1:A5)"), undefined);
  assert.equal(parseAiFormula('=AI("bad", SUM(A1:A2))'), undefined);
  assert.equal(parseAiFormula('=AI("")'), undefined);
});

test("sanitizeAiCellValue prevents formula injection while preserving valid signed numbers", () => {
  assert.equal(sanitizeAiCellValue('=HYPERLINK("https://evil.example")'), 'HYPERLINK("https://evil.example")');
  assert.equal(sanitizeAiCellValue('= =HYPERLINK("https://evil.example")'), 'HYPERLINK("https://evil.example")');
  assert.equal(sanitizeAiCellValue("=\n=SUM(A1:A5)"), "SUM(A1:A5)");
  assert.equal(sanitizeAiCellValue("+cmd|' /C calc'!A0"), "cmd|' /C calc'!A0");
  assert.equal(sanitizeAiCellValue("-2+3+cmd|' /C calc'!A0"), "2+3+cmd|' /C calc'!A0");
  assert.equal(sanitizeAiCellValue("@SUM(1+1)"), "SUM(1+1)");
  assert.equal(sanitizeAiCellValue("+ =@HYPERLINK()"), "HYPERLINK()");
  assert.equal(sanitizeAiCellValue("-42.5"), "-42.5");
  assert.equal(sanitizeAiCellValue("+15%"), "+15%");
  assert.equal(sanitizeAiCellValue("-100"), "-100");
  assert.equal(sanitizeAiCellValue("  Positive \n sentiment "), "Positive sentiment");
  assert.equal(sanitizeAiCellValue(42), "42");
});

test("expandRangeCells and parsedAiCellAnswers pair range coordinates cleanly", () => {
  const cells = expandRangeCells(parseRangeBounds("C2:C4"));
  assert.deepEqual(cells.map((c) => c.cell), ["C2", "C3", "C4"]);
  const tasks = cells.map((c) => ({ cell: c.cell, prompt: "Label" }));
  const mapped = parsedAiCellAnswers({ results: [{ cell: "c2", value: "High" }, { cell: "C3", value: "=BAD()" }, { cell: "C4", value: "Low" }] }, tasks);
  assert.deepEqual([...mapped.entries()], [["C2", "High"], ["C3", "BAD()"], ["C4", "Low"]]);
});

test("checkedSheetPlan, checkedSheetEdits and layoutSheetCanvas validate structures and lay out KPIs + tables", () => {
  const plan = checkedSheetPlan({
    title: "Q3 Budget",
    sheetName: "Budget",
    headers: ["Item", "Amount"],
    rows: [["Rent", 1000], ["Total", "=SUM(B2:B2)"]],
  });
  assert.equal(plan.headers.length, 2);
  const edits = checkedSheetEdits([{ cell: "c2", rows: [["=B2*1.1"]] }]);
  assert.equal(edits[0].cell, "C2");
  const canvas = checkedSheetCanvas({
    title: "Sales Dashboard",
    sheetName: "Dashboard",
    summary: "Regional performance",
    kpis: [{ label: "Total Revenue", formula: "=SUM(B8:B9)" }, { label: "Deals", value: 12 }],
    tables: [{ title: "Regions", headers: ["Region", "Revenue"], rows: [["North", 500], ["South", 700]] }],
  });
  const layout = layoutSheetCanvas(canvas);
  assert.equal(layout.kpiLabelRow, 3);
  assert.equal(layout.kpiValueRow, 4);
  assert.equal(layout.tableTitleRows.length, 1);
  assert.equal(layout.tableHeaderRows[0].columns, 2);
  assert.equal(layout.rows[0][0], "Sales Dashboard");
});

test("all fifty long cell prompts survive as complete JSON and answers must match the requested cells", () => {
  const tasks = Array.from({ length: 50 }, (_, index) => ({ cell: "A" + (index + 1), prompt: index + ". " + "\u5b63".repeat(1990) }));
  const groups = aiCellBatches(tasks);
  assert.equal(groups.length, 2);
  const sent = groups.flatMap(batch => {
    const results = aiCellEvalSchema(batch).properties.results;
    assert.equal(results.minItems, batch.length);
    assert.equal(results.maxItems, batch.length);
    assert.deepEqual(results.items.properties.cell.enum, batch.map(task => task.cell));
    const message = aiCellMessages("Sheet1", batch, "check")[1];
    const payload = JSON.parse(String(message.content).split("\n")[2]);
    return payload.tasks.map((task: typeof tasks[number]) => ({ ...task, prompt: task.prompt + payload.promptSuffix }));
  });
  assert.deepEqual(sent, tasks);
  const one = { cell: "A1", value: "yes" };
  for (const results of [[one], [one, one], [one, { ...one, cell: "A3" }]]) {
    assert.throws(() => parsedAiCellAnswers({ results }, tasks.slice(0, 2)), { code: "invalid_input" });
  }
});
