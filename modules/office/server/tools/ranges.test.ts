import assert from "node:assert/strict";
import { test } from "node:test";
import { UniverInstanceType } from "@univerjs/core";
import type { FUniver } from "@univerjs/core/facade";
import { readConfig } from "@open-workspace/server-core/config";
import { withUniver } from "./headless.ts";
import { appendRecord, listRanges, nameRange, parsedReference, readRange, removeName, tryRecord } from "./ranges.ts";
import { openWorkbook, reshape, writeRows, type Workbook } from "./sheets.ts";

/*
 * Named ranges and tables as what stays when a sheet is edited (SITE-04's verification): they follow rows and columns
 * inserted, keep their ids through a rename, say when they are gone, and take one record after their last row.
 */

const license = readConfig({ WORKSPACE_DATA: "/tmp/workspace-unused" }).browserLicense;
const inWorkbook = <T>(work: (api: FUniver, workbook: Workbook) => Promise<T>) =>
  withUniver(license, { id: "book", type: UniverInstanceType.UNIVER_SHEET }, (api) => work(api, openWorkbook(api, "book", "Equipment Catalog", undefined)));
const catalog = [["Device Name", "Availability", "Serial"], ["Laptop", "Free", "L-1"], ["Camera", "Out", "C-7"]];

test("rows keep identifiers and dates as text alongside numbers, booleans and live formulas", async () => {
  await inWorkbook(async (api, workbook) => {
    const rows = [["0012", "2026-01-02", 6, 350, "=C1*D1", true, null]];
    const view = await writeRows(api, workbook, undefined, "A1", rows);
    assert.deepEqual(view.values, [["0012", "2026-01-02", 6, 350, 2100, true, null]]);
    assert.deepEqual(view.formulas, { E1: "=C1*D1" });
  });
});

test("a reference is read as a worksheet and a block, and nothing else is", () => {
  assert.deepEqual(parsedReference("Sheet1!$A$3:$C$5"), { sheet: "Sheet1", block: { top: 2, left: 0, bottom: 4, right: 2 } });
  assert.deepEqual(parsedReference("'Catalog''s 2'!B2"), { sheet: "Catalog's 2", block: { top: 1, left: 1, bottom: 1, right: 1 } });
  for (const other of ["#REF!", "=SUM(A1:A2)", "Sheet1!$A:$A", "A1:B2", "Sheet1!#REF!"]) assert.equal(parsedReference(other), undefined, other);
});

test("a named range keeps its records through rows and columns inserted and a renamed worksheet, and says when it is gone", async () => {
  await inWorkbook(async (api, workbook) => {
    await writeRows(api, workbook, undefined, "A1", catalog);
    const named = nameRange(workbook, { range: "a1:c3", name: "Devices" });
    assert.deepEqual([named.name.name, named.range], ["Devices", "A1:C3"]);
    const target = { sheet: named.sheet.id, name: named.name.id };
    assert.deepEqual(listRanges(workbook).names, [{ id: named.name.id, name: "Devices", sheet: named.sheet.id, range: "A1:C3" }]);
    const first = readRange(workbook, target);
    assert.deepEqual(first, { state: "found", sheet: named.sheet, range: "A1:C3", headers: catalog[0], rows: catalog.slice(1) });

    // Two rows above, a column before Availability, another name for the worksheet: the same records, by the same ids.
    await reshape(api, workbook, undefined, "insert_rows", { at: 1, count: 2 });
    await reshape(api, workbook, undefined, "insert_columns", { at: "B" });
    await reshape(api, workbook, undefined, "rename_sheet", { name: "Catalog 2" });
    const moved = readRange(workbook, target);
    assert.equal(moved.state, "found");
    if (moved.state !== "found") return;
    assert.deepEqual([moved.sheet.name, moved.range], ["Catalog 2", "A3:D5"]);
    assert.deepEqual(moved.headers, ["Device Name", "", "Availability", "Serial"]);
    assert.deepEqual(moved.rows, [["Laptop", null, "Free", "L-1"], ["Camera", null, "Out", "C-7"]]);

    // A second name is made when none is given, and a name that is taken or looks like a cell is refused.
    assert.equal(nameRange(workbook, { sheet: "Catalog 2", range: "A3:A5" }).name.name, "Bound_range_1");
    assert.throws(() => nameRange(workbook, { sheet: "Catalog 2", range: "A3:A5", name: "devices" }), /already/);
    assert.throws(() => nameRange(workbook, { sheet: "Catalog 2", range: "A3:A5", name: "AB12" }), /name starts with/);
    assert.throws(() => nameRange(workbook, { sheet: "Nowhere", range: "A1:B2" }), /no sheet named/);
    assert.throws(() => nameRange(workbook, { sheet: "Catalog 2", range: "everything" }), /not a block/);

    assert.deepEqual(readRange(workbook, { sheet: "no-such-sheet", name: named.name.id }), { state: "missing", missing: "sheet" });
    assert.throws(() => readRange(workbook, { sheet: named.sheet.id }), /one of the two/);
    assert.deepEqual(removeName(workbook, named.name.id), { removed: named.name });
    assert.deepEqual(readRange(workbook, target), { state: "missing", missing: "name" });
    assert.throws(() => removeName(workbook, named.name.id), /no named range/);
  });
});

test("a record is added after the last row as text and values, never as a formula, and the named range grows to hold it", async () => {
  await inWorkbook(async (api, workbook) => {
    await writeRows(api, workbook, undefined, "A1", [["Device", "Days", "Approved", "Submitted by", "Submitted at"], ["Laptop", 2, true, "ada", "2026-11-20T08:00:00.000Z"]]);
    await writeRows(api, workbook, undefined, "G1", [["Secret"], [42]]);
    const named = nameRange(workbook, { range: "A1:E2", name: "Requests" });
    const target = { sheet: named.sheet.id, name: named.name.id };
    const at = new Date("2026-11-24T10:00:00.000Z");
    const added = await appendRecord(api, workbook, target, { Device: "=G2", Days: 3, Approved: false, "Submitted by": "grace" }, ["Submitted at"], () => at);
    assert.deepEqual(added, {
      state: "appended", sheet: named.sheet, range: "A1:E3", headers: ["Device", "Days", "Approved", "Submitted by", "Submitted at"], row: 3,
      record: { Device: "=G2", Days: 3, Approved: false, "Submitted by": "grace", "Submitted at": "2026-11-24T10:00:00.000Z" },
    });
    const read = readRange(workbook, target);
    assert.equal(read.state, "found");
    if (read.state !== "found") return;
    assert.deepEqual(read.rows, [["Laptop", 2, true, "ada", "2026-11-20T08:00:00.000Z"], ["=G2", 3, false, "grace", "2026-11-24T10:00:00.000Z"]]);
    assert.deepEqual(workbook.getSheets()[0].getRange(2, 0, 1, 1).getFormulas(), [[""]], "what a form sent is text, not a formula over the workbook");

    // A header the range does not have is refused and adds nothing; so is a value a cell cannot hold.
    await assert.rejects(appendRecord(api, workbook, target, { Secret: 1 }), /no column headed "Secret"/);
    await assert.rejects(appendRecord(api, workbook, target, { Device: { nested: true } }), /A cell holds/);
    assert.equal((readRange(workbook, target) as { rows: unknown[] }).rows.length, 2);

    // What stands right under the range moves down instead of being written over.
    await writeRows(api, workbook, undefined, "A4", [["Total", 5]]);
    const next = await appendRecord(api, workbook, target, { Device: "Camera" });
    assert.equal(next.state === "appended" && next.row, 4);
    const sheet = workbook.getSheets()[0];
    assert.deepEqual(sheet.getRange(3, 0, 2, 2).getValues(), [["Camera", null], ["Total", 5]]);
    assert.equal((readRange(workbook, target) as { range: string }).range, "A1:E4");
  });
});

test("a table is read and grows the same way, by its id", async () => {
  await inWorkbook(async (api, workbook) => {
    await writeRows(api, workbook, undefined, "B2", catalog);
    const sheet = workbook.getSheets()[0];
    const id = await workbook.addTable(sheet.getSheetId(), "Catalog", { startRow: 1, endRow: 3, startColumn: 1, endColumn: 3 });
    assert.ok(id);
    const target = { sheet: sheet.getSheetId(), table: id };
    assert.deepEqual(listRanges(workbook).tables, [{ id, name: "Catalog", sheet: sheet.getSheetId(), range: "B2:D4" }]);
    await reshape(api, workbook, undefined, "insert_rows", { at: 1, count: 2 });
    const read = readRange(workbook, target);
    assert.deepEqual(read, { state: "found", sheet: { id: sheet.getSheetId(), name: sheet.getSheetName() }, range: "B4:D6", headers: catalog[0], rows: catalog.slice(1) });
    const added = await appendRecord(api, workbook, target, { "Device Name": "Tripod", Availability: "Free" });
    assert.equal(added.state === "appended" && added.range, "B4:D7");
    assert.deepEqual((readRange(workbook, target) as { rows: unknown[][] }).rows.at(-1), ["Tripod", "Free", null]);
    assert.deepEqual(readRange(workbook, { sheet: sheet.getSheetId(), table: "no-such-table" }), { state: "missing", missing: "table" });
  });
});

test("a column the last record computes is computed in the new record too, and a record can be worked out without being kept (S3)", async () => {
  await inWorkbook(async (api, workbook) => {
    await writeRows(api, workbook, undefined, "A1", [["Device", "Days", "Rate", "Cost"], ["Laptop", 2, 10, "=B2*C2"]]);
    await writeRows(api, workbook, undefined, "F1", [["Booked days"], ["=SUM(B2:B10)"]]);
    const named = nameRange(workbook, { range: "A1:D2", name: "Quotes" });
    const target = { sheet: named.sheet.id, name: named.name.id };
    const sheet = workbook.getSheets()[0];

    // Trying works the record out with the sheet's own formulas, and the rest of the workbook with it.
    const tried = await tryRecord(api, workbook, target, { Device: "Tripod", Days: 4, Rate: 2 });
    assert.equal(tried.state, "tried");
    if (tried.state !== "tried") return;
    assert.deepEqual([tried.row, tried.range, tried.record], [3, "A1:D3", { Device: "Tripod", Days: 4, Rate: 2, Cost: 8 }], "the column the last record computes is computed in the new one");
    assert.deepEqual(tried.rows, [["Laptop", 2, 10, 20], ["Tripod", 4, 2, 8]]);
    assert.equal(sheet.getRange(2, 3, 1, 1).getFormulas()[0][0], "=B3*C3", "the formula moves down with the row");
    assert.equal(sheet.getRange(1, 5, 1, 1).getValues()[0][0], 6, "formulas elsewhere that read the range are worked out again");

    // An append does the same and answers what the formula worked out; a value sent for the column is text, never a formula.
    const added = await appendRecord(api, workbook, target, { Device: "Lamp", Days: 1, Rate: 7 });
    assert.deepEqual(added.state === "appended" && [added.row, added.record.Cost], [4, 7]);
    const text = await tryRecord(api, workbook, target, { Device: "Camera", Days: 3, Rate: 5, Cost: "=1+1" });
    assert.deepEqual(text.state === "tried" && text.record, { Device: "Camera", Days: 3, Rate: 5, Cost: "=1+1" });
    assert.equal(sheet.getRange(4, 3, 1, 1).getFormulas()[0][0], "");
  });
});
