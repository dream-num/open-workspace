import type { Capability } from "@open-workspace/server-core/capabilities";
import { capability, command, id, kinds, present, query } from "./define.ts";
import type { ToolKit } from "./kit.ts";
import { appendRecord, listRanges, nameRange, readRange, removeName, tryRecord, type RangeTarget } from "./ranges.ts";
import type { UnitKind } from "./session.ts";
import { openWorkbook, previewOf, type Workbook } from "./sheets.ts";

/*
 * The tools for the parts of a spreadsheet that keep their place through edits (ranges.ts): what a workbook offers to
 * bind to, reading a named range or a table as headers and records, adding one record after its last row, and keeping
 * a block picked by its addresses as a named range. They are how a Site bound to a sheet reaches it (modules/sites,
 * S2): the sites module runs them through the catalog's pipeline as whoever is looking at the page, so the answer is
 * that person's, by Drive's rules for the file, and the sheet engine stays in this module. Any other program may use
 * them the same way. A record can also be worked out without being kept (office.range.try), for a visitor who tries values
 * before submitting them (S3): the workbook is opened to read and let go of unsaved.
 */

const workbooks: UnitKind<Workbook> = {
  type: kinds.sheet,
  open: (api, file, snapshot) => openWorkbook(api, file.id, file.name, snapshot),
  save: (workbook) => workbook.save(),
  preview: previewOf,
};

const sheetId = { type: "string", minLength: 1, description: "The worksheet's id, as office.range.list gives it. It stays when the worksheet is renamed." };
const nameId = { type: "string", minLength: 1, description: "The named range's id, as office.range.list or office.range.name give it. It stays when the range is renamed. Give this or table, one of the two." };
const tableId = { type: "string", minLength: 1, description: "The table's id, as office.range.list gives it. Give this or name, one of the two." };
const targetProperties = { id, sheet: sheetId, name: nameId, table: tableId };
const sheetRef = { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } } };
const missing = { enum: ["sheet", "name", "table"], description: "For state missing: what was deleted, the worksheet, the named range or the table." };
const cell = { type: ["string", "number", "boolean", "null"] };

type Target = { id: string } & RangeTarget;
const targetOf = ({ sheet, name, table }: Target): RangeTarget => ({ sheet, ...(name !== undefined ? { name } : {}), ...(table !== undefined ? { table } : {}) });

export function rangeTools(kit: ToolKit): Capability[] {
  return [
    capability<{ id: string }>({
      ...query, id: "office.range.list",
      acts: [{ act: "read", resource: "drive.file", target: "id" }],
      description: "Lists what in a spreadsheet keeps its place when rows and columns are inserted or deleted: its worksheets, named ranges and tables, each with an id that stays through a rename and the cells it covers now. A cell address such as A5:C20 drifts when a row is inserted above it; bind to one of these instead.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id } },
      output: {
        type: "object", required: ["sheets", "names", "tables"],
        properties: {
          sheets: { type: "array", items: sheetRef },
          names: { type: "array", items: { type: "object", required: ["id", "name", "sheet", "range"], properties: { id: { type: "string" }, name: { type: "string" }, sheet: { type: ["string", "null"], description: "The worksheet's id, or null for a name that is not a block of cells." }, range: { type: ["string", "null"] } } } },
          tables: { type: "array", items: { type: "object", required: ["id", "name", "sheet", "range"], properties: { id: { type: "string" }, name: { type: "string" }, sheet: { type: "string" }, range: { type: "string" } } } },
        },
      },
    }, async ({ id: given }, context) => kit.read(context, await kit.fileOf(context, given, "sheet"), workbooks, (_api, workbook) => listRanges(workbook))),
    capability<Target>({
      ...query, id: "office.range.read",
      acts: [{ act: "read", resource: "drive.file", target: "id" }],
      description: "Reads a named range or a table of a spreadsheet by ids: its first row as headers and the rows below as records, formulas worked out, wherever it is now. Answers state missing, with what is gone, when the worksheet, the named range or the table was deleted.",
      input: { type: "object", required: ["id", "sheet"], additionalProperties: false, properties: targetProperties },
      output: {
        type: "object", required: ["state"],
        properties: {
          state: { enum: ["found", "missing"] }, missing, sheet: sheetRef, range: { type: "string", description: "Where it is now, such as A3:C5. An address to show, not to keep." },
          headers: { type: "array", items: { type: "string" } }, rows: { type: "array", items: { type: "array", items: cell } },
        },
      },
    }, async (input, context) => kit.read(context, await kit.fileOf(context, input.id, "sheet"), workbooks, (_api, workbook) => readRange(workbook, targetOf(input)))),
    capability<Target & { record: Record<string, unknown>; stamp?: string[] }>({
      ...command, id: "office.range.append", idempotent: false,
      acts: [{ act: "edit", resource: "drive.file", target: "id" }],
      description: "Adds one record after the last row of a named range or a table, which grows to hold it; what stands right under it moves down. Values are given by header. Text is kept as text, also when it starts with =. Headers named in stamp take the server's time. Needs edit access to the spreadsheet; the change is the caller's, and people with it open see it arrive. Answers with the record as written and its row.",
      input: {
        type: "object", required: ["id", "sheet", "record"], additionalProperties: false,
        properties: {
          ...targetProperties,
          record: { type: "object", description: "The record's values by header: text, a number, true or false. A header left out stays empty.", additionalProperties: cell },
          stamp: { type: "array", maxItems: 20, items: { type: "string" }, description: "Headers the server fills with the time of the change, as an ISO 8601 timestamp." },
        },
      },
      output: {
        type: "object", required: ["state"],
        properties: {
          state: { enum: ["appended", "missing"] }, missing, sheet: sheetRef, range: { type: "string" }, headers: { type: "array", items: { type: "string" } },
          row: { type: "integer", description: "The row the record is in, counted from 1." }, record: { type: "object", additionalProperties: cell },
        },
      },
    }, async (input, context) => kit.change(context, "office.range.append", await kit.fileOf(context, input.id, "sheet"), workbooks,
      (api, workbook) => appendRecord(api, workbook, targetOf(input), input.record, input.stamp ?? []))),
    capability<Target & { record: Record<string, unknown>; stamp?: string[] }>({
      ...query, id: "office.range.try",
      acts: [{ act: "preview", resource: "drive.file", target: "id" }],
      description: "Works out a record without saving it: as office.range.append would add it after the last row of a named range or a table, with the formulas the last record holds carried into the new row, then the formulas worked out and the range read as it would then be. Nothing is kept and nobody else sees it. Needs only read access to the spreadsheet. Answers the headers, the rows with the record among them, the row it would be in and the record as it would be written.",
      input: {
        type: "object", required: ["id", "sheet", "record"], additionalProperties: false,
        properties: {
          ...targetProperties,
          record: { type: "object", description: "The record's values by header: text, a number, true or false. Text is kept as text, also when it starts with =.", additionalProperties: cell },
          stamp: { type: "array", maxItems: 20, items: { type: "string" }, description: "Headers that would take the server's time." },
        },
      },
      output: {
        type: "object", required: ["state"],
        properties: {
          state: { enum: ["tried", "missing"] }, missing, sheet: sheetRef, range: { type: "string" }, headers: { type: "array", items: { type: "string" } },
          rows: { type: "array", items: { type: "array", items: cell }, description: "The rows below the headers as they would be, formulas worked out." },
          row: { type: "integer", description: "The row the record would be in, counted from 1." }, record: { type: "object", additionalProperties: cell },
        },
      },
    }, async (input, context) => kit.read(context, await kit.fileOf(context, input.id, "sheet"), workbooks,
      (api, workbook) => tryRecord(api, workbook, targetOf(input), input.record, input.stamp ?? []))),
    capability<{ id: string; sheet?: string; range: string; name?: string }>({
      ...command, id: "office.range.name", idempotent: false,
      acts: [{ act: "edit", resource: "drive.file", target: "id", undo: "office.range.remove" }],
      description: "Keeps a block of cells picked by its addresses, such as A5:C20, as a named range of the workbook, so that it follows rows and columns inserted or deleted. Answers with the worksheet's id and the named range's id, which are what to bind to. Needs edit access to the spreadsheet.",
      input: {
        type: "object", required: ["id", "range"], additionalProperties: false,
        properties: {
          id, sheet: { type: "string", description: "The worksheet's name. Left out, it is the first one." },
          range: { type: "string", description: "The block, such as A5:C20. Its first row is the headers." },
          name: { type: "string", description: "A name for it: letters, digits and underscores, not a cell's address. Left out, one is made." },
        },
      },
      output: { type: "object", required: ["sheet", "name", "range"], properties: { sheet: sheetRef, name: sheetRef, range: { type: "string" } } },
    }, async ({ id: given, sheet, range, name }, context) => kit.change(context, "office.range.name", await kit.fileOf(context, given, "sheet"), workbooks,
      (_api, workbook) => nameRange(workbook, { sheet: present(sheet), range, name: present(name) }))),
    capability<{ id: string; name: string }>({
      ...command, id: "office.range.remove", idempotent: false,
      acts: [{ act: "edit", resource: "drive.file", target: "id" }],
      description: "Takes a named range out of a workbook, by its id. Its cells stay as they are. Whatever was bound to the name, such as a Site's list, then needs to be bound again. Needs edit access to the spreadsheet.",
      input: { type: "object", required: ["id", "name"], additionalProperties: false, properties: { id, name: { type: "string", minLength: 1, description: "The named range's id, as office.range.list gives it." } } },
      output: { type: "object", required: ["removed"], properties: { removed: sheetRef } },
    }, async ({ id: given, name }, context) => kit.change(context, "office.range.remove", await kit.fileOf(context, given, "sheet"), workbooks,
      (_api, workbook) => removeName(workbook, name))),
  ];
}
