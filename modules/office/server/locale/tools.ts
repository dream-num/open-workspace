import { randomUUID } from "node:crypto";
import { CellValueType, LocaleType } from "@univerjs/core";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventDefinition } from "@open-workspace/core/event";
import { WorkspaceError } from "@open-workspace/core/errors";
import { fileEntrySchema, type WorkspaceFile } from "@open-workspace/core/files";
import { productDefaults } from "@open-workspace/core/localization";
import { officeLocaleCapabilities as ids, type CsvChoices, type CsvImportRecord, type DocumentLocaleUpdate } from "@open-workspace/core/office-locale";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import { ToolInputError, kinds } from "../tools/define.ts";
import { withUniver } from "../tools/headless.ts";
import { openWorkbook, previewOf } from "../tools/sheets.ts";
import { readCsv, type CsvReading } from "./csv.ts";
import type { OfficeRepository } from "./repository.ts";
import { localeChanged, type DocumentLocales } from "./settings.ts";

/*
 * The capabilities of a document's locale, of importing CSV with a preview, and of reading an export's context (G6).
 * Each is one implementation for the page and for programs: the page's dialogs call them over HTTP as any program
 * does over MCP, the command line or a flow.
 */

export const localeEvents: Record<"changed" | "imported", EventDefinition> = {
  changed: {
    type: localeChanged, version: 1, resource: "drive.file",
    description: "Someone changed a document's own locale: its content language or calculation locale. `changed` names the fields, `version` the settings' new version. What the document holds is not changed.",
    data: { type: "object", required: ["id", "kind", "version", "changed"], properties: {
      id: { type: "string", description: "The document's id." }, kind: { type: "string" }, version: { type: "number" },
      changed: { type: "array", items: { type: "string" }, description: "The fields that changed." },
    } },
  },
  imported: {
    type: "office.sheet.imported", version: 1, resource: "drive.file",
    description: "A spreadsheet was made from a CSV or TSV file, with the reading choices kept on its locale settings. `rows` is how many rows of values it holds.",
    data: { type: "object", required: ["id", "rows", "encoding", "delimiter"], properties: {
      id: { type: "string", description: "The new spreadsheet's id." }, rows: { type: "number" },
      encoding: { type: "string" }, delimiter: { type: "string" },
    } },
  },
};

const base = { version: 1, module: "office", channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false } as const;
const fileId = { type: "string", description: "The file's id, as drive.file.list gives it." };
const tag = { type: "string", description: "A BCP 47 language tag such as en-US, de-DE or zh-CN; und for an undetermined language." };
const limitSchema = { type: "object", properties: { field: { type: "string" }, reason: { type: "string" }, awaits: { type: "string" } }, required: ["field", "reason", "awaits"] };
const choicesSchema = {
  encoding: { type: "string", description: "utf-8, utf-16le, utf-16be, windows-1252, iso-8859-1, gb18030, gbk, big5, shift_jis, euc-jp or euc-kr. Left out, it is found from a byte order mark or the bytes, else the region's usual one." },
  delimiter: { type: "string", description: "What separates fields: , ; | or a tab. Left out, the one that splits the rows evenly." },
  quote: { type: "string", description: "The quote character, or none. Left out, a double quote." },
  decimalSeparator: { type: "string", enum: [".", ","], description: "Left out, what the numbers in the file show; asked when they do not." },
  thousandsSeparator: { type: "string", enum: [",", ".", " ", "'", "none"], description: "Left out, the region's, or the other one than the decimal separator." },
  dateOrder: { type: "string", enum: ["YMD", "DMY", "MDY"], description: "The order of a date written with numbers. Left out, what the dates in the file show; asked when 01/02/2026 could be either." },
  leadingZeros: { type: "string", enum: ["text", "number"], description: "text, the default, keeps 00123 as written; number reads it as 123." },
  header: { type: "boolean", description: "Whether the first row names the columns. Left out, found." },
  currency: { type: "string", description: "The ISO 4217 code that a symbol several currencies share, $ or ¥, stands for." },
};
const sourceSchema = {
  text: { type: "string", description: "The file's text, when it is text already." },
  data: { type: "string", description: "The file's bytes in base64, for any encoding. Give text or data." },
};
const settingsSchema = {
  type: "object", required: ["id", "kind", "contentLanguage", "calculationLocale", "calculationTimeZone", "dateSystem", "version", "origin", "engine"],
  properties: {
    id: { type: "string" }, kind: { type: "string" },
    contentLanguage: { type: "string", description: "What the content is written in; und when unknown." },
    calculationLocale: { type: "string", description: "The locale formulas and date parsing are to follow." },
    calculationTimeZone: { type: "string", description: "The IANA zone NOW() and TODAY() are to answer in." },
    dateSystem: { type: ["string", "null"], enum: ["1900", "1904", null], description: "A workbook's date system, as the workbook keeps it; null for other kinds." },
    version: { type: "number" }, origin: { type: "string", enum: ["owner", "caller", "product"], description: "Whose context the settings were fixed from." },
    updatedAt: { type: "number" }, updatedBy: { type: "string" },
    imported: { type: "object", description: "What the import that made the document read it with: its choices, where each came from, and its columns." },
    engine: { type: "array", items: limitSchema, description: "What the installed editors and engine do not apply yet, and why." },
  },
};
const choiceSchema = { type: "object", properties: { value: {}, source: { type: "string", enum: ["given", "detected", "region", "default"] }, reason: { type: "string" } } };
const previewSchema = {
  type: "object", required: ["choices", "questions", "columns", "rows", "rowCount"],
  properties: {
    choices: { type: "object", additionalProperties: choiceSchema, description: "Each reading choice, where it came from and why." },
    questions: { type: "array", items: { type: "object", properties: {
      field: { type: "string" }, column: { type: "number" }, message: { type: "string" }, options: { type: "array", items: { type: "string" } },
      readings: { type: "object", description: "What the first values become under each option." },
    } }, description: "What must be answered before the import runs." },
    columns: { type: "array", items: { type: "object", properties: { index: { type: "number" }, name: { type: "string" }, type: { type: "string" }, reason: { type: "string" }, currency: { type: "string" }, decimals: { type: "number" } } } },
    rows: { type: "array", items: { type: "array", items: { type: "object" } }, description: "The first rows, each cell with what was written and what it becomes." },
    rowCount: { type: "number" },
  },
};

/** A capability that reports a bad input as the caller's to fix. */
function defined<Input>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => Promise<unknown>): Capability {
  return {
    definition,
    async run(input, context) {
      try { return await run(input as Input, context); } catch (error) {
        if (error instanceof ToolInputError) throw new WorkspaceError("invalid_input", error.message, error.guidance);
        throw error;
      }
    },
  };
}

function bytesOf(input: { text?: string; data?: string }): Uint8Array {
  if (typeof input.text === "string" && input.data === undefined) return new TextEncoder().encode(input.text);
  if (typeof input.data === "string" && input.text === undefined) return new Uint8Array(Buffer.from(input.data, "base64"));
  throw new WorkspaceError("invalid_input", "Give the file as text or as data in base64, one of the two.", { detail: { fields: ["text", "data"] } });
}

const givenChoices = (input: Partial<CsvChoices>): Partial<CsvChoices> => Object.fromEntries(
  (["encoding", "delimiter", "quote", "decimalSeparator", "thousandsSeparator", "dateOrder", "leadingZeros", "header", "currency"] as const)
    .filter((key) => input[key] !== undefined).map((key) => [key, input[key]]));

/** The Univer name of a region the workbook keeps, the nearest it has. */
function univerLocale(region: string): LocaleType {
  const values = Object.values(LocaleType) as string[];
  const exact = region.replace("-", "");
  if (values.includes(exact)) return exact as LocaleType;
  const language = region.split("-")[0];
  return (values.find((value) => value.startsWith(language)) ?? LocaleType.EN_US) as LocaleType;
}

/** A new workbook's content from what an import read: values, never formulas, each column with one type and format. */
export function workbookOf(id: string, name: string, reading: CsvReading, region: string) {
  const sheet = "sheet-1";
  const styles: Record<string, { n: { pattern: string } }> = { text: { n: { pattern: "@" } } };
  const cellData: Record<number, Record<number, { v: string | number; t: CellValueType; s?: string }>> = {};
  const put = (row: number, column: number, cell: { v: string | number; t: CellValueType; s?: string }) => { (cellData[row] ??= {})[column] = cell; };
  const offset = reading.choices.header ? 1 : 0;
  if (reading.choices.header) reading.columns.forEach((column) => put(0, column.index, { v: column.name, t: CellValueType.STRING }));
  reading.columns.forEach((column) => { if (column.pattern) styles[`column-${column.index}`] = { n: { pattern: column.pattern } }; });
  reading.values.forEach((row, line) => row.forEach((value, index) => {
    if (value === null) return;
    const column = reading.columns[index];
    if (typeof value === "boolean") return put(line + offset, index, { v: value ? 1 : 0, t: CellValueType.BOOLEAN });
    if (typeof value === "number") return put(line + offset, index, { v: value, t: CellValueType.NUMBER, ...(column.pattern ? { s: `column-${index}` } : {}) });
    // Text keeps the text format, so that 00123 stays 00123 when someone edits the cell.
    put(line + offset, index, { v: value, t: CellValueType.STRING, s: "text" });
  }));
  const rows = reading.values.length + offset;
  const columns = reading.columns.length;
  return {
    id, name, appVersion: "", locale: univerLocale(region), styles, sheetOrder: [sheet],
    sheets: { [sheet]: { id: sheet, name: name.slice(0, 31) || "Sheet1", rowCount: Math.max(1000, rows), columnCount: Math.max(26, columns), cellData } },
  };
}

export interface LocaleToolsOptions {
  documents: Documents;
  locales: DocumentLocales;
  repository: OfficeRepository;
  events?: Events;
  license: string;
  fileOf(context: ExecutionContext, given: string, ...kinds: string[]): Promise<WorkspaceFile>;
}

export function localeTools(options: LocaleToolsOptions): Capability[] {
  const { documents, locales, repository, fileOf } = options;
  // Every document of the editors has a content language; a PDF too (GLB-035).
  const editable = [...Object.keys(kinds), "pdf"];
  const regionOf = (context: ExecutionContext) => context.localization?.formatLocale ?? productDefaults.formatLocale;

  return [
    defined<{ id: string }>({
      ...base, id: ids.get, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "drive.file", target: "id" }],
      description: "Reads a document's own locale: the language its content is written in, the locale and time zone its calculation follows, and a workbook's date system (1900 or 1904). These are the document's, the same for every reader whatever their language or zone; they are fixed from the owner's settings the first time anyone reads them. engine lists what the installed editors do not apply yet, with the reason. A document made by an import also says how the file was read.",
      input: { type: "object", required: ["id"], properties: { id: fileId } },
      output: settingsSchema,
    }, async ({ id }, context) => locales.read(callerOf(context), await fileOf(context, id, ...editable))),

    defined<DocumentLocaleUpdate>({
      ...base, id: ids.update, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "drive.file", target: "id" }],
      description: "Changes a document's own locale: contentLanguage (what its text is written in) and calculationLocale (what its formulas and date parsing follow). Give expectedVersion, the version read with office.document.locale.get; a change since then is refused as a conflict. Nothing in the document is rewritten: values, formulas and formats stay as they are. The calculation time zone is kept from the start and cannot be changed until the engine applies it. Needs edit access. Answers with the settings.",
      input: { type: "object", required: ["id", "expectedVersion"], properties: {
        id: fileId, expectedVersion: { type: "integer", minimum: 1, description: "The version the change is made to." },
        contentLanguage: tag, calculationLocale: { ...tag, description: "A BCP 47 tag of a region, such as de-DE." },
        calculationTimeZone: { type: "string", description: "Refused unless it is the zone kept already: the installed engine does not apply one." },
      } },
      output: settingsSchema,
    }, async (input, context) => locales.update(context, await fileOf(context, input.id, ...editable), input)),

    defined<Partial<CsvChoices> & { text?: string; data?: string }>({
      ...base, id: ids.preview, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
      acts: [{ act: "preview", resource: "office.input" }],
      description: "Previews how a CSV or TSV file would be imported, without importing it: the encoding, delimiter, quote, decimal and thousands separators, date order, leading-zero policy and header it would read with, each given, found in the file or taken from your format region, and why; each column's type and why; the first rows as they would become; and the questions the file leaves open, such as whether 01/02/2026 is day or month first. Give the file as text or as base64 data, and any choices already made.",
      input: { type: "object", properties: { ...sourceSchema, ...choicesSchema } },
      output: previewSchema,
    }, async (input, context) => readCsv(bytesOf(input), givenChoices(input), regionOf(context)).preview),

    defined<Partial<CsvChoices> & { text?: string; data?: string; name: string; folder?: string | null }>({
      ...base, id: ids.import, kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
      acts: [{ act: "import", resource: "drive.file", undo: "drive.file.trash" }],
      description: "Makes a spreadsheet from a CSV or TSV file, read as office.sheet.import.preview shows. Refused while the preview has questions: answer them with the choices they name, such as dateOrder or decimalSeparator; a date is never guessed. Each column keeps one type: text stays text (codes with leading zeros included, and text that looks like a formula), numbers are numbers, dates are dates of the 1900 date system shown as year-month-day, amounts keep their number, currency code and decimals. The choices, where each came from, and the columns are kept on the new spreadsheet's locale settings. Answers with the new file and that record.",
      input: { type: "object", required: ["name"], properties: {
        ...sourceSchema, ...choicesSchema,
        name: { type: "string", description: "The new spreadsheet's name." },
        folder: { type: ["string", "null"], description: "The folder or shared drive to make it in. Left out, at the top of My files." },
      } },
      output: { type: "object", required: ["file", "imported"], properties: { file: fileEntrySchema, imported: { type: "object", description: "The choices, their sources and the columns kept with the spreadsheet." } } },
    }, async (input, context) => {
      const title = input.name?.trim();
      if (!title) throw new WorkspaceError("invalid_input", "A name is needed.", { detail: { fields: ["name"] } });
      const region = regionOf(context);
      const reading = readCsv(bytesOf(input), givenChoices(input), region);
      const { questions } = reading.preview;
      if (questions.length) {
        throw new WorkspaceError("invalid_input", `The file leaves ${questions.length === 1 ? "a question" : `${questions.length} questions`} open: ${questions.map((question) => question.message).join(" ")}`, {
          detail: { fields: [...new Set(questions.map((question) => question.field))], allowed: Object.fromEntries(questions.map((question) => [question.field, question.options])) },
          hint: "Preview the file with office.sheet.import.preview, then import it again with the answers as choices.", hintCapabilities: [ids.preview],
        });
      }
      const caller = callerOf(context);
      const record: CsvImportRecord = {
        choices: reading.choices, sources: Object.fromEntries(Object.entries(reading.preview.choices).map(([key, value]) => [key, value.source])),
        columns: reading.preview.columns, rowCount: reading.preview.rowCount, formatLocale: region, importedAt: Date.now(), importedBy: caller.user,
      };
      const id = randomUUID();
      const file = await withUniver(options.license, { id, type: kinds.sheet }, async (api) => {
        const workbook = openWorkbook(api, id, title, workbookOf(id, title, reading, region));
        return documents.create(caller, { id, kind: "sheet", name: title, parentId: input.folder ?? null }, { snapshot: workbook.save(), preview: previewOf(workbook) });
      });
      // The importer made it, so their context is the one its settings are fixed from, with what the file was read with.
      await repository.fixLocale({
        workspace: caller.workspace, file: file.id, contentLanguage: context.localization?.uiLocale ?? productDefaults.uiLocale, calculationLocale: region,
        calculationTimeZone: context.localization?.timeZone ?? productDefaults.timeZone, origin: context.localization ? "caller" : "product", version: 1,
        imported: record, createdAt: record.importedAt, createdBy: caller.user, updatedAt: record.importedAt, updatedBy: caller.user,
      });
      await options.events?.publish(context, localeEvents.imported.type, { id: file.id, rows: record.rowCount, encoding: record.choices.encoding, delimiter: record.choices.delimiter }, { subject: file.id });
      return { file, imported: record };
    }),

    defined<{ id: string }>({
      ...base, id: ids.exportGet, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "office.export" }],
      description: "Reads what an export was made with, from the file it made: the document and its content revision, the format, the language, format region and time zone of whoever asked, the document's own content language, calculation locale and zone and date system, the converter and its version, the fonts, who asked and when. Fixed when the export first ran, so a retried export makes the same file. Needs read access to the exported file.",
      input: { type: "object", required: ["id"], properties: { id: { type: "string", description: "The id of the file an export made, as office.document.export answered." } } },
      output: { type: "object", required: ["source", "format", "revision", "uiLocale", "formatLocale", "timeZone", "converter", "fonts", "exportedBy", "askedAt"], properties: {
        task: { type: ["string", "null"] }, source: { type: "string" }, kind: { type: "string" }, format: { type: "string" }, revision: { type: "number" }, file: { type: ["string", "null"] },
        uiLocale: { type: "string" }, formatLocale: { type: "string" }, timeZone: { type: "string" }, contentLanguage: { type: "string" }, calculationLocale: { type: "string" },
        calculationTimeZone: { type: "string" }, dateSystem: { type: ["string", "null"] }, template: { type: ["string", "null"] },
        converter: { type: "object", properties: { name: { type: "string" }, version: { type: "string" } } },
        fonts: { type: "object", properties: { provider: { type: "string" }, sets: { type: "array", items: { type: "object" } } } },
        exportedBy: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } } }, askedAt: { type: "string" },
      } },
    }, async ({ id }, context) => {
      const file = await documents.find(callerOf(context), id);
      const record = file && await repository.exportOf(context.workspace, file.id);
      if (!record) throw new WorkspaceError("not_found", "There is no export that made a file with this id, or you cannot read the file.");
      const { workspace: _workspace, id: _id, ...exported } = record;
      return exported;
    }),
  ];
}
