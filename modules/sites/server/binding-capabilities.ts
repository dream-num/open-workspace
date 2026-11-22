import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { bindingOperations, fieldTypes, type BindingField } from "@open-workspace/sites-contracts";
import type { BindingProvider } from "@open-workspace/server-core/bindings";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf } from "@open-workspace/server-core/documents";
import { checkedDefinition, MOST_RECORDS, type BindingInput, type QueryInput, type SiteBindings } from "./bindings.ts";
import type { BindingHook } from "./capabilities.ts";

/*
 * A Site's bindings to sheets as capabilities (S2; docs/design/sites.md, section 5). Making and changing a binding is
 * the Site's editors', checked against their own access to the workbook. Seeing, adding and downloading are the
 * visitor's, which a page asks through the bridge and a program over HTTP or MCP, under the same checks: the Site, the
 * workbook, the binding's fields and operations, every call (SAT-08, SAT-10, SAT-15, SAT-16).
 */

const base = { version: 1, module: "sites", execution: "inline", openWorld: false } as const;
const everywhere = ["http", "mcp", "cli", "automation"] as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true, channels: everywhere, requires: { scopes: ["read"] } } as const;
const command = { ...base, kind: "command", effect: "write", channels: everywhere, requires: { scopes: ["write"] } } as const;

const site = { type: "string", description: "The Site's id, as sites.project.list gives it." };
const binding = { type: "string", description: "The binding's id or its name, as sites.binding.list gives them." };
const version = { type: "integer", minimum: 1, description: "For a preview: the draft version shown. Left out, the published site." };
const fieldSchema: JsonSchema = {
  type: "object", required: ["header", "type", "visible", "writable", "required"], additionalProperties: false,
  properties: {
    header: { type: "string", description: "The column's header in the target's first row." },
    type: { enum: [...fieldTypes] }, choices: { type: "array", items: { type: "string" }, description: "For a choice: its values." },
    visible: { type: "boolean", description: "Whether a list shows it." }, writable: { type: "boolean", description: "Whether a form sets it." },
    required: { type: "boolean", description: "Whether a form must set it." },
    filledBy: { enum: ["submitter", "time"], description: "Filled by the workspace when a record is added: who submitted it, or when." },
  },
};
const targetSchema: JsonSchema = {
  type: "object", description: "{ name: { id } } for a named range, or { table: { id } } for a table, as sites.source.describe lists them.",
  properties: { name: { type: "object", properties: { id: { type: "string" } } }, table: { type: "object", properties: { id: { type: "string" } } } },
};
const bindingSchema: JsonSchema = {
  type: "object", required: ["id", "site", "name", "source", "sheet", "target", "direction", "operations", "allow", "fields"],
  properties: {
    id: { type: "string" }, site: { type: "string" }, name: { type: "string" }, source: { type: "string", description: "The workbook's file id." },
    sheet: { type: "object", properties: { id: { type: "string" } } }, target: targetSchema, direction: { enum: ["read", "readwrite"] },
    operations: { type: "array", items: { enum: [...bindingOperations] } }, allow: { type: "object", properties: { download: { type: "boolean" } } },
    fields: { type: "array", items: fieldSchema }, createdAt: { type: "number" }, createdBy: { type: "object" }, updatedAt: { type: "number" },
    state: { enum: ["ok", "broken", "unreadable"], description: "Whether it resolves now: broken needs repair." }, reason: { type: "string" },
    where: { type: "string", description: "Where its target is now, such as Devices!A6:C21." }, missing: { type: "array", items: { type: "string" } },
  },
};
const sortSchema: JsonSchema = { type: "object", required: ["field"], additionalProperties: false, properties: { field: { type: "string" }, direction: { enum: ["asc", "desc"] } } };
const filtersSchema: JsonSchema = {
  type: "array", maxItems: 10,
  items: { type: "object", required: ["field", "contains"], additionalProperties: false, properties: { field: { type: "string" }, contains: { type: "string", maxLength: 200 } } },
};

export function bindingCapabilities(bindings: SiteBindings, provider: BindingProvider | undefined): Capability[] {
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({
    definition, run: run as Capability["run"],
    availability: () => provider ? { state: "ready" } : { state: "not_enabled", reason: "Binding to sheets needs the Office module, which this server does not run." },
  });
  return [
    capability<{ source: string }>({
      ...query, id: "sites.source.describe",
      description: "What a spreadsheet offers to bind a Site to: its worksheets, named ranges and tables, each by the id a binding keeps, with its name and the cells it covers now. Needs read access to the spreadsheet; drive.file.list gives its id.",
      input: { type: "object", required: ["source"], additionalProperties: false, properties: { source: { type: "string", description: "The spreadsheet's file id." } } },
      output: {
        type: "object", required: ["sheets", "names", "tables"],
        properties: {
          sheets: { type: "array", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } } } },
          names: { type: "array", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, sheet: { type: "string" }, range: { type: "string" } } } },
          tables: { type: "array", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, sheet: { type: "string" }, range: { type: "string" } } } },
        },
      },
    }, ({ source }, context) => provider!.describe(callerOf(context), source)),
    capability<BindingInput & { site: string }>({
      ...command, id: "sites.binding.create", idempotent: false,
      description: "Binds a Site to data in a spreadsheet: a worksheet and a range picked by its address (kept as a named range of the workbook, so inserted rows do not move it), or a named range or a table it has. Fields are columns by header, with a type, whether a list shows them, whether a form writes or requires them, or the workspace fills them (submitter, time). Needs editing the Site and reading the spreadsheet, and editing it to pick a range or for a binding that adds records.",
      input: {
        type: "object", required: ["site", "name", "source", "sheet"], additionalProperties: false,
        properties: {
          site, name: { type: "string", description: "How pages name it, as data-ow-list=\"<name>\"." }, source: { type: "string", description: "The spreadsheet's file id." },
          sheet: { type: "string", description: "The worksheet, by its id or its name." }, range: { type: "string", description: "Cells such as A1:C20, the header row first." },
          target: targetSchema, fields: { type: "array", items: fieldSchema, description: "Left out, every header as a visible text field." },
          operations: { type: "array", items: { enum: [...bindingOperations] }, description: "list, append to add records, update to change them; any of them together. Left out, list." },
          direction: { enum: ["read", "readwrite"] }, allowDownload: { type: "boolean", description: "Whether visitors who may take a copy of the spreadsheet download the bound fields." },
        },
      },
      output: bindingSchema,
    }, ({ site: id, ...input }, context) => bindings.create(context, id, input)),
    capability<{ site: string }>({
      ...query, id: "sites.binding.list",
      description: "Lists a Site's bindings with their fields and operations, and whether each resolves now as the caller reads its spreadsheet: ok with where its target is, broken with what needs repair, or unreadable for a caller who cannot read it. For the Site's editors and publishers.",
      input: { type: "object", required: ["site"], additionalProperties: false, properties: { site } },
      output: { type: "array", items: bindingSchema },
    }, async ({ site: id }, context) => bindings.states(context, id)),
    capability<{ site: string; version?: number; binding: string }>({
      ...query, id: "sites.binding.get",
      description: "Describes one binding of a Site for a page that shows it: its name, fields with their types and what a form may set, and whether it lists, adds records and offers downloads. Carries no data. For whoever sees the Site or, with version, its draft.",
      input: { type: "object", required: ["site", "binding"], additionalProperties: false, properties: { site, version, binding } },
      output: bindingSchema,
    }, ({ site: id, version: shown, binding: given }, context) => bindings.get(context, id, given, shown)),
    capability<{ site: string; binding: string; fields?: BindingField[]; operations?: string[]; direction?: "read" | "readwrite"; allowDownload?: boolean }>({
      ...command, id: "sites.binding.update", idempotent: true,
      description: "Changes a binding's fields, operations, direction or downloads. Needs editing the Site and reading its spreadsheet, or editing it for a binding that adds records. Its target stays; bind again to point it elsewhere.",
      input: {
        type: "object", required: ["site", "binding"], additionalProperties: false,
        properties: { site, binding, fields: { type: "array", items: fieldSchema }, operations: { type: "array", items: { enum: [...bindingOperations] } }, direction: { enum: ["read", "readwrite"] }, allowDownload: { type: "boolean" } },
      },
      output: bindingSchema,
    }, ({ site: id, binding: given, ...change }, context) => bindings.update(context, id, given, change)),
    capability<{ site: string; binding: string }>({
      ...command, id: "sites.binding.delete", idempotent: true,
      description: "Removes a binding from a Site: pages that show it say it is unavailable, and nothing of its data stays anywhere public. The spreadsheet and its named range stay as they are. Needs editing the Site.",
      input: { type: "object", required: ["site", "binding"], additionalProperties: false, properties: { site, binding } },
      output: { type: "object", required: ["id", "removed"], properties: { id: { type: "string" }, removed: { type: "boolean" } } },
    }, ({ site: id, binding: given }, context) => bindings.remove(context, id, given)),
    capability<QueryInput>({
      ...query, id: "sites.binding.query",
      description: "Reads a binding's records as the caller, who must see the Site and read its spreadsheet: only the fields it shows, paged, sorted and filtered on those fields. A field it does not show is refused. A binding whose target was deleted is refused as unavailable, never answered with old values.",
      input: {
        type: "object", required: ["site", "binding"], additionalProperties: false,
        properties: {
          site, version, binding, fields: { type: "array", items: { type: "string" }, description: "The fields wanted, among those it shows. Left out, all of them." },
          page: { type: "integer", minimum: 1 }, pageSize: { type: "integer", minimum: 1, maximum: MOST_RECORDS }, sort: sortSchema, filters: filtersSchema,
        },
      },
      output: {
        type: "object", required: ["binding", "fields", "records", "total", "page", "pageSize", "download"],
        properties: {
          binding: { type: "string" }, fields: { type: "array", items: { type: "object", properties: { header: { type: "string" }, type: { type: "string" } } } },
          records: { type: "array", items: { type: "object", description: "A record's values by header." } }, total: { type: "integer" }, page: { type: "integer" },
          pageSize: { type: "integer" }, download: { type: "boolean", description: "Whether the binding offers downloads; the export checks the caller again." },
          rows: { type: "array", items: { type: "integer" }, description: "Each record's row below the header, by which sites.binding.mutate changes it." },
          update: { type: "boolean", description: "Whether the binding changes records." },
        },
      },
    }, (input, context) => bindings.query(context, input)),
    capability<{ site: string; version?: number; binding: string; operation: "append" | "update"; values: Record<string, unknown>; submission?: string; row?: number; expected?: Record<string, unknown> }>({
      ...command, id: "sites.binding.mutate", idempotent: true,
      description: "Changes a binding's spreadsheet as the caller's own change, through collaboration, and answers once it is kept. append adds one record as the last row of its target: only the fields a form writes, required ones present, of their types; who submitted and when are filled by the workspace; the submission id makes a retry add nothing. update changes a record's writable fields when it still holds the expected values, and is refused with what it holds now otherwise. Needs seeing the Site and editing the spreadsheet.",
      input: {
        type: "object", required: ["site", "binding", "operation", "values"], additionalProperties: false,
        properties: {
          site, version, binding, operation: { enum: ["append", "update"] }, values: { type: "object", description: "The values by header." },
          submission: { type: "string", minLength: 8, maxLength: 100, description: "For append: an id the page makes once for this submission." },
          row: { type: "integer", minimum: 1, description: "For update: the record's row, as sites.binding.query numbers it." },
          expected: { type: "object", description: "For update: the values the caller saw in the fields it shows, by header." },
        },
      },
      output: {
        type: "object", required: ["row", "saved"],
        properties: {
          row: { type: "integer", description: "The row it is in now, counted from 1." }, values: { type: "object" }, record: { type: "object", description: "For update: the record afterwards, formulas worked out." },
          saved: { type: "boolean" }, submission: { type: "string" }, repeated: { type: "boolean", description: "True when an earlier call with the same submission id added it." },
        },
      },
    }, ({ operation, submission, row, expected, ...input }, context) => {
      if (operation === "update") {
        if (!row) throw new WorkspaceError("invalid_input", "row is needed to change a record.");
        return bindings.change(context, { ...input, row, expected: expected ?? {} });
      }
      if (!submission) throw new WorkspaceError("invalid_input", "submission is needed to add a record.");
      return bindings.append(context, { ...input, submission });
    }),
    capability<{ site: string; version?: number; binding: string; changes: { row: number; values: Record<string, unknown> }[] }>({
      ...query, id: "sites.binding.try",
      description: "Tries values in a binding's writable fields without saving them: answers the records as they would be, formulas worked out in the spreadsheet, with saved false. Nothing is written anywhere. Needs seeing the Site and reading its spreadsheet; editing it is not needed.",
      input: {
        type: "object", required: ["site", "binding", "changes"], additionalProperties: false,
        properties: {
          site, version, binding,
          changes: { type: "array", maxItems: 100, items: { type: "object", required: ["row", "values"], properties: { row: { type: "integer", minimum: 1 }, values: { type: "object" } } } },
        },
      },
      output: { type: "object", required: ["binding", "saved", "records", "rows"], properties: { binding: { type: "string" }, saved: { type: "boolean" }, records: { type: "array", items: { type: "object" } }, rows: { type: "array", items: { type: "integer" } } } },
    }, (input, context) => bindings.trial(context, input)),
    capability<{ site: string; version?: number; binding: string }>({
      ...query, id: "sites.binding.check",
      description: "Whether the caller may still see a binding's data and change it, asked without reading it: what an open page asks every few seconds, so that access taken away ends there too. Answers the binding's spreadsheet id, which the page follows for changes.",
      input: { type: "object", required: ["site", "binding"], additionalProperties: false, properties: { site, version, binding } },
      output: { type: "object", required: ["binding", "source", "read", "write"], properties: { binding: { type: "string" }, source: { type: "string" }, read: { type: "boolean" }, write: { type: "boolean" } } },
    }, (input, context) => bindings.check(context, input)),
    capability<QueryInput & { format?: "csv" }>({
      ...query, id: "sites.binding.export",
      description: "Downloads a binding's records as CSV: only the fields it shows, all records or the filtered ones as it says, never the workbook. Needs the binding to offer downloads, and the caller to see the Site and to read and take a copy of its spreadsheet, asked at this call.",
      input: { type: "object", required: ["site", "binding"], additionalProperties: false, properties: { site, version, binding, format: { enum: ["csv"] }, sort: sortSchema, filters: filtersSchema } },
      output: {
        type: "object", required: ["name", "mediaType", "content", "records", "scope"],
        properties: { name: { type: "string" }, mediaType: { type: "string" }, content: { type: "string" }, records: { type: "integer" }, scope: { enum: ["all", "filtered"], description: "Whether it holds every record the caller may see, or the filtered ones." } },
      },
    }, (input, context) => bindings.export(context, input)),
  ];
}

/** Proposals of bindings (SAT-14 step 3): checked when made, made as the person accepting, against their own access. */
export function bindingHook(bindings: SiteBindings): BindingHook {
  return {
    validate(content) {
      const given = content as Partial<BindingInput>;
      if (typeof given.name !== "string" || typeof given.source !== "string" || typeof given.sheet !== "string" || (!given.range && !given.target)) {
        throw new WorkspaceError("invalid_input", "A proposed binding names its name, source, sheet and a range or a target, as sites.binding.create takes them.");
      }
      checkedDefinition({ name: given.name, fields: given.fields, operations: given.operations, direction: given.direction });
    },
    accept: (context, site, content) => bindings.create(context, site, content as unknown as BindingInput),
  };
}
