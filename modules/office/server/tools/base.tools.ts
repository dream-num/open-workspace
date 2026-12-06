import { WorkspaceError } from "@open-workspace/core/errors";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { BaseRecordLocks } from "@open-workspace/server-core/office-tables";
import { baseChanges, fieldTypes, MOST, openBase, PAGE, previewOf, readTable, reshapeBase, writeRecords, type Base, type BaseChange, type RecordInput } from "./bases.ts";
import { findLockedTargetRecords, readLockedRecords } from "./forms-port.ts";
import { capability, command, id, kinds, present, query } from "./define.ts";
import type { ToolKit } from "./kit.ts";
import type { UnitKind } from "./session.ts";

/* The tools for smart tables (T1): what a person does in a Base's grid, its tables and its fields. */

const snapshotOf = new WeakMap<Base, unknown>();

const bases: UnitKind<Base> = {
  type: kinds.base,
  open: (api, file, snapshot) => {
    const unit = openBase(api, file.id, file.name, snapshot);
    snapshotOf.set(unit, snapshot);
    return unit;
  },
  save: (base) => base.save(),
  preview: previewOf,
};

const table = { type: "string", description: "The table, by its name or id. Left out, it is the first table." };
const tables = {
  type: "array", description: "Every table of the smart table, with how many records it holds.",
  items: { type: "object", required: ["id", "name", "records"], properties: { id: { type: "string" }, name: { type: "string" }, records: { type: "integer" } } },
};
const fields = {
  type: "array", description: "The table's fields, in the order its grid shows them.",
  items: {
    type: "object", required: ["id", "name", "type"],
    properties: {
      id: { type: "string" }, name: { type: "string" }, type: { type: "string", description: "text, number, singleSelect, multiSelect, date, checkbox and the others." },
      primary: { type: "boolean", description: "The field that names a record." }, options: { type: "array", items: { type: "string" }, description: "A select field's options." },
    },
  },
};
const record = {
  type: "object", required: ["id", "values"],
  properties: {
    id: { type: "string" },
    values: { type: "object", description: "By field name: text, a number, true or false, an option's name, a list of names for a multiple select, a date as 2026-11-22. Empty fields are left out." },
  },
};

export function baseTools(kit: ToolKit, baseRecordLocks?: () => BaseRecordLocks | undefined): Capability[] {
  return [
    capability<{ id: string; table?: string; offset?: number; limit?: number }>({
      ...query, id: "office.base.read",
      acts: [{ act: "read", resource: "drive.file", target: "id" }],
      description: `Reads a smart table: its tables, the fields of one table and a page of its records in the order of its first view, each record with its id and its values by field name. Answers ${PAGE} records unless limit says otherwise, with the total and whether more follow; offset reads on.`,
      input: {
        type: "object", required: ["id"],
        properties: {
          id, table,
          offset: { type: "integer", minimum: 0, description: "How many records to pass over. Left out, 0." },
          limit: { type: "integer", minimum: 1, maximum: MOST, description: `How many records to read. Left out, ${PAGE}.` },
        },
      },
      output: {
        type: "object", required: ["name", "tables", "table", "fields", "records", "total", "offset", "hasMore"],
        properties: {
          name: { type: "string" }, tables, table: { type: "string" }, fields, records: { type: "array", items: record },
          total: { type: "integer" }, offset: { type: "integer" }, hasMore: { type: "boolean" },
        },
      },
    }, async ({ id: given, table: which, offset, limit }, context) => {
      const file = await kit.fileOf(context, given, "base");
      return kit.read(context, file, bases, (_api, base) => readTable(base, present(which), { offset, limit }));
    }),
    capability<{ id: string; table?: string; records?: RecordInput[]; delete?: string[] }>({
      ...command, id: "office.base.write", idempotent: false,
      acts: [{ act: "edit", resource: "drive.file", target: "id" }],
      description: "Writes records of a smart table: a record without an id is added, one with an id has the fields given changed, and the ids in delete are removed. Values are by field name: text, a number, true or false, an option's name, a list of option names for a multiple select, a date as 2026-11-22 or 2026-11-22T14:30, or null to empty a field. Every value is checked before anything is written. Answers with the records written as they are now.",
      input: {
        type: "object", required: ["id"],
        properties: {
          id, table,
          records: {
            type: "array", maxItems: MOST, description: "The records to add or change.",
            items: { type: "object", required: ["values"], properties: { id: { type: "string", description: "The record to change. Left out, a record is added." }, values: { type: "object", description: "The values, by field name." } } },
          },
          delete: { type: "array", items: { type: "string" }, description: "The ids of records to delete." },
        },
      },
      output: {
        type: "object", required: ["table", "records", "deleted"],
        properties: { table: { type: "string" }, records: { type: "array", items: record }, deleted: { type: "array", items: { type: "string" } } },
      },
    }, async ({ id: given, table: which, records, delete: remove }, context) => {
      const file = await kit.fileOf(context, given, "base");
      return kit.change(context, "office.base.write", file, bases, async (_api, base) => {
        const snapshot = snapshotOf.get(base) ?? base.save();
        const tables = base.getTables();
        const tableName = present(which);
        const targetTable = tableName === undefined
          ? tables[0]
          : (base.getTableById(tableName) ?? base.getTableByName(tableName) ?? tables.find((t) => t.getName().toLowerCase() === tableName.toLowerCase()));
        if (targetTable) {
          const snapLocked = findLockedTargetRecords(snapshot, targetTable.getId(), records ?? [], remove ?? []);
          const dbLocked = await baseRecordLocks?.()?.lockedRecordIds(context.workspace, file.id, targetTable.getId()) ?? [];
          const dbLockedSet = new Set(dbLocked);
          const touched = [
            ...(records ?? []).map((r) => r.id).filter((recId): recId is string => typeof recId === "string"),
            ...(remove ?? []),
          ];
          const hit = snapLocked[0] ?? touched.find((recId) => dbLockedSet.has(recId));
          if (hit) {
            throw new WorkspaceError("forbidden", `Record ${hit} is locked read-only (graded quiz or closed form) and cannot be edited or deleted.`);
          }
        }
        return writeRecords(base, tableName, records, remove);
      });
    }),
    capability<{ id: string; change: BaseChange; table?: string; field?: string; name?: string; type?: string; options?: string[] }>({
      ...command, id: "office.base.reshape", idempotent: false,
      acts: [{ act: "edit", resource: "drive.file", target: "id" }],
      description: `Changes the shape of a smart table: add_table, rename_table and delete_table change its tables; add_field adds a field of a type (${fieldTypes.join(", ")}) with its options for a select; rename_field and delete_field change a field; add_options adds options to a select field. Answers with every table and the fields of the table changed.`,
      input: {
        type: "object", required: ["id", "change"],
        properties: {
          id, change: { type: "string", enum: [...baseChanges] }, table,
          field: { type: "string", description: "For a change to a field: its name or id." },
          name: { type: "string", description: "For add_table, rename_table, add_field and rename_field: the new name." },
          type: { type: "string", enum: [...fieldTypes], description: "For add_field. Left out, text." },
          options: { type: "array", items: { type: "string" }, description: "For add_field of a select, and add_options: the options' names." },
        },
      },
      output: { type: "object", required: ["tables", "table", "fields"], properties: { tables, table: { type: "string" }, fields } },
    }, async ({ id: given, change, table: which, field, name, type, options }, context) => {
      const file = await kit.fileOf(context, given, "base");
      return kit.change(context, "office.base.reshape", file, bases, async (_api, base) => {
        const tableName = present(which);
        if (change === "delete_table" || change === "delete_field") {
          const snapshot = snapshotOf.get(base) ?? base.save();
          const tables = base.getTables();
          const targetTable = tableName === undefined
            ? tables[0]
            : (base.getTableById(tableName) ?? base.getTableByName(tableName) ?? tables.find((t) => t.getName().toLowerCase() === tableName.toLowerCase()));
          if (targetTable) {
            const snapLocked = readLockedRecords(snapshot)[targetTable.getId()] ?? [];
            const dbLocked = await baseRecordLocks?.()?.lockedRecordIds(context.workspace, file.id, targetTable.getId()) ?? [];
            if (snapLocked.length > 0 || dbLocked.length > 0) {
              throw new WorkspaceError("forbidden", `Cannot ${change} on table "${targetTable.getName()}" while it contains locked form response records.`);
            }
          }
        }
        return reshapeBase(base, change, { table: tableName, field, name, type, options });
      });
    }),
  ];
}
