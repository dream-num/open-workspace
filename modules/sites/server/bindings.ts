import { createHash, randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import {
  BINDING_NAME, CELL_ADDRESS, cellReference, bindingFieldTypes, bindingOperations, filterOperators, MOST_PAGE_RECORDS, PAGE_RECORDS, SUBMISSION_ID,
  type BindingAccess, type BindingField, type BindingOperation, type BindingProblem, type BindingState, type BindingTarget, type BindingView,
  type BindingWatch, type BoundExport, type BoundFilter, type BoundFormat, type BoundQuery, type BoundRecords, type BoundSubmission, type BoundTrial, type BoundValue, type DataBinding,
} from "@open-workspace/sites-contracts";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { SiteAccessService } from "./access.ts";
import type { Drafts, Limits } from "./drafts.ts";
import type { SitesRepository, StoredVersion } from "./repository.ts";

/*
 * A Site bound to a sheet, on the server (docs/design/sites.md, sections 5 and 6; S2). Everything here turns on who
 * is asking:
 *
 * - **As the visitor.** A binding's data is read, written and downloaded with the permission the person looking at the
 *   page has on the workbook at that moment, asked of Drive at every call and again by the spreadsheet's own service:
 *   never the Site owner's, the publisher's or the binder's (SITE-07). Sharing a Site shares no sheet. Someone who
 *   signs in to nothing reaches none of this: every way in here asks who is calling.
 * - **A binding is the whole of what a page can reach.** A request names a binding of the Site and, at most, fields
 *   of it. No input here takes a file, a worksheet or a range, so nothing a page sends can widen a binding; a field
 *   that is not the binding's is refused, not dropped (SAT-08, SAT-15).
 * - **A binding is kept by what stays.** The workbook, the worksheet's id, a named range's or a table's id, and
 *   columns by their headers (SITE-04). It is resolved again at every call; one whose target is gone answers that it
 *   needs repair, never with what it held before.
 * - **The sheet engine is not here.** The spreadsheet is reached through the office module's `office.range.*`
 *   capabilities, run through the catalog's pipeline as the visitor, as the company home runs Drive's (home.ts). A
 *   workspace without them keeps its Sites, and a binding there answers that it is unavailable (SITE-03).
 * - **A form adds one record.** The submission's id is the key of the one change of the workbook: sent again, it
 *   answers with the record already there. Who submitted and when are written by the server, and a value a page sends
 *   for them is refused (SITE-14).
 * - **Changing a binding is not changing the page.** It needs the right to edit the draft and, on the workbook, the
 *   right to read it, or to edit it for a binding that writes, asked of the person who makes the change (SITE-06).
 */

/** A binding as a person or a program gives it to make or change one. */
export interface BindingInput {
  name?: string;
  /** The workbook's file id. */
  source?: string;
  /** The worksheet's id, with a target by id. */
  sheet?: string;
  /** A named range or a table by id, or a block picked by its addresses, which is kept as a named range. */
  target?: { name?: string; table?: string; cell?: string; range?: string; sheet?: string; as?: string };
  direction?: "read" | "readwrite";
  allow?: { download?: boolean };
  fields?: Partial<BindingField>[];
  operations?: BindingOperation[];
}

export function checkedBindingTarget(target: BindingInput["target"]) {
  const picked = target ?? {};
  if ([picked.name, picked.table, picked.range, picked.cell].filter((part) => part !== undefined).length !== 1) {
    throw new WorkspaceError("invalid_input", "Give the target as one of name, a named range's id; table, a table's id; range, a block such as A5:C20; or cell, a fixed address such as B2.");
  }
  return picked;
}

interface RangeFound { state: "found"; sheet: { id: string; name: string }; range: string; headers: string[]; rows: BoundValue[][] }
interface RangeMissing { state: "missing"; missing: "sheet" | "name" | "table" }
interface RangeAppended { state: "appended"; row: number; record: Record<string, BoundValue> }
interface RangeTried { state: "tried"; row: number; record: Record<string, BoundValue> }

export interface BindingsOptions {
  repository: SitesRepository;
  drafts: Drafts;
  access: SiteAccessService;
  documents: Documents;
  /** The catalog's pipeline, through which the spreadsheet is reached as the caller. */
  registry?: CapabilityRegistry;
  memberships?: Memberships;
  events?: Events;
  limits(context: ExecutionContext): Promise<Limits>;
}

const READ = "office.range.read";
const APPEND = "office.range.append";
const NAME = "office.range.name";
const TRY = "office.range.try";
const LOCALE = "office.document.locale.get";

const noAccess = "The data shown here is kept in a sheet that has not been shared with you. Ask the sheet's owner for access.";
const noEdit = "Adding a record here needs permission to edit the sheet it is kept in, which you have not been given. Ask the sheet's owner to let you edit it. Access to this one form alone cannot be given yet.";
const repairText: Record<BindingProblem, string> = {
  source: "The spreadsheet it is bound to was deleted or is in Trash. Bind it to another, or restore the spreadsheet.",
  sheet: "The worksheet it is bound to was deleted. Bind it again.",
  name: "The named range it is bound to was deleted or no longer covers cells of that worksheet. Bind it again.",
  table: "The table it is bound to was deleted. Bind it again.",
  field: "A column it shows no longer has its header in the sheet.",
  office: "Spreadsheets are not available in this workspace, so bound data cannot be read.",
};

const needsRepair = (binding: DataBinding, problem: BindingProblem, message = repairText[problem]) =>
  new WorkspaceError("precondition_failed", `This part of the page is unavailable: it needs repair by the Site's editors. ${message}`, { detail: { binding: binding.id, name: binding.name, problem }, retryable: false });

const targetInput = (target: BindingTarget) => "cell" in target ? { cell: target.cell } : "table" in target ? { table: target.table.id } : { name: target.name.id };

/**
 * A date as a sheet keeps it, a serial number of days, as the date it is, by the workbook's own date system (G8,
 * GLB-041): 25569 is 1970-01-01 in the 1900 system and 24107 in the 1904 one.
 */
const serialDate = (serial: number, system: BoundFormat["dateSystem"] = "1900") =>
  new Date(Math.round((serial - (system === "1904" ? 24107 : 25569)) * 86_400_000)).toISOString().slice(0, 10);

/** What a cell holds, as a field of its type shows it: typed, never read back from what a sheet displays (GLB-042). */
function shown(value: BoundValue, type: BindingField["type"], system?: BoundFormat["dateSystem"]): BoundValue {
  if (value === null || value === "") return null;
  if (type === "number") return value;
  if (type === "boolean") return typeof value === "boolean" ? value : /^(true|yes|1)$/i.test(String(value));
  if (type === "date") return typeof value === "number" ? serialDate(value, system) : String(value);
  return typeof value === "boolean" ? value : String(value);
}

/** What a form sent for a field, as the cell it becomes, or a refusal that says what is wrong with it. */
function written(field: BindingField, value: unknown): BoundValue {
  const wrong = (what: string) => new WorkspaceError("invalid_input", `${field.header} ${what}.`, { detail: { fields: [field.header] } });
  if (value === null || value === undefined || value === "") return null;
  if (field.type === "number") {
    const number = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
    if (!Number.isFinite(number)) throw wrong("is a number");
    return number;
  }
  if (field.type === "boolean") {
    if (typeof value === "boolean") return value;
    if (value === "true" || value === "false") return value === "true";
    throw wrong("is true or false");
  }
  if (typeof value !== "string") throw wrong(field.type === "date" ? "is a date, written as 2026-11-24" : "is text");
  if (value.length > 10_000) throw wrong("holds at most 10000 characters");
  if (field.type === "date") {
    if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/.test(value) || Number.isNaN(Date.parse(value))) throw wrong("is a date, written as 2026-11-24");
    return value;
  }
  if (field.type === "choice" && !(field.choices ?? []).includes(value)) throw wrong(`is one of: ${(field.choices ?? []).join(", ")}`);
  return value;
}

const text = (value: BoundValue) => value === null ? "" : String(value);
function compared(left: BoundValue, right: BoundValue) {
  if (left === null || right === null) return left === right ? 0 : left === null ? 1 : -1;
  if (typeof left === "number" && typeof right === "number") return left - right;
  return text(left).localeCompare(text(right), undefined, { numeric: true, sensitivity: "base" });
}
function passes(value: BoundValue, { operator, value: wanted }: BoundFilter) {
  if (operator === "contains") return text(value).toLowerCase().includes(String(wanted).toLowerCase());
  if (operator === "equals") return typeof value === "number" && typeof wanted !== "boolean" && String(wanted).trim() !== "" && Number.isFinite(Number(wanted)) ? value === Number(wanted) : text(value).toLowerCase() === String(wanted).toLowerCase();
  if (value === null) return false;
  const order = typeof value === "number" && Number.isFinite(Number(wanted)) ? value - Number(wanted) : compared(value, typeof wanted === "boolean" ? String(wanted) : wanted);
  return operator === "above" ? order > 0 : order < 0;
}

/** A cell of a CSV file. Text that a spreadsheet would run as a formula when the file is opened is marked as text. */
function csvCell(value: BoundValue) {
  let cell = text(value);
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(cell)) cell = `'${cell}`;
  return /[",\r\n]/.test(cell) ? `"${cell.replaceAll("\"", "\"\"")}"` : cell;
}

export function bindings(options: BindingsOptions) {
  const { repository, drafts, access, documents, registry, memberships, events } = options;
  const hasOffice = () => Boolean(registry?.definitions().some((definition) => definition.id === READ));

  /** Runs one of the office module's range capabilities through the pipeline, as the caller and nobody else. */
  async function office<Output>(context: ExecutionContext, id: string, input: object, key?: string): Promise<Output> {
    if (!registry || !hasOffice()) throw new WorkspaceError("unavailable", repairText.office, { retryable: false });
    // A key of the outer call is not this call's: only a submission names one for the workbook's change.
    const { idempotencyKey: _outer, ...caller } = context;
    return await registry.execute(id, input, key ? { ...caller, idempotencyKey: key } : caller) as Output;
  }

  const bindingsOf = (version: StoredVersion): DataBinding[] => version.settings.bindings ?? [];

  /**
   * The workbook's own settings, read as the caller (G8): its date system decides what a serial is, and its locale is
   * said with the values so that a page shows them in its visitor's format. Unknown where they cannot be read.
   */
  async function formatOf(context: ExecutionContext, binding: DataBinding): Promise<BoundFormat | undefined> {
    if (!registry?.definitions().some((definition) => definition.id === LOCALE)) return undefined;
    const { idempotencyKey: _outer, ...caller } = context;
    const found = await registry.execute(LOCALE, { id: binding.source.id }, caller).catch(() => undefined) as
      { dateSystem: "1900" | "1904" | null; contentLanguage: string; calculationLocale: string; calculationTimeZone: string } | undefined;
    return found && { dateSystem: found.dateSystem ?? "1900", contentLanguage: found.contentLanguage, calculationLocale: found.calculationLocale, calculationTimeZone: found.calculationTimeZone };
  }

  /**
   * The version whose bindings a call works with, once the caller may see it: the release the Site's address serves
   * now, for whoever may see the published site, or a version of the draft, for its editors and publishers.
   */
  async function versionFor(context: ExecutionContext, site: string, version?: number): Promise<StoredVersion> {
    if (version !== undefined) await access.preview(context, site);
    else await access.view(context, site);
    const project = await drafts.project(context, site);
    const release = version === undefined && project.release ? await repository.release(context.workspace, project.release) : undefined;
    if (version === undefined && !release) throw new WorkspaceError("not_found", "This Site is not published yet.");
    const number = release?.version ?? version!;
    const found = number >= 1 ? await drafts.version(context.workspace, site, number) : undefined;
    if (!found) throw new WorkspaceError("not_found", `The draft has no version ${number}.`);
    return found;
  }

  function bindingIn(version: StoredVersion, given: string): DataBinding {
    const found = bindingsOf(version).find((binding) => binding.id === given || binding.name === given);
    if (!found) throw new WorkspaceError("not_found", `This Site has no binding ${given}.`, { hint: "List its bindings with `sites.binding.list`.", hintCapabilities: ["sites.binding.list"] });
    return found;
  }

  /** Whether the caller may do an action to the workbook now, by Drive's own answer. A workbook of another organization is nobody's. */
  const may = (context: ExecutionContext, binding: DataBinding, action: "read" | "edit" | "export") =>
    binding.source.workspace === context.workspace ? documents.allowed(callerOf(context), binding.source.id, action).catch(() => false) : Promise.resolve(false);

  /** What the caller may do with a binding's data now, each refusal with its reason. */
  async function accessTo(context: ExecutionContext, binding: DataBinding): Promise<BindingAccess> {
    const reasons: BindingAccess["reasons"] = {};
    const read = await may(context, binding, "read");
    if (!read) reasons.read = noAccess;
    const appends = binding.operations.includes("append") && binding.direction === "readwrite";
    const append = appends && await may(context, binding, "edit");
    if (!append) reasons.append = appends ? noEdit : "This part of the page does not take new records.";
    const download = binding.allow.download && read && await may(context, binding, "export");
    if (!download) reasons.download = !binding.allow.download ? "Downloads are not offered for this data." : !read ? noAccess : "The owner of the sheet does not allow copies of it to be taken.";
    const cell = "cell" in binding.target;
    return { read, append, download, reasons, ...(cell && { writeCell: read && binding.direction === "readwrite" && await may(context, binding, "edit") }) };
  }

  /** The target's headers and rows as the caller may read them, or a refusal: no access, or a binding to repair. */
  async function rangeOf(context: ExecutionContext, binding: DataBinding): Promise<RangeFound> {
    if (!await may(context, binding, "read")) throw new WorkspaceError("forbidden", noAccess, { detail: { binding: binding.id, name: binding.name }, retryable: false });
    const found = await office<RangeFound | RangeMissing>(context, READ, { id: binding.source.id, sheet: binding.sheet.id, ...targetInput(binding.target) }).catch((error: unknown) => {
      // Access that ended between the two questions is the same refusal, and says nothing of the file.
      if (isWorkspaceError(error) && (error.code === "not_found" || error.code === "forbidden")) throw new WorkspaceError("forbidden", noAccess, { detail: { binding: binding.id, name: binding.name }, retryable: false });
      throw error;
    });
    if (found.state === "missing") throw needsRepair(binding, found.missing);
    return found;
  }

  async function readScalar(context: ExecutionContext, id: string, sheetId: string, address: string) {
    return office<{ value: BoundValue; input: boolean }>(context, "office.sheet.cell.get", { id, sheetId, cell: address });
  }

  async function approvedCell(context: ExecutionContext, site: string, reference: string, version?: number) {
    const snapshot = await versionFor(context, site, version);
    for (const binding of bindingsOf(snapshot)) {
      if (!("cell" in binding.target)) continue;
      const address = binding.target.cell;
      if (binding.id === reference || binding.name === reference || cellReference(binding.source.id, binding.sheet.id, address) === reference) {
        return { binding, address, access: await accessTo(context, binding) };
      }
    }
    throw new WorkspaceError("not_found", "This Site has no approved binding for that cell.");
  }

  /** Where each of these fields is in the target now, by its header. */
  function columnsOf(binding: DataBinding, headers: string[], fields: BindingField[]) {
    return fields.map((field) => {
      const column = headers.indexOf(field.header);
      if (column < 0) throw needsRepair(binding, "field", `The sheet no longer has a column headed "${field.header}".`);
      return { field, column };
    });
  }

  /** The fields a request names, each one a visible field of the binding. What is not is refused, never left out silently. */
  function visibleFields(binding: DataBinding, asked: string[] | undefined, what: string): BindingField[] {
    const visible = binding.fields.filter((field) => field.visible);
    if (asked === undefined) return visible;
    return asked.map((header) => {
      const field = visible.find((entry) => entry.header === header);
      if (!field) throw new WorkspaceError("forbidden", `${header} is not a field this binding shows, so it cannot be ${what}. Its fields are: ${visible.map((entry) => entry.header).join(", ")}.`, { detail: { binding: binding.id, fields: visible.map((entry) => entry.header) }, retryable: false });
      return field;
    });
  }

  /** The records a query leaves, filtered and sorted, each with the fields asked for. */
  async function records(context: ExecutionContext, binding: DataBinding, query: BoundQuery) {
    if (!binding.operations.includes("list")) throw new WorkspaceError("forbidden", "This binding does not list its records.", { retryable: false });
    // Everything a request names is checked against the binding before the sheet is read.
    const fields = visibleFields(binding, query.fields, "read");
    const filters = (query.filters ?? []).map((filter) => ({ filter, field: visibleFields(binding, [filter.field], "filtered by")[0] }));
    const sort = query.sort ? { field: visibleFields(binding, [query.sort.field], "sorted by")[0], descending: query.sort.direction === "descending" } : undefined;
    const range = await rangeOf(context, binding);
    const format = await formatOf(context, binding);
    const needed = [...new Set([...fields, ...filters.map((entry) => entry.field), ...(sort ? [sort.field] : [])])];
    const at = new Map(columnsOf(binding, range.headers, needed).map(({ field, column }) => [field.header, column]));
    const value = (row: BoundValue[], field: BindingField) => shown(row[at.get(field.header)!] ?? null, field.type, format?.dateSystem);
    let rows = range.rows.filter((row) => row.some((cell) => cell !== null && cell !== ""));
    rows = rows.filter((row) => filters.every(({ filter, field }) => passes(value(row, field), filter)));
    if (sort) rows = [...rows].sort((left, right) => compared(value(left, sort.field), value(right, sort.field)) * (sort.descending ? -1 : 1));
    return { fields, format, rows: rows.map((row) => Object.fromEntries(fields.map((field) => [field.header, value(row, field)]))) };
  }

  /**
   * The record a form sends, checked against the binding: every value is for a field a form may set, of its type, and
   * for a record to keep the required ones are there. The fields the server fills are added: who submitted, as the
   * organization knows the caller, and the headers that take the time of the change.
   */
  async function recordFor(context: ExecutionContext, binding: DataBinding, values: Record<string, unknown>, complete: boolean) {
    for (const header of Object.keys(values)) {
      const field = binding.fields.find((entry) => entry.header === header);
      const refuse = (why: string) => new WorkspaceError("forbidden", `${header} ${why}`, { detail: { binding: binding.id, fields: binding.fields.filter((entry) => entry.writable).map((entry) => entry.header) }, retryable: false });
      if (!field) throw refuse("is not a field of this binding, so a record cannot set it.");
      if (field.filledBy) throw refuse(`is filled by the server with ${field.filledBy === "time" ? "the time of the submission" : "who submitted"}; a page cannot set it.`);
      if (!field.writable) throw refuse("is not a field a form may set.");
    }
    const record: Record<string, BoundValue> = {};
    const missing: string[] = [];
    for (const field of binding.fields.filter((entry) => entry.writable)) {
      const value = written(field, values[field.header]);
      if (value === null && field.required) missing.push(field.header);
      if (value !== null) record[field.header] = value;
    }
    if (complete && missing.length) throw new WorkspaceError("invalid_input", `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} required.`, { detail: { fields: missing } });
    const submitters = binding.fields.filter((field) => field.filledBy === "submitter");
    if (submitters.length) {
      const person = (await memberships?.people(context.workspace, [context.actor.id]).catch(() => []))?.[0];
      const who = person?.email ? `${person.name} <${person.email}>` : person?.name ?? context.actor.name;
      for (const field of submitters) record[field.header] = who;
    }
    const stamp = binding.fields.filter((field) => field.filledBy === "time").map((field) => field.header);
    return { record, stamp };
  }

  /** A record's fields a visitor is shown: the visible and the writable ones, each as its type shows it. */
  const shownRecord = (binding: DataBinding, record: Record<string, BoundValue>) =>
    Object.fromEntries(binding.fields.filter((field) => field.visible || field.writable).map((field) => [field.header, shown(record[field.header] ?? null, field.type)]));

  /* ---- changing what a Site is bound to ---- */

  /** A binding as given, checked in itself and against the workbook, as the person who makes the change. */
  async function checked(context: ExecutionContext, given: BindingInput, others: DataBinding[], id: string): Promise<DataBinding> {
    const invalid = (message: string) => new WorkspaceError("invalid_input", message);
    // Older saved proposals may predate the input schema. Check their shape again on acceptance.
    const object = (value: unknown) => value === undefined || (typeof value === "object" && value !== null && !Array.isArray(value));
    if (!object(given) || typeof (given.name ?? "") !== "string" || typeof (given.source ?? "") !== "string" || typeof (given.sheet ?? "") !== "string" || !object(given.target) || !object(given.allow)
      || (given.fields !== undefined && (!Array.isArray(given.fields) || given.fields.some((field) => !object(field) || field === undefined)))
      || (given.operations !== undefined && !Array.isArray(given.operations))
      || Object.values(given.target ?? {}).some((part) => typeof part !== "string")) {
      throw invalid("A binding names a spreadsheet in source, a target, and its fields and operations as lists, as sites.binding.create describes them.");
    }
    const name = given.name?.trim() ?? "";
    if (!BINDING_NAME.test(name)) throw invalid("A binding's name is what the page declares it by, such as equipment: lower-case letters, digits and hyphens, starting with a letter, at most 40 characters.");
    if (others.some((other) => other.name === name)) throw invalid(`This Site has a binding named ${name} already.`);
    if (!given.source) throw invalid("Name the spreadsheet to bind to in source, by its file id.");
    const operations: BindingOperation[] = [...new Set<BindingOperation>(given.operations ?? (given.target?.cell !== undefined ? ["cell"] : ["list"]))];
    if (!operations.length || operations.some((operation) => !(bindingOperations as readonly string[]).includes(operation))) throw invalid(`A binding's operations are ${bindingOperations.join(" and ")}.`);
    const direction = given.direction ?? (operations.includes("append") ? "readwrite" : "read");
    if (operations.includes("append") && direction !== "readwrite") throw invalid("A binding that adds records has the direction readwrite.");
    const writes = direction === "readwrite";

    // The workbook, as the person binding may reach it: to read it, and to edit it for a binding that writes (SITE-06).
    const caller = callerOf(context);
    const file = await documents.find(caller, given.source);
    if (!file || !await documents.allowed(caller, given.source, "read")) {
      throw new WorkspaceError("forbidden", "Binding a Site to a spreadsheet needs permission to read the spreadsheet. There is no such spreadsheet, or it has not been shared with you.", { retryable: false });
    }
    if (file.kind !== "sheet") throw invalid(`${file.name} is not a spreadsheet. A binding points at a named range or a table of one.`);
    if (writes && !await documents.allowed(caller, given.source, "edit")) {
      throw new WorkspaceError("forbidden", `A binding that adds records needs permission to edit ${file.name}, and you can only view it. Ask its owner to let you edit it, or bind it for reading only.`, { retryable: false });
    }

    // What it points at, and the headers there now. A block picked by its addresses is read first and named last, once
    // everything else holds, so that a binding that is refused leaves no name behind in the workbook.
    let sheet = given.sheet;
    let target: BindingTarget | undefined;
    const picked = checkedBindingTarget(given.target);
    if (picked.cell !== undefined) {
      if (!sheet || !CELL_ADDRESS.test(picked.cell) || operations.length !== 1 || operations[0] !== "cell" || given.fields?.length || given.allow?.download) {
        throw invalid("A cell binding takes a worksheet id and one uppercase cell address. It has no record fields or download.");
      }
      if (others.some((other) => other.source.id === given.source && other.sheet.id === sheet && "cell" in other.target && other.target.cell === picked.cell)) {
        throw invalid("This cell already has a binding in the Site.");
      }
      const current = await readScalar(context, given.source, sheet, picked.cell);
      if (writes && !current.input) throw invalid("Bind a formula or rich-text cell for reading only.");
      return { id, name, source: { workspace: context.workspace, type: "drive.file", id: given.source }, sheet: { id: sheet },
        target: { cell: picked.cell }, direction, allow: { download: false }, fields: [], operations };
    }
    if (operations.includes("cell")) throw invalid("The cell operation needs a cell target.");
    let headers: string[];
    if (picked.range !== undefined) {
      const block = await office<{ values: BoundValue[][] }>(context, "office.sheet.read", { id: given.source, range: picked.range, ...(picked.sheet ? { sheet: picked.sheet } : {}) });
      headers = (block.values[0] ?? []).map((cell) => String(cell ?? "").trim()).filter(Boolean);
    } else {
      if (!sheet) throw invalid("Name the worksheet in sheet, by its id: office.range.list gives the ids of a spreadsheet's worksheets, named ranges and tables.");
      target = picked.table !== undefined ? { table: { id: picked.table } } : { name: { id: picked.name! } };
      const found = await office<RangeFound | RangeMissing>(context, READ, { id: given.source, sheet, ...targetInput(target) });
      if (found.state === "missing") throw invalid(`The spreadsheet has no such ${found.missing === "sheet" ? "worksheet" : found.missing === "table" ? "table in that worksheet" : "named range in that worksheet"}. office.range.list gives the ones it has.`);
      headers = found.headers.filter(Boolean);
    }
    if (!headers.length) throw invalid("The first row of the target is its headers, and it is empty. Give the columns headers first.");

    const asked: Partial<BindingField>[] = given.fields ?? headers.map((header) => ({ header }));
    if (!asked.length || asked.length > 200) throw invalid("A binding has 1 to 200 fields.");
    const fields = asked.map((field): BindingField => {
      const header = typeof field.header === "string" ? field.header.trim() : "";
      if (!headers.includes(header)) throw invalid(`The target has no column headed "${header}". Its headers are: ${headers.join(", ")}.`);
      const type = field.type ?? "text";
      if (!(bindingFieldTypes as readonly string[]).includes(type)) throw invalid(`${header}: a field's type is one of ${bindingFieldTypes.join(", ")}.`);
      if (field.filledBy !== undefined && field.filledBy !== "submitter" && field.filledBy !== "time") throw invalid(`${header}: the server fills a field with submitter or time.`);
      if (field.filledBy && !operations.includes("append")) throw invalid(`${header}: the server fills a field when a record is added, and this binding adds none.`);
      const writable = field.filledBy ? false : field.writable ?? operations.includes("append");
      if (field.filledBy && field.writable) throw invalid(`${header} is filled by the server, so a page cannot set it.`);
      if (writable && !writes) throw invalid(`${header} cannot be writable in a binding that only reads.`);
      const choices = type === "choice" ? [...new Set((field.choices ?? []).map((choice) => String(choice)))] : undefined;
      if (type === "choice" && (!choices!.length || choices!.length > 200)) throw invalid(`${header}: a choice names 1 to 200 values it may take, in choices.`);
      return {
        header, type, visible: field.visible ?? true, writable, required: Boolean(field.required) && !field.filledBy,
        ...(choices ? { choices } : {}), ...(field.filledBy ? { filledBy: field.filledBy } : {}),
      };
    });
    if (new Set(fields.map((field) => field.header)).size !== fields.length) throw invalid("A field is named twice.");
    if (operations.includes("list") && !fields.some((field) => field.visible)) throw invalid("A binding that lists records shows at least one field.");
    if (operations.includes("append") && !fields.some((field) => field.writable)) throw invalid("A binding that adds records has at least one field a form may set.");
    const hidden = fields.find((field) => field.required && !field.writable);
    if (hidden) throw invalid(`${hidden.header} is required and no form may set it.`);
    if (!target) {
      // Kept as a named range of the workbook, made as this person's change, so that it follows inserted rows (SITE-14).
      const named = await office<{ sheet: { id: string }; name: { id: string } }>(context, NAME, { id: given.source, range: picked.range, ...(picked.sheet ? { sheet: picked.sheet } : {}), ...(picked.as ? { name: picked.as } : {}) });
      sheet = named.sheet.id;
      target = { name: { id: named.name.id } };
    }
    return {
      id, name, source: { workspace: context.workspace, type: "drive.file", id: given.source }, sheet: { id: sheet! }, target, direction,
      allow: { download: Boolean(given.allow?.download) }, fields, operations,
    };
  }

  /** Writes the draft's bindings as its next version and tells of the change. */
  async function store(context: ExecutionContext, site: string, baseVersion: number, next: DataBinding[], changed: { binding: string; change: "created" | "updated" | "removed" }, decide?: (store: SitesRepository) => Promise<void>) {
    const version = await drafts.change(context, site, baseVersion, { bindings: next }, await options.limits(context), {
      decide: async (inside) => {
        await decide?.(inside);
        if (events) await events.publish(context, "sites.binding.changed", { site, binding: changed.binding, change: changed.change, version: baseVersion + 1 }, { subject: site });
      },
    });
    return version.version;
  }

  /** The draft as it is at `baseVersion`, for a change of its bindings by someone who may edit it. */
  async function draftAt(context: ExecutionContext, site: string, baseVersion: number) {
    await access.edit(context, site);
    const project = await drafts.project(context, site);
    if (project.version !== baseVersion) {
      throw new WorkspaceError("conflict", `The draft changed since version ${baseVersion}: it is at version ${project.version} now. Read it again with sites.project.get and send the change based on version ${project.version}.`);
    }
    return (await drafts.version(context.workspace, site, baseVersion))!;
  }

  /** The binding without what only the people who work on the Site may know: where its data is. */
  const viewOf = async (context: ExecutionContext, binding: DataBinding): Promise<BindingView> => ({
    id: binding.id, name: binding.name, operations: binding.operations,
    fields: binding.fields.filter((field) => field.visible || field.writable || field.filledBy)
      .map(({ header, type, visible, writable, required, choices, filledBy }) => ({ header, type, visible, writable, required, ...(choices ? { choices } : {}), ...(filledBy ? { filledBy } : {}) })),
    access: await accessTo(context, binding),
  });

  async function stateOf(context: ExecutionContext, binding: DataBinding): Promise<BindingState> {
    const state = (kind: BindingState["state"], problem?: BindingProblem, message?: string): BindingState =>
      ({ binding: binding.id, name: binding.name, state: kind, ...(problem ? { problem, message: message ?? repairText[problem] } : message ? { message } : {}) });
    if (!hasOffice()) return state("unavailable", "office");
    const entry = binding.source.workspace === context.workspace ? await documents.entry(context.workspace, binding.source.id) : undefined;
    if (!entry || entry.trashedAt || entry.inTrash) return state("repair", "source");
    try {
      if ("cell" in binding.target) {
        if (!await may(context, binding, "read")) return state("unknown");
        await readScalar(context, binding.source.id, binding.sheet.id, binding.target.cell);
        return state("ready");
      }
      const range = await rangeOf(context, binding);
      columnsOf(binding, range.headers, binding.fields);
      return state("ready");
    } catch (error) {
      if (!isWorkspaceError(error)) throw error;
      if (error.code === "precondition_failed") {
        const detail = error.toBody().detail as { problem?: BindingProblem } | undefined;
        return state("repair", detail?.problem ?? "name", error.message.replace(/^This part of the page is unavailable: it needs repair by the Site's editors\. /, ""));
      }
      if (error.code === "forbidden") return state("unknown", undefined, "You cannot read the spreadsheet it is bound to, so whether it still resolves is not said.");
      return state("unavailable", undefined, error.message);
    }
  }

  return {
    hasOffice,
    /** The draft's bindings, or a version's, as its editors and publishers see them. */
    async list(context: ExecutionContext, site: string, version?: number): Promise<{ version: number; bindings: DataBinding[] }> {
      await access.preview(context, site);
      const number = version ?? (await drafts.project(context, site)).version;
      const found = await drafts.version(context.workspace, site, number);
      if (!found) throw new WorkspaceError("not_found", `The draft has no version ${number}.`);
      return { version: number, bindings: bindingsOf(found) };
    },
    async create(context: ExecutionContext, site: string, baseVersion: number, given: BindingInput, decide?: (store: SitesRepository) => Promise<void>) {
      const before = await draftAt(context, site, baseVersion);
      if (bindingsOf(before).length >= 50) throw new WorkspaceError("invalid_input", "A Site has at most 50 bindings.");
      const binding = await checked(context, given, bindingsOf(before), randomUUID());
      return { binding, version: await store(context, site, baseVersion, [...bindingsOf(before), binding], { binding: binding.id, change: "created" }, decide) };
    },
    /** Changes a binding. What it becomes is checked whole, as if the person changing it made it. */
    async update(context: ExecutionContext, site: string, baseVersion: number, given: string, change: BindingInput) {
      const before = await draftAt(context, site, baseVersion);
      const current = bindingIn(before, given);
      const others = bindingsOf(before).filter((binding) => binding.id !== current.id);
      const retargeted = change.source !== undefined || change.sheet !== undefined || change.target !== undefined;
      const binding = await checked(context, {
        name: change.name ?? current.name, source: change.source ?? current.source.id,
        ...(retargeted ? { sheet: change.sheet, target: change.target } : { sheet: current.sheet.id, target: targetInput(current.target) }),
        operations: change.operations ?? current.operations, direction: change.direction ?? (change.operations ? undefined : current.direction),
        allow: { download: change.allow?.download ?? current.allow.download }, fields: change.fields ?? current.fields,
      }, others, current.id);
      const next = bindingsOf(before).map((entry) => entry.id === current.id ? binding : entry);
      return { binding, version: await store(context, site, baseVersion, next, { binding: binding.id, change: "updated" }) };
    },
    /** Takes a binding off the draft. The workbook, and the named range it pointed at, stay as they are. */
    async remove(context: ExecutionContext, site: string, baseVersion: number, given: string) {
      const before = await draftAt(context, site, baseVersion);
      const current = bindingIn(before, given);
      return { binding: current.id, version: await store(context, site, baseVersion, bindingsOf(before).filter((binding) => binding.id !== current.id), { binding: current.id, change: "removed" }) };
    },
    /** Resolves every binding of a version as the caller, for its editors and publishers: which are ready and which need repair. */
    async validate(context: ExecutionContext, site: string, version?: number): Promise<{ version: number; bindings: BindingState[] }> {
      await access.preview(context, site);
      const number = version ?? (await drafts.project(context, site)).version;
      const found = await drafts.version(context.workspace, site, number);
      if (!found) throw new WorkspaceError("not_found", `The draft has no version ${number}.`);
      const states: BindingState[] = [];
      for (const binding of bindingsOf(found)) states.push(await stateOf(context, binding));
      return { version: number, bindings: states };
    },

    /* ---- the data, as whoever is looking ---- */

    async readCell(context: ExecutionContext, site: string, reference: string, version?: number) {
      const { binding, address, access } = await approvedCell(context, site, reference, version);
      if (!access.read) return { binding: binding.id, readable: false, writable: false, value: null };
      const result = await readScalar(context, binding.source.id, binding.sheet.id, address);
      return { binding: binding.id, readable: true, writable: Boolean(access.writeCell && result.input), value: result.value };
    },
    async writeCell(context: ExecutionContext, site: string, reference: string, expected: BoundValue, value: BoundValue, version?: number) {
      const { binding, address, access } = await approvedCell(context, site, reference, version);
      if (!access.writeCell) throw new WorkspaceError("forbidden", "Writing this cell requires an editable cell binding and edit access to its spreadsheet.");
      return office<{ value: BoundValue }>(context, "office.sheet.cell.set", { id: binding.source.id, sheetId: binding.sheet.id, cell: address, expected, value });
    },
    /** The bindings of what the caller is shown, each with what they may do with it now. */
    async views(context: ExecutionContext, site: string, version?: number): Promise<BindingView[]> {
      const found = await versionFor(context, site, version);
      const views: BindingView[] = [];
      for (const binding of bindingsOf(found)) views.push(await viewOf(context, binding));
      return views;
    },
    /** Whether the caller may still see, add to and download a binding's data: asked while a page stays open (SAT-17). */
    async check(context: ExecutionContext, site: string, given: string, version?: number): Promise<BindingAccess> {
      return accessTo(context, bindingIn(await versionFor(context, site, version), given));
    },
    async query(context: ExecutionContext, site: string, given: string, query: BoundQuery = {}, version?: number): Promise<BoundRecords> {
      const binding = bindingIn(await versionFor(context, site, version), given);
      const pageSize = Math.min(Math.max(Math.trunc(query.pageSize ?? PAGE_RECORDS), 1), MOST_PAGE_RECORDS);
      const page = Math.max(Math.trunc(query.page ?? 1), 1);
      for (const filter of query.filters ?? []) {
        if (!(filterOperators as readonly string[]).includes(filter.operator)) throw new WorkspaceError("invalid_input", `A filter's operator is one of ${filterOperators.join(", ")}.`);
      }
      const { fields, rows, format } = await records(context, binding, query);
      return {
        binding: binding.id, fields: fields.map(({ header, type }) => ({ header, type })), ...(format ? { format } : {}), records: rows.slice((page - 1) * pageSize, page * pageSize),
        total: rows.length, page, pageSize,
      };
    },
    /**
     * Adds one record through a binding, as the caller's own change of the workbook. The checks, in order: the caller
     * sees the Site; the binding adds records; the caller may edit the workbook; every value is for a field a form
     * may set; the required ones are there and each is of its type. Then the fields the server fills are added, and
     * the record is appended under the submission's key, so that the same submission is one record however often sent.
     */
    async append(context: ExecutionContext, site: string, given: string, values: Record<string, unknown>, submission: string, version?: number): Promise<BoundSubmission> {
      const binding = bindingIn(await versionFor(context, site, version), given);
      if (!SUBMISSION_ID.test(submission)) throw new WorkspaceError("invalid_input", "A submission's id is 8 to 100 letters, digits, hyphens and underscores, made once for a record and sent again when it is retried.");
      if (!binding.operations.includes("append") || binding.direction !== "readwrite") throw new WorkspaceError("forbidden", "This binding does not take new records.", { retryable: false });
      if (!await may(context, binding, "edit")) {
        throw new WorkspaceError("forbidden", await may(context, binding, "read") ? noEdit : noAccess, { detail: { binding: binding.id, name: binding.name }, retryable: false });
      }
      const { record, stamp } = await recordFor(context, binding, values, true);
      const key = `sites.binding:${site}:${binding.id}:${submission}`;
      const added = await office<RangeAppended | RangeMissing>(context, APPEND, {
        id: binding.source.id, sheet: binding.sheet.id, ...targetInput(binding.target), record, ...(stamp.length ? { stamp } : {}),
      }, key).catch((error: unknown) => {
        if (!isWorkspaceError(error)) throw error;
        if (error.code === "invalid_input" && /no column headed/.test(error.message)) throw needsRepair(binding, "field", error.message);
        // Access that ended between the question and the change is the same refusal, and says nothing of the file.
        if (error.code === "not_found") throw new WorkspaceError("forbidden", noAccess, { detail: { binding: binding.id, name: binding.name }, retryable: false });
        if (error.code === "conflict" && /idempotency key/.test(error.message)) {
          throw new WorkspaceError("conflict", "This submission's id was already used for a record with other values. A new record takes a new id.", { retryable: false });
        }
        throw error;
      });
      if (added.state === "missing") throw needsRepair(binding, added.missing);
      // The same submission tells of itself once, however often it is sent.
      const event = createHash("sha256").update(`${context.workspace}\u0000${context.actor.id}\u0000${key}`).digest("hex");
      await events?.publish(context, "sites.binding.submitted", { site, binding: binding.id, submission }, { subject: site, id: `sites-submission-${event}` });
      return { binding: binding.id, submission, state: "saved", record: shownRecord(binding, added.record) };
    },
    /**
     * Works out the record a form would add, without adding it (S3): the values are checked as a submission's are, but
     * a record may still be incomplete, and the sheet's formulas are worked out over them in a copy of the workbook
     * that is let go of unsaved. It needs to read the workbook, not to edit it, so a visitor who may only look can
     * try values; what comes back are the binding's own fields of that one record, nothing else of the workbook.
     */
    async trial(context: ExecutionContext, site: string, given: string, values: Record<string, unknown>, version?: number): Promise<BoundTrial> {
      const binding = bindingIn(await versionFor(context, site, version), given);
      if (!binding.operations.includes("append")) throw new WorkspaceError("forbidden", "This binding does not take new records, so there is nothing to try.", { retryable: false });
      if (!await may(context, binding, "read")) throw new WorkspaceError("forbidden", noAccess, { detail: { binding: binding.id, name: binding.name }, retryable: false });
      const { record, stamp } = await recordFor(context, binding, values, false);
      const tried = await office<RangeTried | RangeMissing>(context, TRY, {
        id: binding.source.id, sheet: binding.sheet.id, ...targetInput(binding.target), record, ...(stamp.length ? { stamp } : {}),
      }).catch((error: unknown) => {
        if (!isWorkspaceError(error)) throw error;
        if (error.code === "invalid_input" && /no column headed/.test(error.message)) throw needsRepair(binding, "field", error.message);
        if (error.code === "not_found" || error.code === "forbidden") throw new WorkspaceError("forbidden", noAccess, { detail: { binding: binding.id, name: binding.name }, retryable: false });
        throw error;
      });
      if (tried.state === "missing") throw needsRepair(binding, tried.missing);
      return { binding: binding.id, state: "unsaved", record: shownRecord(binding, tried.record) };
    },
    /**
     * What the workspace's page around an open frame asks while it stays open, for all the frame's bindings at once:
     * what the visitor may do with each now, and the workbook of each they may read, so that the page can tell which
     * events of the live channel are about it (S3). Never a workbook the visitor may not read.
     */
    async watched(context: ExecutionContext, site: string, version?: number): Promise<BindingWatch> {
      const found = await versionFor(context, site, version);
      const watched: BindingWatch["bindings"] = [];
      for (const binding of bindingsOf(found)) {
        const access = await accessTo(context, binding);
        watched.push({ id: binding.id, name: binding.name, access, ...(access.read ? { source: binding.source.id } : {}) });
      }
      return { bindings: watched };
    },
    /**
     * A download of a binding's records. Checked on its own, here and not at a button: the binding offers downloads,
     * and the caller may read the workbook and take a copy of it, by Drive's answer now (SITE-09). It holds the
     * binding's visible fields and nothing else of the workbook. It is made and answered in one call: nothing is kept
     * to collect later, so no address outlives the permission (SAT-10, SAT-11).
     */
    async exported(context: ExecutionContext, site: string, given: string, query: Omit<BoundQuery, "page" | "pageSize"> = {}, version?: number): Promise<BoundExport> {
      const binding = bindingIn(await versionFor(context, site, version), given);
      const allowed = await accessTo(context, binding);
      if (!allowed.download) throw new WorkspaceError("forbidden", allowed.reasons.download!, { detail: { binding: binding.id, name: binding.name }, retryable: false });
      const { fields, rows } = await records(context, binding, query);
      const lines = [fields.map((field) => csvCell(field.header)), ...rows.map((row) => fields.map((field) => csvCell(row[field.header])))];
      return {
        binding: binding.id, filename: `${binding.name}.csv`, type: "text/csv", scope: query.filters?.length ? "filtered" : "all", records: rows.length,
        fields: fields.map((field) => field.header), content: lines.map((line) => line.join(",")).join("\r\n") + "\r\n",
      };
    },
  };
}
export type Bindings = ReturnType<typeof bindings>;
