import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  CELL_ADDRESS, bindingFieldTypes, bindingOperations, bindingProblems, filterOperators, MOST_PAGE_RECORDS, PAGE_RECORDS, sitesAddresses,
  type BoundFilter, type BoundSort, type BoundValue,
} from "@open-workspace/sites-contracts";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { BindingInput, Bindings } from "./bindings.ts";

/*
 * What people and programs do with a Site's bindings to sheets (docs/design/sites.md, section 5; S2).
 *
 * Reading, adding to and downloading a binding's data are capabilities on every channel, and each answers as the
 * caller: the same code serves the page's bridge (origin.ts) and a program. Their inputs name the Site, a binding
 * of it and fields of the binding: there is no field for a file, a worksheet or a range, and the schemas refuse
 * anything else, so a caller cannot reach past a binding by what it sends.
 *
 * Trying a record without saving it (S3) is a query like reading: it needs to read the workbook, and keeps nothing.
 *
 * Making, changing and removing a binding is for people, as sharing is: an agent proposes one with
 * `sites.proposal.create`, and it exists once a person who may read the workbook accepts it (SITE-13).
 */

const base = { version: 1, module: "sites", execution: "inline", openWorld: false } as const;
const everywhere = ["http", "mcp", "cli", "automation"] as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true, channels: everywhere, requires: { scopes: ["read"] } } as const;
const command = { ...base, kind: "command", effect: "write", requires: { scopes: ["write"] } } as const;
const byPeople = {
  channels: ["http", "cli"] as const,
  leftOut: {
    mcp: "Not offered to agents: an assistant led astray by what a page says must not point a Site at a sheet. An agent proposes a binding with sites.proposal.create, and a person who may read the sheet accepts it.",
    automation: "Not a step of flows: a flow set off by what a page says must not point a Site at a sheet. What a Site is bound to is changed by people.",
  },
};

const site = { type: "string", description: "The Site's id, as sites.project.list gives it." };
const bindingRef = { type: "string", minLength: 1, maxLength: 80, description: "The binding's name, as the page declares it, or its id. sites.binding.describe gives a Site's bindings." };
const version = { type: "integer", minimum: 1, description: "A version of the draft, for its editors and publishers. Left out, what the Site's address serves now." };
const baseVersion = { type: "integer", minimum: 0, description: "The draft version the change was made from, as sites.project.get gives it." };
const value: JsonSchema = { type: ["string", "number", "boolean", "null"] };

const fieldProperties = {
  header: { type: "string", description: "The column's header in the sheet. A field is found by it, so inserting or moving columns keeps it." },
  type: { enum: [...bindingFieldTypes], description: "Left out, text." },
  visible: { type: "boolean", description: "Whether a list shows it and a download holds it. Left out, true." },
  writable: { type: "boolean", description: "Whether a form may set it. Left out, true in a binding that adds records." },
  required: { type: "boolean", description: "Whether a record needs a value for it." },
  choices: { type: "array", maxItems: 200, items: { type: "string" }, description: "For a choice: the values it may take." },
  filledBy: { enum: ["submitter", "time"], description: "Filled by the server when a record is added: who submitted it, or when. A page cannot set such a field." },
};
const fieldInput: JsonSchema = { type: "object", required: ["header"], additionalProperties: false, properties: fieldProperties };
const fieldSchema: JsonSchema = { type: "object", required: ["header", "type", "visible", "writable", "required"], properties: fieldProperties };
const bindingProperties = {
  name: { type: "string", description: "A unique name for this binding; a scalar may also be referenced by encoded unitId:sheetId:A1. A list declares its name with data-workspace-list=\"equipment\": lower-case letters, digits and hyphens, unique in the Site." },
  source: { type: "string", description: "The spreadsheet's file id, as drive.file.list gives it." },
  sheet: { type: "string", description: "The worksheet's id, as office.range.list gives it. Not needed with a target picked as a range." },
  target: {
    type: "object", additionalProperties: false,
    description: "For an existing cell, use { cell: \"B2\" } with a stable worksheet id in sheet. For records, use { name: <a named range's id> } or { table: <a table's id> }, as office.range.list gives them; or { range: \"A5:C20\", sheet: <the worksheet's name>, as: <a name for it> }, a block picked by its addresses, which is kept as a named range of the workbook so that it follows inserted rows.",
    properties: { cell: { type: "string", pattern: CELL_ADDRESS.source, description: "One fixed A1 address, such as B2. Supply the stable worksheet id in sheet. Use readwrite only for editable input cells." }, name: { type: "string" }, table: { type: "string" }, range: { type: "string" }, sheet: { type: "string" }, as: { type: "string" } },
  },
  direction: { enum: ["read", "readwrite"], description: "Use readwrite for an editable input cell or an append form. Use read for a formula output." },
  allow: { type: "object", additionalProperties: false, description: "Whether its records may be downloaded, by those the sheet's owner lets take a copy.", properties: { download: { type: "boolean" } } },
  fields: { type: "array", minItems: 1, maxItems: 200, items: fieldInput, description: "Omit to show every source column as visible text. When selecting specific columns, read the first row and use its exact headers, including their original language." },
  operations: { type: "array", minItems: 1, items: { enum: [...bindingOperations] }, description: "cell: display or edit an existing cell, the default for a cell target. list: show rows. append: add a new row." },
};
const bindingInput: JsonSchema = { type: "object", additionalProperties: false, properties: bindingProperties };
export const newBindingInput: JsonSchema = { ...bindingInput, required: ["name", "source", "target"] };
const bindingSchema: JsonSchema = {
  type: "object", required: ["id", "name", "source", "sheet", "target", "direction", "allow", "fields", "operations"],
  properties: {
    id: { type: "string" }, name: { type: "string" },
    source: { type: "object", required: ["workspace", "type", "id"], description: "The spreadsheet, a file of Drive.", properties: { workspace: { type: "string" }, type: { type: "string" }, id: { type: "string" } } },
    sheet: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
    target: { type: "object", description: "{ name: { id } } for a named range or { table: { id } } for a table or { cell: \"B2\" } for a scalar.", properties: { cell: { type: "string" }, name: { type: "object", properties: { id: { type: "string" } } }, table: { type: "object", properties: { id: { type: "string" } } } } },
    direction: { enum: ["read", "readwrite"] }, allow: { type: "object", required: ["download"], properties: { download: { type: "boolean" } } },
    fields: { type: "array", items: fieldSchema }, operations: { type: "array", items: { enum: [...bindingOperations] } },
  },
};
export const bindingStateSchema: JsonSchema = {
  type: "object", required: ["binding", "name", "state"],
  properties: {
    binding: { type: "string" }, name: { type: "string" },
    state: { enum: ["ready", "repair", "unknown", "unavailable"], description: "ready: it resolves. repair: what it points at is gone. unknown: the caller cannot read the spreadsheet. unavailable: spreadsheets cannot be asked." },
    problem: { enum: [...bindingProblems], description: "For repair: what is gone." }, message: { type: "string", description: "What to do, in words." },
  },
};
const accessSchema: JsonSchema = {
  type: "object", required: ["read", "append", "download", "reasons"],
  properties: {
    read: { type: "boolean" }, writeCell: { type: "boolean" }, append: { type: "boolean" }, download: { type: "boolean" },
    reasons: { type: "object", description: "Why not, for each of the three that is false.", properties: { read: { type: "string" }, append: { type: "string" }, download: { type: "string" } } },
  },
};
const changed: JsonSchema = {
  type: "object", required: ["site", "version", "binding", "preview"],
  properties: { site: { type: "string" }, version: { type: "integer", description: "The draft version the change made." }, binding: bindingSchema, preview: { type: "string" } },
};
const sortInput: JsonSchema = {
  type: "object", required: ["field"], additionalProperties: false, description: "The visible field to sort by.",
  properties: { field: { type: "string" }, direction: { enum: ["ascending", "descending"], description: "Left out, ascending." } },
};
const filtersInput: JsonSchema = {
  type: "array", maxItems: 20, description: "Conditions on visible fields; a record passes all of them.",
  items: {
    type: "object", required: ["field", "operator", "value"], additionalProperties: false,
    properties: { field: { type: "string" }, operator: { enum: [...filterOperators] }, value: { type: ["string", "number", "boolean"] } },
  },
};
const fieldsInput: JsonSchema = { type: "array", minItems: 1, maxItems: 200, items: { type: "string" }, description: "The visible fields wanted, by header. Left out, all of them. A field the binding does not show is refused." };

export interface BindingCapabilityOptions {
  bindings: Bindings;
  /** The workspace's own address, `WORKSPACE_URL`, for links. */
  workspaceUrl?: string;
}

export function bindingCapabilities({ bindings, workspaceUrl }: BindingCapabilityOptions): Capability[] {
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown, more: Partial<Capability> = {}): Capability =>
    ({ definition, run: run as Capability["run"], ...more });
  const preview = (id: string, number: number) => `${workspaceUrl?.replace(/\/+$/, "") ?? ""}/${sitesAddresses.preview(id, number)}`;

  const cellRef = { type: "string", minLength: 1, maxLength: 1200, description: "An approved cell binding's name, id or encoded unitId:sheetId:A1 reference." };
  return [
    capability<{ site: string; binding: string; version?: number }>({
      ...query, id: "sites.binding.cell.read", acts: [{ act: "read", resource: "sites.binding" }],
      description: "Read a Site's approved single cell as its visitor, with the computed value and current input permission.",
      input: { type: "object", required: ["site", "binding"], additionalProperties: false, properties: { site, binding: cellRef, version } },
      output: { type: "object", required: ["binding", "value", "readable", "writable"], properties: { binding: { type: "string" }, value, readable: { type: "boolean" }, writable: { type: "boolean" } } },
    }, ({ site, binding, version }, context) => bindings.readCell(context, site, binding, version)),
    capability<{ site: string; binding: string; version?: number; expected: BoundValue; value: BoundValue }>({
      ...command, channels: everywhere, id: "sites.binding.cell.write", idempotent: false, acts: [{ act: "edit", resource: "sites.binding" }],
      description: "Save a literal in an approved editable input cell as the visitor, if its current value matches expected. Requires edit access to the workbook.",
      input: { type: "object", required: ["site", "binding", "value", "expected"], additionalProperties: false, properties: { site, binding: cellRef, version, expected: value, value } },
      output: { type: "object", required: ["value"], properties: { value } },
    }, ({ site, binding, version, expected, value }, context) => bindings.writeCell(context, site, binding, expected, value, version), { retainResult: false }),
    capability<{ site: string; version?: number }>({
      ...query, id: "sites.binding.list",
      acts: [{ act: "read", resource: "sites.binding" }],
      description: "Lists a Site's bindings to sheets as its editors and publishers see them: each with the spreadsheet, the worksheet and the named range or table it points at by their ids, its fields by header, its direction and whether it offers downloads. No data. The draft's unless a version is named.",
      input: { type: "object", required: ["site"], additionalProperties: false, properties: { site, version: { type: "integer", minimum: 1, description: "A version of the draft. Left out, the latest." } } },
      output: { type: "object", required: ["version", "bindings"], properties: { version: { type: "integer" }, bindings: { type: "array", items: bindingSchema } } },
    }, ({ site: id, version: asked }, context) => bindings.list(context, id, asked)),
    capability<{ site: string; baseVersion: number; binding: BindingInput }>({
      ...command, ...byPeople, id: "sites.binding.create", idempotent: false,
      acts: [{ act: "create", resource: "sites.binding" }],
      description: "Binds a Site's draft to a named range or a table of a spreadsheet, as the draft's next version. Needs to edit the draft and to read the spreadsheet, or to edit it for a binding that adds records. A range picked as A5:C20 is kept as a named range of the workbook. Answers with the binding and the draft version. It holds no data: visitors read and write with their own permission on the spreadsheet.",
      input: { type: "object", required: ["site", "baseVersion", "binding"], additionalProperties: false, properties: { site, baseVersion, binding: newBindingInput } },
      output: changed,
    }, async ({ site: id, baseVersion: from, binding }, context) => {
      const made = await bindings.create(context, id, from, binding);
      return { site: id, version: made.version, binding: made.binding, preview: preview(id, made.version) };
    }),
    capability<{ site: string; baseVersion: number; binding: string; change: BindingInput }>({
      ...command, ...byPeople, id: "sites.binding.update", idempotent: false,
      acts: [{ act: "edit", resource: "sites.binding" }],
      description: "Changes a binding of a Site's draft: its name, what it points at, its fields, its operations or whether it offers downloads. What it becomes is checked whole as the caller's: to read the spreadsheet, or to edit it for a binding that adds records, whatever the binding was before. Answers with the binding and the draft version.",
      input: { type: "object", required: ["site", "baseVersion", "binding", "change"], additionalProperties: false, properties: { site, baseVersion, binding: bindingRef, change: { ...bindingInput, description: "What changes; the rest stays." } } },
      output: changed,
    }, async ({ site: id, baseVersion: from, binding, change }, context) => {
      const made = await bindings.update(context, id, from, binding, change);
      return { site: id, version: made.version, binding: made.binding, preview: preview(id, made.version) };
    }),
    capability<{ site: string; baseVersion: number; binding: string }>({
      ...command, ...byPeople, id: "sites.binding.remove", idempotent: false,
      acts: [{ act: "delete", resource: "sites.binding" }],
      description: "Takes a binding off a Site's draft, as its next version. The spreadsheet and its named range stay as they are; a page that still declares the binding shows it as unavailable. Needs to edit the draft. Answers with the draft version.",
      input: { type: "object", required: ["site", "baseVersion", "binding"], additionalProperties: false, properties: { site, baseVersion, binding: bindingRef } },
      output: { type: "object", required: ["site", "version", "binding"], properties: { site: { type: "string" }, version: { type: "integer" }, binding: { type: "string", description: "The id of the binding removed." } } },
    }, async ({ site: id, baseVersion: from, binding }, context) => ({ site: id, ...await bindings.remove(context, id, from, binding) })),
    capability<{ site: string; version?: number }>({
      ...query, id: "sites.binding.validate",
      acts: [{ act: "read", resource: "sites.binding" }],
      description: "Resolves every binding of a Site's draft, or of a version, against its spreadsheet as the caller: ready, or repair with what is gone (the spreadsheet, the worksheet, the named range, the table or a field's column), or unknown where the caller cannot read the spreadsheet. For the Site's editors and publishers, before publishing.",
      input: { type: "object", required: ["site"], additionalProperties: false, properties: { site, version: { type: "integer", minimum: 1, description: "A version of the draft. Left out, the latest." } } },
      output: { type: "object", required: ["version", "bindings"], properties: { version: { type: "integer" }, bindings: { type: "array", items: bindingStateSchema } } },
    }, ({ site: id, version: asked }, context) => bindings.validate(context, id, asked)),
    capability<{ site: string; version?: number }>({
      ...query, id: "sites.binding.describe",
      acts: [{ act: "read", resource: "sites.binding" }],
      description: "The bindings of a published Site as a visitor meets them: each with its name, its fields by header and type, and what the caller may do with its data now (read, append, download), with the reason for each refusal. It says nothing of where the data is kept.",
      input: { type: "object", required: ["site"], additionalProperties: false, properties: { site, version } },
      output: {
        type: "array",
        items: {
          type: "object", required: ["id", "name", "operations", "fields", "access"],
          properties: { id: { type: "string" }, name: { type: "string" }, operations: { type: "array", items: { enum: [...bindingOperations] } }, fields: { type: "array", items: fieldSchema }, access: accessSchema },
        },
      },
    }, ({ site: id, version: asked }, context) => bindings.views(context, id, asked)),
    capability<{ site: string; binding: string; version?: number; fields?: string[]; page?: number; pageSize?: number; sort?: BoundSort; filters?: BoundFilter[] }>({
      ...query, id: "sites.binding.query",
      acts: [{ act: "read", resource: "sites.binding" }],
      description: "Reads a page of the records a Site's list is bound to, as the caller: it needs to see the Site and to read the spreadsheet itself, whoever made or published the Site. Answers only the binding's visible fields, by header, typed (numbers as numbers, dates as plain dates by the workbook's date system), with the workbook's own format settings and the total count. Sorting and filtering are on visible fields. It takes no file, sheet or range: a field outside the binding is refused.",
      input: {
        type: "object", required: ["site", "binding"], additionalProperties: false,
        properties: {
          site, binding: bindingRef, version, fields: fieldsInput,
          page: { type: "integer", minimum: 1, description: "Counted from 1. Left out, the first." },
          pageSize: { type: "integer", minimum: 1, maximum: MOST_PAGE_RECORDS, description: `Records on a page. Left out, ${PAGE_RECORDS}.` },
          sort: sortInput, filters: filtersInput,
        },
      },
      output: {
        type: "object", required: ["binding", "fields", "records", "total", "page", "pageSize"],
        properties: {
          binding: { type: "string" }, fields: { type: "array", items: { type: "object", required: ["header", "type"], properties: { header: { type: "string" }, type: { enum: [...bindingFieldTypes] } } } },
          records: { type: "array", items: { type: "object", description: "A record's visible fields by header.", additionalProperties: value } },
          total: { type: "integer", description: "How many records pass the filters, on all pages." }, page: { type: "integer" }, pageSize: { type: "integer" },
          format: {
            type: "object", required: ["dateSystem", "contentLanguage", "calculationLocale", "calculationTimeZone"],
            description: "The workbook's own settings the values were read by: a date is a plain date such as 2026-11-24 worked out from its date system, a number a number. Show them in the reader's own format; never read a value back from what is shown.",
            properties: { dateSystem: { enum: ["1900", "1904"] }, contentLanguage: { type: "string" }, calculationLocale: { type: "string" }, calculationTimeZone: { type: "string" } },
          },
        },
      },
    }, ({ site: id, binding, version: asked, ...asking }, context) => bindings.query(context, id, binding, asking, asked)),
    capability<{ site: string; binding: string; version?: number; values: Record<string, unknown> }>({
      ...query, id: "sites.binding.try",
      acts: [{ act: "preview", resource: "sites.binding" }],
      description: "Works out the record a Site's form would add, without adding it: the values are checked as a submission's are, though a required field may still be empty, the fields the server fills are added, and the spreadsheet's formulas are worked out over them as the last record's columns compute, in a copy that is never saved. It needs to see the Site and to read the spreadsheet, not to edit it. Answers the record's fields as they would be written; nothing is kept and nobody else sees it.",
      input: {
        type: "object", required: ["site", "binding", "values"], additionalProperties: false,
        properties: { site, binding: bindingRef, version, values: { type: "object", description: "The values to try by header, for the fields a form may set: text, a number, true or false.", additionalProperties: value } },
      },
      output: {
        type: "object", required: ["binding", "state", "record"],
        properties: {
          binding: { type: "string" }, state: { enum: ["unsaved"], description: "unsaved: worked out and not kept." },
          record: { type: "object", description: "The record's visible and writable fields by header, with what the formulas worked out.", additionalProperties: value },
        },
      },
    }, ({ site: id, binding, version: asked, values }, context) => bindings.trial(context, id, binding, values, asked)),
    capability<{ site: string; binding: string; version?: number; operation: "append"; values: Record<string, unknown>; submission: string }>({
      ...command, channels: everywhere, id: "sites.binding.mutate", idempotent: true,
      acts: [{ act: "edit", resource: "sites.binding" }],
      description: "Adds one record through a Site's form binding, as the caller's own change of the spreadsheet: it needs to see the Site and to edit the spreadsheet itself. Values are given by header, for the fields a form may set; required fields and types are checked; who submitted and when are written by the server and refused when sent. submission is an id made once for the record: sent again, it answers with the record already added. Answers once the spreadsheet has saved it.",
      input: {
        type: "object", required: ["site", "binding", "operation", "values", "submission"], additionalProperties: false,
        properties: {
          site, binding: bindingRef, version, operation: { enum: ["append"], description: "append: one record after the last." },
          values: { type: "object", description: "The record's values by header: text, a number, true or false.", additionalProperties: value },
          submission: { type: "string", description: "An id for this record, 8 to 100 letters, digits, hyphens and underscores, such as a UUID: the same on every retry, a new one for a new record." },
        },
      },
      output: {
        type: "object", required: ["binding", "submission", "state", "record"],
        properties: {
          binding: { type: "string" }, submission: { type: "string" }, state: { enum: ["saved"], description: "saved: the spreadsheet's collaboration confirmed the record." },
          record: { type: "object", description: "The record as written, by header, with the fields the server filled.", additionalProperties: value },
        },
      },
    }, ({ site: id, binding, version: asked, values, submission }, context) => bindings.append(context, id, binding, values, submission, asked),
    // What it answers is private and live: it is asked again, with the caller's permission of the moment, on every retry.
    { retainResult: false }),
    capability<{ site: string; binding: string; version?: number; fields?: string[]; sort?: BoundSort; filters?: BoundFilter[] }>({
      ...query, id: "sites.binding.export",
      acts: [{ act: "export", resource: "sites.binding" }],
      description: "Downloads the records a Site's list is bound to as CSV, as the caller: the binding must offer downloads, and the caller must be allowed to read the spreadsheet and to take a copy of it, checked now. Holds the binding's visible fields and nothing else of the workbook. scope says whether it holds all records or those the filters leave. The file is in the answer; nothing is kept to collect later.",
      input: { type: "object", required: ["site", "binding"], additionalProperties: false, properties: { site, binding: bindingRef, version, fields: fieldsInput, sort: sortInput, filters: filtersInput } },
      output: {
        type: "object", required: ["binding", "filename", "type", "scope", "records", "fields", "content"],
        properties: {
          binding: { type: "string" }, filename: { type: "string" }, type: { enum: ["text/csv"] }, scope: { enum: ["all", "filtered"] }, records: { type: "integer" },
          fields: { type: "array", items: { type: "string" } }, content: { type: "string", description: "The file's text, UTF-8." },
        },
      },
    }, ({ site: id, binding, version: asked, ...asking }, context) => bindings.exported(context, id, binding, asking, asked)),
  ];
}

export const bindingEvents = [
  { type: "sites.binding.changed", description: "A binding of a Site's draft to a sheet was made, changed or removed: `change` says which, `version` is the draft's version.", binding: { type: "string" }, change: { type: "string", description: "created, updated or removed." }, version: { type: "integer" } },
  { type: "sites.binding.submitted", description: "Someone added a record to a sheet through a Site's form. It names the binding and the submission, never the record: whoever needs it reads the sheet with their own permission.", binding: { type: "string" }, submission: { type: "string" } },
].map(({ type, description, ...properties }) => ({
  type, version: 1, description, resource: "sites.site",
  data: { type: "object" as const, required: ["site", ...Object.keys(properties)], properties: { site: { type: "string" }, ...properties } },
}));
