import assert from "node:assert/strict";
import { test } from "node:test";
import { UniverInstanceType, type IMutationInfo } from "@univerjs/core";
import type { FUniver } from "@univerjs/core/facade";
import { readConfig } from "@open-workspace/server-core/config";
import { checklistHeaders } from "./checklist-rows.ts";
import { updateChecklist } from "./checklist-sheet.ts";
import { withUniver } from "./headless.ts";
import { initialContent } from "./initial-content.ts";
import { MOST_ROWS, openWorkbook, reshape, type Workbook } from "./sheets.ts";
import { ofUnit, recorded } from "./session.ts";

const license = readConfig({ WORKSPACE_DATA: "/tmp/workspace-unused" }).browserLicense;
const file = { id: "personal-checklist", name: "Setup checklist (sample)", kind: "sheet" as const };
const first = ["Configure storage", "todo", ""], second = ["=1+1", "later", "=hidden"];
const reopen = <T>(snapshot: unknown, work: (api: FUniver, workbook: Workbook) => Promise<T>, id = file.id) =>
  withUniver(license, { id, type: UniverInstanceType.UNIVER_SHEET }, api => work(api, openWorkbook(api, id, "Renamed checklist", structuredClone(snapshot))));

test("the checklist reconciles changed, ordered and removed rows and preserves personal cells through an editor save", async () => {
  const { snapshot } = await initialContent(license, file, { firstDayChecklist: true, rows: [checklistHeaders, first] });
  let original: unknown;
  let sent: IMutationInfo[] = [];
  const edited = await reopen(snapshot, async (api, workbook) => {
    const sheet = workbook.getSheets()[0];
    sheet.setName("My setup");
    const other = workbook.insertSheet("Notes");
    other.getRange("A1").setValue("Other sheet");
    sheet.getRange("A3").setValue("My note below");
    sheet.getRange("D2").setValue("My note beside");
    sheet.getRange("C4").setFormula("=1+2");
    original = structuredClone(workbook.save());
    const edit = await recorded(api, () => updateChecklist(api, workbook, [checklistHeaders, second, first]));
    assert.equal(edit.result, true);
    sent = ofUnit(edit.mutations, file.id);
    assert.ok(sent.length > 0);
    assert.deepEqual(sheet.getRange("A2:C2").getValues(), [second]);
    assert.deepEqual(sheet.getRange("A2:C2").getFormulas(), [["", "", ""]]);
    assert.deepEqual(sheet.getRange("A5:C5").getValues(), [first]);
    assert.equal(sheet.getRange("A3").getValue(), "My note below");
    assert.equal(sheet.getRange("D2").getValue(), "My note beside");
    assert.equal(sheet.getRange("C4").getFormula(), "=1+2");
    assert.equal(other.getRange("A1").getValue(), "Other sheet");
    return workbook.save();
  });
  await reopen(original, async (api, workbook) => {
    for (const mutation of sent) await api.executeCommand(mutation.id, mutation.params, { fromCollab: true });
    assert.deepEqual(workbook.getSheetByName("My setup")!.getRange("A5:C5").getValues(), [first]);
    assert.equal(await updateChecklist(api, workbook, [checklistHeaders, second, first]), false, "a peer replays the managed range and the rows");
  });
  await reopen(edited, async (api, workbook) => {
    const sheet = workbook.getSheetByName("My setup")!;
    const unchanged = await recorded(api, () => updateChecklist(api, workbook, [checklistHeaders, second, first]));
    assert.deepEqual([unchanged.result, ofUnit(unchanged.mutations, file.id)], [false, []]);
    assert.equal(await updateChecklist(api, workbook, [checklistHeaders, first, second]), true);
    assert.deepEqual(sheet.getRange("A2:C2").getValues(), [first]);
    assert.deepEqual(sheet.getRange("A5:C5").getValues(), [second]);
    assert.equal(await updateChecklist(api, workbook, []), true);
    assert.deepEqual(sheet.getRange("A1:C2").getValues(), [checklistHeaders, [null, null, null]]);
    assert.deepEqual(sheet.getRange("A5:C5").getValues(), [[null, null, null]]);
    assert.equal(await updateChecklist(api, workbook, [checklistHeaders]), false);
    assert.equal(await updateChecklist(api, workbook, [checklistHeaders, second]), true);
    assert.deepEqual(sheet.getRange("A2:C2").getValues(), [second]);
    assert.equal(sheet.getRange("A3").getValue(), "My note below");
  });
});

test("a missing or rebound checklist anchor and a copied workbook receive no updates", async () => {
  const { snapshot } = await initialContent(license, file, { firstDayChecklist: true, rows: [checklistHeaders, first] });
  const changed = [checklistHeaders, second];
  await reopen(snapshot, async (api, workbook) => {
    const sheet = workbook.getSheets()[0];
    const name = workbook.getDefinedName("SetupChecklist")!;
    name.setRef(`'${sheet.getSheetName()}'!$E$1:$G$1`);
    assert.equal(await updateChecklist(api, workbook, changed), false);
    assert.equal(sheet.getRange("E1").getValue(), null);
    sheet.getRange("E3:G4").setValues(sheet.getRange("A1:C2").getCellDatas().map(row => row.map(cell => cell!)));
    name.setRef(`'${sheet.getSheetName()}'!$E$3:$G$3`);
    assert.equal(await updateChecklist(api, workbook, changed), false, "a pasted header includes a copy of its metadata");
    assert.deepEqual(sheet.getRange("E4:G4").getValues(), [first]);
    name.setRef(`'${sheet.getSheetName()}'!$A$1:$C$2`);
    assert.equal(await updateChecklist(api, workbook, changed), false);
    const another = workbook.insertSheet("Other sheet");
    name.setRef("'Other sheet'!$A$1:$C$1");
    assert.equal(await updateChecklist(api, workbook, changed), false);
    assert.equal(another.getRange("A1").getValue(), null);
    workbook.deleteDefinedName("SetupChecklist");
    assert.equal(await updateChecklist(api, workbook, changed), false);
  });
  await reopen(snapshot, async (api, workbook) => {
    assert.equal(await updateChecklist(api, workbook, changed), false);
  }, "ordinary-copy");
  const ordinary = await initialContent(license, file, { rows: [checklistHeaders, first] });
  await reopen(ordinary.snapshot, async (api, workbook) => {
    assert.equal(await updateChecklist(api, workbook, changed), false);
  });
});

test("the native anchors follow rows and columns inserted before the checklist and stop at unowned cells inside it", async () => {
  const { snapshot } = await initialContent(license, file, { firstDayChecklist: true, rows: [checklistHeaders, first, second] });
  await reopen(snapshot, async (api, workbook) => {
    const sheet = workbook.getSheets()[0];
    await reshape(api, workbook, undefined, "insert_rows", { at: 1 });
    await reshape(api, workbook, undefined, "insert_columns", { at: "A" });
    assert.equal(await updateChecklist(api, workbook, [checklistHeaders, second, first]), true);
    assert.deepEqual(sheet.getRange("B2:D4").getValues(), [checklistHeaders, second, first]);
    await reshape(api, workbook, undefined, "insert_rows", { at: 3 });
    sheet.getRange("B3").setValue("A row I added");
    const edit = await recorded(api, () => updateChecklist(api, workbook, [checklistHeaders, first]));
    assert.deepEqual([edit.result, ofUnit(edit.mutations, file.id)], [false, []]);
    assert.equal(sheet.getRange("B3").getValue(), "A row I added");
    assert.deepEqual(sheet.getRange("B4:D4").getValues(), [second]);
  });
});

test("growth past dense cells and a tall merge uses bounded native lookups and respects the sheet limit", async t => {
  const { snapshot } = await initialContent(license, file, { firstDayChecklist: true, rows: [checklistHeaders, first] });
  assert.ok("sheetOrder" in snapshot);
  const native = snapshot.sheets[snapshot.sheetOrder[0]];
  assert.ok(native?.cellData);
  native.rowCount = MOST_ROWS;
  for (let row = 2; row < 258; row++) native.cellData[row] = { 0: { v: "My notes" } };
  native.mergeData = [{ startRow: 258, endRow: 8191, startColumn: 1, endColumn: 1 }];
  await reopen(snapshot, async (api, workbook) => {
    const sheet = workbook.getSheets()[0];
    const ranges = t.mock.method(Object.getPrototypeOf(sheet) as typeof sheet, "getRange");
    assert.equal(await updateChecklist(api, workbook, [checklistHeaders, first, second]), true);
    assert.ok(ranges.mock.callCount() < 48, "lookups stay bounded independently of the 8,190 occupied or merged rows");
    assert.deepEqual(sheet.getRange("A8193:C8193").getValues(), [second]);
    assert.equal(sheet.getRange("A258").getValue(), "My notes");
    assert.equal(sheet.getRange("B8192").isPartOfMerge(), true);
    ranges.mock.restore();
  });
  native.cellData[MOST_ROWS - 1] = { 0: { v: "Last note" } };
  await reopen(snapshot, async (api, workbook) => {
    const sheet = workbook.getSheets()[0];
    const ranges = t.mock.method(Object.getPrototypeOf(sheet) as typeof sheet, "getRange");
    const edit = await recorded(api, () => updateChecklist(api, workbook, [checklistHeaders, second, first]));
    assert.deepEqual([edit.result, ofUnit(edit.mutations, file.id)], [false, []], "no room for a safe append leaves even the existing rows intact");
    assert.ok(ranges.mock.callCount() < 48);
    assert.deepEqual(sheet.getRange("A2:C2").getValues(), [first]);
    assert.equal(sheet.getRange(MOST_ROWS - 1, 0, 1, 1).getValue(), "Last note");
  });
});
