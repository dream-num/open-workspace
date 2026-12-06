import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { EventDefinition } from "@open-workspace/core/event";

/*
 * Starters and steps from tables (F4; FLW-001, FLW-012, FLW-031; docs/design/automation.md, section 1: "a smart
 * table contributes its record events as starters and its record operations as steps"). A table here is what a
 * spreadsheet keeps in its place through edits: a table or a named range of a worksheet, its first row the headers
 * and each row below a record, as the office module's `office.range.*` capabilities read it (the way Sites reach a
 * sheet, S2). Automation never opens a workbook itself: it reads one through those capabilities, as whom the flow
 * runs as, so a flow sees only the records its owner may read at that moment.
 *
 * - The starter "A record is added to a table" is an event starter whose filter names the table:
 *   `schedule.on.one.with: { type: "automation.table.record.added", data: { file, sheet, table | name } }`. The
 *   flow is started once per record added after it was turned on, with the record in its input.
 * - The step "Find records" (`automation.table.find`) answers the records of a table that match conditions, each as
 *   an object of its headers, so a loop offers their fields by name. "Add a record" is `office.range.append` itself.
 */

/** The event a flow's table starter names. */
export const TABLE_RECORD_ADDED = "automation.table.record.added";

/** What a cell holds, as a table's record gives it. */
const cell: JsonSchema = { type: ["string", "number", "boolean", "null"] };
const id = { type: "string", minLength: 1 };

/** Where a table is: a spreadsheet's table/named range, or a Univer Bases smart table (`isBase: true`). */
export interface TableTarget {
  /** The spreadsheet or smart table (`base`) file id. */
  file: string;
  /** The worksheet's id, as office.range.list gives it; empty string for a smart table (`base`). */
  sheet: string;
  /** A table's id (or name for a smart table); or `name`, a named range's id. One of the two. */
  table?: string;
  name?: string;
  /** True when watching a Univer Bases smart table (`office.base.read`) rather than a spreadsheet range. */
  isBase?: boolean;
}

/** The target a definition's table starter names, when its starter is one and names one fully; nothing otherwise. */
export function tableStarterOf(definition: { schedule?: unknown } | undefined): TableTarget | undefined {
  const filter = (definition?.schedule as { on?: { one?: { with?: { type?: unknown; data?: Record<string, unknown> } } } } | undefined)?.on?.one?.with;
  if (filter?.type !== TABLE_RECORD_ADDED) return undefined;
  const data = filter.data ?? {};
  const text = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined;
  const file = text(data.file), sheet = text(data.sheet), table = text(data.table), name = text(data.name), baseTable = text(data.baseTable);
  if (!file) return undefined;
  if (baseTable && !sheet && !name) return { file, sheet: "", table: baseTable, isBase: true };
  if (!sheet && table && !name) return { file, sheet: "", table, isBase: true };
  if (!sheet || (!table && !name) || (table && name)) return undefined;
  return { file, sheet, ...(table ? { table } : { name: name! }) };
}

/** Whether a definition starts on a table, named fully or not. */
export const startsOnTable = (definition: { schedule?: unknown } | undefined) =>
  (definition?.schedule as { on?: { one?: { with?: { type?: unknown } } } } | undefined)?.on?.one?.with?.type === TABLE_RECORD_ADDED;

export const tableEvents = {
  recordAdded: {
    type: TABLE_RECORD_ADDED, version: 1, resource: "drive.file",
    description: "A record was added to a table or named range of a spreadsheet that a flow watches. Start a flow on it by naming the spreadsheet (file), the worksheet (sheet) and the table (table) or the named range (name). The flow starts once for each record added after it was turned on, read as whom the flow runs as; the run's input holds the record by its headers. Published with the ids alone; the record and the headers are given only to the run of the flow that watches.",
    data: {
      type: "object", required: ["flow", "file", "sheet", "row"],
      properties: {
        flow: { ...id, description: "The flow that watches the table." },
        file: { ...id, description: "The spreadsheet's file id." },
        sheet: { ...id, description: "The worksheet's id, as office.range.list gives it." },
        table: { ...id, description: "The table's id, for a table." },
        name: { ...id, description: "The named range's id, for a named range." },
        row: { type: "integer", minimum: 1, description: "The row the record is in, counted from 1, when it was read." },
        record: { type: "object", additionalProperties: cell, description: "The record by its headers. In the run's input only." },
        headers: { type: "array", items: { type: "string" }, description: "The table's headers when the record was read. In the run's input only." },
      },
    },
  },
} as const satisfies Record<string, EventDefinition>;

/** The step "Add a record": the office module's own capability, which adds one record after a table's last row. */
export const ADD_RECORD = "office.range.append";

/** The operators a condition of Find records compares by. */
export const tableOperators = ["equals", "notEquals", "contains", "above", "below", "empty", "notEmpty"] as const;
export type TableOperator = typeof tableOperators[number];
export interface TableCondition { header: string; operator: TableOperator; value?: string | number | boolean }
/** A record as Find records answers it: its row and its values by header. */
export interface TableRecord { row: number; values: Record<string, string | number | boolean | null> }

/** The most records Find records answers in one step. 5,000 is the organization's default loop limit, which a loop over them meets anyway. */
export const MOST_FOUND = 5000;

const targetProperties = {
  file: { ...id, description: "The spreadsheet's file id, as drive.file.list gives it." },
  sheet: { ...id, description: "The worksheet's id, as office.range.list gives it. It stays when the worksheet is renamed." },
  table: { ...id, description: "The table's id, as office.range.list gives it. Give this or name, one of the two." },
  name: { ...id, description: "The named range's id, as office.range.list gives it. Give this or table, one of the two." },
} as const;

export const tableSteps = {
  find: {
    id: "automation.table.find",
    input: {
      type: "object", required: ["file", "sheet"], additionalProperties: false,
      properties: {
        ...targetProperties,
        where: {
          type: "array", maxItems: 20, description: "Conditions every record found meets, on its headers. Left out: every record.",
          items: {
            type: "object", required: ["header", "operator"], additionalProperties: false,
            properties: {
              header: { type: "string", minLength: 1, description: "The header of the column compared." },
              operator: { enum: [...tableOperators], description: "equals and notEquals compare text without case and numbers as numbers; contains looks for text; above and below compare numbers, or text in order; empty and notEmpty take no value." },
              value: { type: ["string", "number", "boolean"], description: "What the column is compared with." },
            },
          },
        },
        limit: { type: "integer", minimum: 1, maximum: MOST_FOUND, description: `The most records to answer, the first ones in the table's order. Left out: ${MOST_FOUND}.` },
      },
    },
    output: {
      type: "object", required: ["state", "records", "count"], additionalProperties: false,
      properties: {
        state: { enum: ["found", "missing"], description: "missing when the worksheet, the table or the named range was deleted; then nothing is found." },
        headers: { type: "array", items: { type: "string" } },
        records: {
          type: "array", description: "The records that meet every condition, in the table's order.",
          items: { type: "object", required: ["row", "values"], properties: { row: { type: "integer", description: "The row it is in, counted from 1." }, values: { type: "object", additionalProperties: cell, description: "Its values by header." } } },
        },
        count: { type: "integer", description: "How many records meet the conditions, also beyond limit." },
      },
    },
  },
} as const satisfies Record<string, Pick<CapabilityDefinition, "id" | "input" | "output">>;

/** Whether a value of a cell meets a condition. Text is compared without case; numbers as numbers where both are. */
export function meets(value: string | number | boolean | null | undefined, condition: TableCondition): boolean {
  const empty = value === null || value === undefined || value === "";
  if (condition.operator === "empty") return empty;
  if (condition.operator === "notEmpty") return !empty;
  const wanted = condition.value;
  if (wanted === undefined) return false;
  const numeric = (input: unknown) => typeof input === "number" ? input : typeof input === "string" && input.trim() !== "" && Number.isFinite(Number(input)) ? Number(input) : undefined;
  const textOf = (input: unknown) => input === null || input === undefined ? "" : String(input).toLowerCase();
  const [left, right] = [numeric(value), numeric(wanted)];
  if (condition.operator === "equals" || condition.operator === "notEquals") {
    const same = left !== undefined && right !== undefined ? left === right : textOf(value) === textOf(wanted);
    return condition.operator === "equals" ? same : !same;
  }
  if (empty) return false;
  if (condition.operator === "contains") return textOf(value).includes(textOf(wanted));
  const order = left !== undefined && right !== undefined ? left - right : textOf(value).localeCompare(textOf(wanted), undefined, { numeric: true });
  return condition.operator === "above" ? order > 0 : order < 0;
}
