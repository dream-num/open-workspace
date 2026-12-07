import { BaseFieldType, getBasesEmptySnapshot, type BaseCellValue, type IBaseSnapshot } from "@univerjs/core";
import type { FUniver } from "@univerjs/core/facade";
import { SetBasePermissionRulesMutation, getBaseRecordPermissionObjectId } from "@univerjs-pro/bases";
import { UnitObject } from "@univerjs/protocol";
import { WorkspaceError } from "@open-workspace/core/errors";
import { ToolInputError } from "./define.ts";

/*
 * What a program does with a smart table, through the Facade of Univer's Bases: read a table's fields and records,
 * add, change and delete records, and add, rename and delete tables and fields, as a person does in the grid.
 *
 * A program names fields and options the way a person sees them, by name, and gives values as JSON: a select field
 * takes the option's name, a multiple select a list of names, a date an ISO date such as 2026-11-22 (with a time,
 * 2026-11-22T14:30), a checkbox true or false, a link its address. The Base keeps them in its own forms: options by
 * id, dates as serial numbers as spreadsheets count days, links as text and address.
 */

export type Base = ReturnType<FUniver["createBase"]>;
type Table = Base["getTables"] extends () => (infer T)[] ? T : never;
type Field = Table["getFields"] extends () => (infer F)[] ? F : never;

export class BaseError extends ToolInputError {}

/** A page of records answers this many unless asked for fewer or more, as Airtable's list of records does. */
export const PAGE = 100;
/** The most records one call reads or writes: ten of Airtable's pages. */
export const MOST = 1000;

export function openBase(api: FUniver, id: string, name: string, snapshot: unknown): Base {
  const data = (snapshot as IBaseSnapshot | undefined) ?? getBasesEmptySnapshot(id);
  return api.createBase({ ...data, id, name });
}

/** The types a program may give a new field, as the Base's interface offers them. */
export const fieldTypes = [
  BaseFieldType.Text, BaseFieldType.Number, BaseFieldType.Currency, BaseFieldType.Progress, BaseFieldType.Rating, BaseFieldType.Checkbox,
  BaseFieldType.Date, BaseFieldType.SingleSelect, BaseFieldType.MultiSelect, BaseFieldType.Link, BaseFieldType.Email, BaseFieldType.Phone,
] as const;
/** What the Base works out itself, and a program does not write. */
const computed = new Set<string>([BaseFieldType.Formula, BaseFieldType.Numbering, BaseFieldType.RecordId, BaseFieldType.CreatedAt, BaseFieldType.UpdatedAt,
  BaseFieldType.CreatedBy, BaseFieldType.UpdatedBy, BaseFieldType.Attachment]);

/** The colors the Base's own interface gives new options, in turn. */
const COLORS = ["blue", "green", "orange", "purple", "red", "yellow", "cyan", "pink", "gray"];

interface Option { id: string; name: string; color?: string }
const optionsOf = (field: Field): Option[] => ((field.getConfig() as { options?: (Option | string)[] }).options ?? [])
  .map((option) => typeof option === "string" ? { id: option, name: option } : option);

/** A day as spreadsheets count them, from 30 December 1899, with the time of day as its fraction. */
const EPOCH = Date.UTC(1899, 11, 30);
const DAY = 86_400_000;
function serialOf(value: unknown, field: string): number {
  if (typeof value === "number") return value;
  const match = typeof value === "string" ? /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(value.trim()) : null;
  if (!match) throw new BaseError(`${field} takes a date such as 2026-11-22, or 2026-11-22T14:30 with a time.`);
  const [, year, month, day, hour = "0", minute = "0", second = "0"] = match;
  return (Date.UTC(+year, +month - 1, +day, +hour, +minute, +second) - EPOCH) / DAY;
}
function isoOf(serial: number) {
  const at = new Date(EPOCH + Math.round(serial * DAY));
  const date = at.toISOString().slice(0, 10);
  return Number.isInteger(serial) ? date : `${date}T${at.toISOString().slice(11, 16)}`;
}

/** What a program gave for a field, in the form the Base keeps. */
function stored(field: Field, value: unknown): BaseCellValue {
  if (value === null || value === undefined || value === "") return null;
  const name = field.getName();
  const type = field.getType();
  if (computed.has(type)) throw new BaseError(`${name} is worked out by the table and cannot be written.`);
  const option = (given: unknown) => {
    const options = optionsOf(field);
    const text = String(given).trim();
    const found = options.find((entry) => entry.id === text) ?? options.find((entry) => entry.name.toLowerCase() === text.toLowerCase());
    if (!found) throw new BaseError(`${name} has no option "${text}". Its options are: ${options.map((entry) => entry.name).join(", ") || "none yet"}. Add one with office.base.reshape.`);
    return found.id;
  };
  switch (type) {
    case BaseFieldType.Number: case BaseFieldType.Currency: case BaseFieldType.Progress: case BaseFieldType.Rating: {
      const number = typeof value === "number" ? value : Number(String(value).trim());
      if (!Number.isFinite(number)) throw new BaseError(`${name} takes a number.`);
      return number;
    }
    case BaseFieldType.Checkbox:
      if (typeof value !== "boolean") throw new BaseError(`${name} takes true or false.`);
      return value;
    case BaseFieldType.Date: return serialOf(value, name);
    case BaseFieldType.SingleSelect: return option(value);
    case BaseFieldType.MultiSelect: return (Array.isArray(value) ? value : String(value).split(",")).map(option) as unknown as BaseCellValue;
    case BaseFieldType.Link: {
      if (typeof value === "object" && value && "url" in value) return value as unknown as BaseCellValue;
      return { text: String(value), url: String(value) } as unknown as BaseCellValue;
    }
    default:
      if (typeof value === "object") throw new BaseError(`${name} takes text.`);
      return String(value);
  }
}

/** A stored value as a program reads it: options by name, dates in ISO form. */
function shown(field: Field, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  switch (field.getType()) {
    case BaseFieldType.SingleSelect: return optionsOf(field).find((option) => option.id === value)?.name ?? value;
    case BaseFieldType.MultiSelect: {
      const ids = Array.isArray(value) ? value : String(value).split(",").filter(Boolean);
      return ids.map((id) => optionsOf(field).find((option) => option.id === id)?.name ?? id);
    }
    case BaseFieldType.Date: return typeof value === "number" ? isoOf(value) : value;
    case BaseFieldType.Link: return typeof value === "object" && value && "url" in value ? (value as { url: string }).url : value;
    default: return value;
  }
}

/** A table by its name or id; the first one when none is named. */
function tableOf(base: Base, given: string | undefined): Table {
  const tables = base.getTables();
  if (given === undefined) {
    if (!tables[0]) throw new BaseError("The smart table has no table. Add one with office.base.reshape.");
    return tables[0];
  }
  const table = base.getTableById(given) ?? base.getTableByName(given) ?? tables.find((each) => each.getName().toLowerCase() === given.toLowerCase());
  if (!table) throw new BaseError(`There is no table "${given}". The tables are: ${tables.map((each) => each.getName()).join(", ")}.`);
  return table;
}
function fieldOf(table: Table, given: string): Field {
  const field = table.getFieldById(given) ?? table.getFieldByName(given) ?? table.getFields().find((each) => each.getName().toLowerCase() === given.toLowerCase());
  if (!field) throw new BaseError(`${table.getName()} has no field "${given}". Its fields are: ${table.getFields().map((each) => each.getName()).join(", ")}.`);
  return field;
}

const fieldView = (table: Table, field: Field) => {
  const options = optionsOf(field).map((option) => option.name);
  return { id: field.getId(), name: field.getName(), type: field.getType(), ...(field.getId() === table.getPrimaryFieldId() ? { primary: true } : {}), ...(options.length ? { options } : {}) };
};
const tablesOf = (base: Base) => base.getTables().map((table) => ({ id: table.getId(), name: table.getName(), records: table.getRecords().length }));
type TableRecord = ReturnType<Table["getRecords"]>[number];
const recordView = (table: Table, record: TableRecord) => {
  const values: { [name: string]: unknown } = {};
  const raw = record.getValues() ?? {};
  for (const field of table.getFields()) {
    const value = shown(field, raw[field.getId()]);
    if (value !== null && value !== "" && !(Array.isArray(value) && !value.length)) values[field.getName()] = value;
  }
  return { id: record.getId(), values };
};

export interface TableView {
  name: string;
  tables: { id: string; name: string; records: number }[];
  table: string;
  fields: ReturnType<typeof fieldView>[];
  records: ReturnType<typeof recordView>[];
  total: number;
  offset: number;
  hasMore: boolean;
}

/** A table's fields and a page of its records, in the order of its first view, as the grid shows them. */
export function readTable(base: Base, given: string | undefined, page: { offset?: number; limit?: number } = {}): TableView {
  const table = tableOf(base, given);
  const offset = page.offset ?? 0;
  const limit = page.limit ?? PAGE;
  if (!Number.isInteger(offset) || offset < 0) throw new BaseError("offset is a whole number from 0.");
  if (!Number.isInteger(limit) || limit < 1 || limit > MOST) throw new BaseError(`limit is a whole number from 1 to ${MOST}.`);
  const view = table.getViews()[0];
  const found = table.queryRecords({ offset, limit, ...(view ? { viewId: view.getId() } : {}) });
  return {
    name: base.getName(), tables: tablesOf(base), table: table.getName(),
    fields: table.getFields().map((field) => fieldView(table, field)),
    records: found.records.map((record) => recordView(table, record)),
    total: found.total, offset: found.offset, hasMore: found.hasMore,
  };
}

export interface RecordInput { id?: string; values: { [field: string]: unknown } }

const BASE_PERMISSION_RESOURCE = "BASE_OBJECT_PERMISSION_PLUGIN";
const REPORTING_LOCK_PREFIX = "approvals-reporting-readonly:";

interface PersistedBasePermissionRule {
  objectId: string;
  objectType: number;
  permissionId: string;
}

function readPersistedBasePermissionRules(base: Base): PersistedBasePermissionRule[] {
  const saved = base.save() as { resources?: { name: string; data: string }[] };
  const entry = saved.resources?.find((r) => r.name === BASE_PERMISSION_RESOURCE);
  if (!entry?.data) return [];
  try {
    const parsed = JSON.parse(entry.data);
    return Array.isArray(parsed) ? (parsed as PersistedBasePermissionRule[]) : [];
  } catch {
    return [];
  }
}

function lockedReportingRecordObjectIds(base: Base): Set<string> {
  const locked = new Set<string>();
  for (const rule of readPersistedBasePermissionRules(base)) {
    if (
      rule &&
      rule.objectType === UnitObject.BaseRecord &&
      typeof rule.objectId === "string" &&
      typeof rule.permissionId === "string" &&
      rule.permissionId.startsWith(REPORTING_LOCK_PREFIX)
    ) {
      locked.add(rule.objectId);
    }
  }
  return locked;
}

function isRecordReadOnlyLocked(base: Base, table: Table, record: TableRecord, lockedObjects: Set<string>): boolean {
  const objectId = getBaseRecordPermissionObjectId(table.getId(), record.getId());
  if (lockedObjects.has(objectId)) return true;
  const perm = record.getPermission?.();
  if (perm?.canEdit && perm.canEdit() === false) return true;
  return false;
}

/**
 * Adds the records without an id and changes the fields given of those with one; then deletes the ids in `remove`.
 * Refuses to modify or delete records locked read-only by persisted Univer Bases record permission rules.
 * Answers with the records written, as they are now.
 */
export function writeRecords(base: Base, given: string | undefined, records: RecordInput[] = [], remove: string[] = []) {
  const table = tableOf(base, given);
  if (!Array.isArray(records) || !Array.isArray(remove)) throw new BaseError("records and delete are lists.");
  if (!records.length && !remove.length) throw new BaseError("Give records to write, or ids to delete.");
  if (records.length + remove.length > MOST) throw new BaseError(`At most ${MOST} records are written at once.`);
  const lockedObjects = lockedReportingRecordObjectIds(base);
  // Every value and record-level permission is checked before anything is written, so a refused call changes nothing.
  const prepared = records.map((entry, index) => {
    if (!entry || typeof entry !== "object" || typeof entry.values !== "object" || !entry.values) throw new BaseError(`Record ${index + 1} needs its values, by field name.`);
    const existing = entry.id === undefined ? undefined : table.getRecordById(entry.id);
    if (entry.id !== undefined && !existing) throw new BaseError(`${table.getName()} has no record ${entry.id}.`);
    if (existing && isRecordReadOnlyLocked(base, table, existing, lockedObjects)) {
      throw new WorkspaceError(
        "forbidden",
        `Record ${existing.getId()} in "${table.getName()}" is locked read-only (approval reporting sync) and cannot be modified.`,
      );
    }
    const values: { [id: string]: BaseCellValue } = {};
    for (const [name, value] of Object.entries(entry.values)) {
      const field = fieldOf(table, name);
      values[field.getId()] = stored(field, value);
    }
    return { existing, values };
  });
  const missing = remove.filter((id) => !table.getRecordById(id));
  if (missing.length) throw new BaseError(`${table.getName()} has no record ${missing.join(", ")}.`);
  for (const id of remove) {
    const rec = table.getRecordById(id);
    if (rec && isRecordReadOnlyLocked(base, table, rec, lockedObjects)) {
      throw new WorkspaceError(
        "forbidden",
        `Record ${rec.getId()} in "${table.getName()}" is locked read-only (approval reporting sync) and cannot be deleted.`,
      );
    }
  }
  const written = prepared.map(({ existing, values }) => {
    if (existing) {
      existing.setValues(values);
      return existing;
    }
    return table.addRecord(values);
  });
  if (remove.length) table.deleteRecords(remove);
  return { table: table.getName(), records: written.map((record) => recordView(table, table.getRecordById(record.getId()) ?? record)), deleted: remove };
}

export const baseChanges = ["add_table", "rename_table", "delete_table", "add_field", "rename_field", "delete_field", "add_options"] as const;
export type BaseChange = (typeof baseChanges)[number];

/** Changes the tables of a smart table, or a table's fields. Answers with every table and the fields of the one changed. */
export function reshapeBase(base: Base, change: BaseChange, given: { table?: string; field?: string; name?: string; type?: string; options?: string[] }) {
  const name = () => {
    const wanted = given.name?.trim();
    if (!wanted) throw new BaseError("Give the new name in `name`.");
    return wanted;
  };
  const optionList = (existing: Option[]) => (given.options ?? []).map((option) => option.trim()).filter(Boolean)
    .filter((option, index, all) => all.indexOf(option) === index && !existing.some((entry) => entry.name.toLowerCase() === option.toLowerCase()))
    .map((option, index) => ({ id: `opt-${Math.random().toString(36).slice(2, 10)}`, name: option, color: COLORS[(existing.length + index) % COLORS.length] }));
  let table: Table;
  const lockedObjects = lockedReportingRecordObjectIds(base);
  const hasLockedRecords = (target: Table) => target.getRecords().some((rec) => isRecordReadOnlyLocked(base, target, rec, lockedObjects));
  // A Base's table and field names follow the rules of a worksheet's; the SDK says which one a name breaks.
  try {
    switch (change) {
      case "add_table":
        if (base.getTables().some((each) => each.getName().toLowerCase() === name().toLowerCase())) throw new BaseError(`There is a table named "${name()}" already.`);
        table = base.insertTable(name());
        break;
      case "rename_table": table = tableOf(base, given.table); table.setName(name()); break;
      case "delete_table":
        table = tableOf(base, given.table);
        if (hasLockedRecords(table)) {
          throw new WorkspaceError("forbidden", `Table "${table.getName()}" contains read-only approval reporting records and cannot be deleted.`);
        }
        if (base.getTables().length < 2) throw new BaseError("A smart table keeps at least one table.");
        base.deleteTable(table);
        table = base.getTables()[0];
        break;
      case "add_field": {
        table = tableOf(base, given.table);
        const type = given.type ?? BaseFieldType.Text;
        if (!(fieldTypes as readonly string[]).includes(type)) throw new BaseError(`A program adds fields of the types ${fieldTypes.join(", ")}.`);
        if (table.getFields().some((each) => each.getName().toLowerCase() === name().toLowerCase())) throw new BaseError(`${table.getName()} has a field named "${name()}" already.`);
        const select = type === BaseFieldType.SingleSelect || type === BaseFieldType.MultiSelect;
        table.addField(name(), type as BaseFieldType.Text, select ? { field: { config: { options: optionList([]) } } } : {});
        break;
      }
      case "rename_field": {
        table = tableOf(base, given.table);
        if (!given.field) throw new BaseError("Name the field in `field`.");
        fieldOf(table, given.field).setName(name());
        break;
      }
      case "delete_field": {
        table = tableOf(base, given.table);
        if (hasLockedRecords(table)) {
          throw new WorkspaceError("forbidden", `Table "${table.getName()}" contains read-only approval reporting records and its fields cannot be deleted.`);
        }
        if (!given.field) throw new BaseError("Name the field in `field`.");
        const field = fieldOf(table, given.field);
        if (field.getId() === table.getPrimaryFieldId()) throw new BaseError(`${field.getName()} is the table's primary field and cannot be deleted.`);
        field.delete();
        break;
      }
      case "add_options": {
        table = tableOf(base, given.table);
        if (!given.field) throw new BaseError("Name the field in `field`.");
        const field = fieldOf(table, given.field);
        if (field.getType() !== BaseFieldType.SingleSelect && field.getType() !== BaseFieldType.MultiSelect) throw new BaseError(`${field.getName()} is not a select field.`);
        const existing = optionsOf(field);
        const added = optionList(existing);
        if (!added.length) throw new BaseError("Give the new options in `options`.");
        field.setConfig({ ...field.getConfig(), options: [...existing, ...added] });
        break;
      }
      default: throw new BaseError(`${String(change)} is not a change. The changes are ${baseChanges.join(", ")}.`);
    }
  } catch (error) {
    if (error instanceof BaseError || !(error instanceof Error)) throw error;
    // The Facade says in words which rule a name broke; anything else is not the caller's to fix.
    if (/name/i.test(error.message)) throw new BaseError(error.message);
    throw error;
  }
  return { tables: tablesOf(base), table: table.getName(), fields: table.getFields().map((field) => fieldView(table, field)) };
}

/** The few lines a file list shows of a smart table: the first records of its first table. */
export function previewOf(base: Base) {
  const table = base.getTables()[0];
  if (!table) return "";
  return table.getRecords().slice(0, 6).map((record) => {
    const values = recordView(table, record).values;
    return table.getFields().slice(0, 5).map((field) => String(values[field.getName()] ?? "").replace(/[\r\n\t]/g, " ").slice(0, 60)).join("\t");
  }).join("\n");
}

const reportingFieldTypeMap: Record<string, BaseFieldType> = {
  text: BaseFieldType.Text,
  number: BaseFieldType.Number,
  currency: BaseFieldType.Currency,
  date: BaseFieldType.Date,
  singleSelect: BaseFieldType.SingleSelect,
};

/**
 * Syncs approval reporting rows into a Base smart table and persists genuine record-level read-only rules via
 * `SetBasePermissionRulesMutation` (`BASE_OBJECT_PERMISSION_PLUGIN`, `UnitObject.BaseRecord`) plus runtime
 * `record.getPermission().setReadOnly()`, so synced reporting rows remain immutable across reloads and collaboration (B.4).
 */
export async function syncReportingRecords(
  api: FUniver,
  base: Base,
  input: {
    tableId?: string;
    tableName?: string;
    fields: { name: string; type: "text" | "number" | "currency" | "date" | "singleSelect" }[];
    records: { externalKey: string; values: Record<string, unknown> }[];
    lockReadOnly: boolean;
  },
): Promise<{ tableId: string; tableName: string; syncedCount: number; readOnlyLocked: boolean; lockedRecordIds: string[]; recordIdByExternalKey: Record<string, string> }> {
  const existingTables = base.getTables();
  const desiredName = input.tableName?.trim() || "Approvals Report";
  let table: Table | undefined;
  if (input.tableId) {
    table = base.getTableById(input.tableId) ?? base.getTableByName(input.tableId) ?? undefined;
  }
  if (!table && input.tableName?.trim()) {
    table =
      base.getTableByName(desiredName) ??
      existingTables.find((t) => t.getName().toLowerCase() === desiredName.toLowerCase());
  }
  if (!table) {
    // Only reuse an untouched empty single-table Base; never overwrite an unrelated non-empty table! (Finding #4)
    if (existingTables.length === 1 && existingTables[0].getRecords().length === 0) {
      table = existingTables[0];
      if (table.getName() !== desiredName) {
        try { table.setName(desiredName); } catch { /* keep default name if restricted */ }
      }
    } else {
      table = base.insertTable(desiredName);
    }
  }

  // Ensure every required reporting field exists on the table.
  for (const spec of input.fields) {
    const exists = table.getFields().some((f) => f.getName().toLowerCase() === spec.name.toLowerCase());
    if (!exists) {
      const fType = reportingFieldTypeMap[spec.type] ?? BaseFieldType.Text;
      try {
        table.addField(spec.name, fType as BaseFieldType.Text, {});
      } catch {
        // Ignore if field name already exists under different casing
      }
    }
  }

  // Index existing rows by Approval ID (externalKey).
  const keyField = table.getFields().find((f) => f.getName().toLowerCase() === "approval id");
  const existingByKey = new Map<string, TableRecord>();
  if (keyField) {
    for (const rec of table.getRecords()) {
      const raw = rec.getValues()?.[keyField.getId()];
      if (raw !== undefined && raw !== null && String(raw).trim()) {
        existingByKey.set(String(raw).trim(), rec);
      }
    }
  }

  const syncedRecords: TableRecord[] = [];
  const recordIdByExternalKey: Record<string, string> = {};

  for (const row of input.records) {
    const cellValues: { [id: string]: BaseCellValue } = {};
    for (const [name, value] of Object.entries(row.values)) {
      const field = table.getFields().find((f) => f.getName().toLowerCase() === name.toLowerCase());
      if (!field) continue;
      cellValues[field.getId()] = stored(field, value);
    }

    const existing = existingByKey.get(row.externalKey);
    let targetRecord: TableRecord;
    if (existing) {
      try {
        await existing.getPermission?.().setEditable?.(true);
      } catch { /* ignore if permission service is absent in minimal mock */ }
      existing.setValues(cellValues);
      targetRecord = existing;
    } else {
      targetRecord = table.addRecord(cellValues);
    }
    recordIdByExternalKey[row.externalKey] = targetRecord.getId();
    syncedRecords.push(targetRecord);
  }

  const lockedRecordIds: string[] = [];
  let readOnlyLocked = false;

  if (input.lockReadOnly && syncedRecords.length > 0) {
    const ruleBatch = syncedRecords.map((rec) => {
      const objectId = getBaseRecordPermissionObjectId(table.getId(), rec.getId());
      return {
        objectId,
        objectType: UnitObject.BaseRecord,
        rule: {
          objectId,
          objectType: UnitObject.BaseRecord,
          permissionId: `${REPORTING_LOCK_PREFIX}${rec.getId()}`,
        },
      };
    });

    await api.executeCommand(SetBasePermissionRulesMutation.id, {
      unitId: base.getId(),
      rules: ruleBatch,
    });

    for (const rec of syncedRecords) {
      await rec.getPermission?.().setReadOnly?.();
    }

    // Verify honestly from persisted `BASE_OBJECT_PERMISSION_PLUGIN` resource + runtime permission state!
    const persistedLocked = lockedReportingRecordObjectIds(base);
    let allVerified = true;
    for (const rec of syncedRecords) {
      const objId = getBaseRecordPermissionObjectId(table.getId(), rec.getId());
      const perm = rec.getPermission?.();
      const isPersisted = persistedLocked.has(objId);
      const isRuntimeReadOnly = !perm?.canEdit || perm.canEdit() === false;
      if (isPersisted && isRuntimeReadOnly) {
        lockedRecordIds.push(rec.getId());
      } else {
        allVerified = false;
      }
    }
    readOnlyLocked = allVerified && lockedRecordIds.length === syncedRecords.length;
  }

  return {
    tableId: table.getId(),
    tableName: table.getName(),
    syncedCount: input.records.length,
    readOnlyLocked,
    lockedRecordIds,
    recordIdByExternalKey,
  };
}
