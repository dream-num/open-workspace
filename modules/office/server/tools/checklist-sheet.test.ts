import assert from "node:assert/strict";
import { test } from "node:test";
import { UniverInstanceType } from "@univerjs/core";
import type { FUniver } from "@univerjs/core/facade";
import { readConfig } from "@open-workspace/server-core/config";
import { checklistHeaders } from "./checklist-rows.ts";
import { updateChecklist } from "./checklist-sheet.ts";
import { withUniver } from "./headless.ts";
import { initialContent } from "./initial-content.ts";
import { openWorkbook, type Workbook } from "./sheets.ts";
import { ofUnit, recorded } from "./session.ts";

const license = readConfig({ WORKSPACE_DATA: "/tmp/workspace-unused" }).browserLicense;
const file = { id: "personal-checklist", name: "Setup checklist (sample)", kind: "sheet" as const };
const first = ["Configure storage", "todo", ""], second = ["=1+1", "later", "=hidden"];
const reopen = <T>(snapshot: unknown, work: (api: FUniver, workbook: Workbook) => Promise<T>, id = file.id) =>
  withUniver(license, { id, type: UniverInstanceType.UNIVER_SHEET }, api => work(api, openWorkbook(api, id, "Renamed checklist", snapshot)));

test("the checklist reconciles changed, ordered and removed rows and preserves personal cells through an editor save", async () => {
  const { snapshot } = await initialContent(license, file, { firstDayChecklist: true, rows: [checklistHeaders, first] });
  const edited = await reopen(snapshot, async (api, workbook) => {
    const sheet = workbook.getSheets()[0];
    sheet.setName("My setup");
    const other = workbook.insertSheet("Notes");
    other.getRange("A1").setValue("Other sheet");
    sheet.getRange("A3").setValue("My note below");
    sheet.getRange("D2").setValue("My note beside");
    sheet.getRange("C4").setFormula("=1+2");
    const edit = await recorded(api, () => updateChecklist(api, workbook, [checklistHeaders, second, first]));
    assert.equal(edit.result, true);
    assert.ok(ofUnit(edit.mutations, file.id).length > 0);
    assert.deepEqual(sheet.getRange("A2:C2").getValues(), [second]);
    assert.deepEqual(sheet.getRange("A2:C2").getFormulas(), [["", "", ""]]);
    assert.deepEqual(sheet.getRange("A5:C5").getValues(), [first]);
    assert.equal(sheet.getRange("A3").getValue(), "My note below");
    assert.equal(sheet.getRange("D2").getValue(), "My note beside");
    assert.equal(sheet.getRange("C4").getFormula(), "=1+2");
    assert.equal(other.getRange("A1").getValue(), "Other sheet");
    return workbook.save();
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
