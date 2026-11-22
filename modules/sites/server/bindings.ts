import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  bindingOperations, fieldTypes, type BindingField, type BindingState, type DataBinding,
} from "@open-workspace/sites-contracts";
import { BindingBroken, BindingConflict, type BindingProvider, type BoundCell, type BoundData, type BoundTarget } from "@open-workspace/server-core/bindings";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { SiteAccessService } from "./access.ts";
import { personOf } from "./drafts.ts";
import type { SitesRepository, StoredBinding } from "./repository.ts";

/*
 * A Site's bindings to sheets, on the server (S2; docs/design/sites.md, section 5). A binding names a workbook, a
 * worksheet and a named range or a table by their ids, and fields by their headers. What a page shows, writes or
 * downloads through it is read and written as the visitor, never the author (SITE-07): seeing needs the Site and the
 * workbook, writing needs editing the workbook (SAT-08), downloading needs the workbook's taking out and the binding
 * allowing it (SAT-10), each asked again at every call. Only the binding's fields leave the server, and a field the
 * binding does not show is refused, not dropped (SAT-15). A form adds one record as the last row of the target as the
 * visitor's change through collaboration, its submission id the key that makes a retry add nothing (SAT-16).
 */

const NAME = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,59}$/;
/** How many records a page asks for at once, at most: a list pages through the rest. */
export const MOST_RECORDS = 500;

export interface BindingInput {
  name: string;
  source: string;
  /** The worksheet, by its id or its name. */
  sheet: string;
  /** A range picked by its address, kept as a named range of the workbook. */
  range?: string;
  /** Or a named range or a table the workbook has, by id. */
  target?: { name: { id: string } } | { table: { id: string } };
  fields?: BindingField[];
  operations?: string[];
  direction?: "read" | "readwrite";
  allowDownload?: boolean;
}

export interface QueryInput {
  site: string;
  version?: number;
  binding: string;
  fields?: string[];
  page?: number;
  pageSize?: number;
  sort?: { field: string; direction?: "asc" | "desc" };
  filters?: { field: string; contains: string }[];
}

const bindingOf = (stored: StoredBinding): DataBinding => ({
  id: stored.id, site: stored.site, name: stored.name, source: stored.source, sheet: { id: stored.sheet }, target: stored.target,
  direction: stored.direction, operations: stored.operations as DataBinding["operations"], allow: { download: stored.allowDownload },
  fields: stored.fields, createdAt: stored.createdAt, createdBy: stored.createdBy, updatedAt: stored.updatedAt,
});
const targetOf = (stored: StoredBinding): BoundTarget => ({
  source: stored.source, sheet: stored.sheet, target: "name" in stored.target ? { name: stored.target.name.id } : { table: stored.target.table.id },
});

/** Checks a binding's fields and operations, and says what is wrong in words. */
export function checkedDefinition(input: { name: string; fields?: BindingField[]; operations?: string[]; direction?: string }) {
  if (!NAME.test(input.name)) throw new WorkspaceError("invalid_input", "A binding's name is 1 to 60 letters, digits, spaces, hyphens and underscores, as pages name it.");
  const operations = [...new Set(input.operations ?? ["list"])];
  if (!operations.length || operations.some((operation) => !(bindingOperations as readonly string[]).includes(operation))) {
    throw new WorkspaceError("invalid_input", `A binding's operations are among ${bindingOperations.join(" and ")}.`);
  }
  const direction = input.direction ?? (operations.includes("append") || operations.includes("update") ? "readwrite" : "read");
  if (direction !== "read" && direction !== "readwrite") throw new WorkspaceError("invalid_input", "direction is read or readwrite.");
  if ((operations.includes("append") || operations.includes("update")) && direction !== "readwrite") throw new WorkspaceError("invalid_input", "A binding that adds or changes records writes: its direction is readwrite.");
  const fields = input.fields;
  const headers = new Set<string>();
  for (const field of fields ?? []) {
    if (!field.header?.trim()) throw new WorkspaceError("invalid_input", "Each field names the header of its column.");
    if (headers.has(field.header)) throw new WorkspaceError("invalid_input", `${field.header} is named twice.`);
    headers.add(field.header);
    if (!(fieldTypes as readonly string[]).includes(field.type)) throw new WorkspaceError("invalid_input", `${field.header}'s type is one of ${fieldTypes.join(", ")}.`);
    if (field.type === "choice" && !field.choices?.length) throw new WorkspaceError("invalid_input", `${field.header} is a choice: list its choices.`);
    if (field.filledBy && (field.writable || field.required)) throw new WorkspaceError("invalid_input", `${field.header} is filled by the server: a page neither writes nor requires it.`);
    if (field.filledBy && !operations.includes("append")) throw new WorkspaceError("invalid_input", `${field.header} is filled when a record is added, and the binding adds none.`);
    if ((field.writable || field.required) && direction !== "readwrite") throw new WorkspaceError("invalid_input", `${field.header} is written, and the binding only reads.`);
  }
  return { operations, direction: direction as "read" | "readwrite" };
}

/** A value a page sent for a field, as the cell it becomes, or a refusal that says what is wrong. */
function cellFor(field: BindingField, value: unknown): BoundCell {
  if (value === null || value === undefined || value === "") return null;
  switch (field.type) {
    case "number": {
      const number = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
      if (!Number.isFinite(number)) throw new WorkspaceError("invalid_input", `${field.header} is a number.`);
      return number;
    }
    case "boolean":
      if (typeof value === "boolean") return value;
      if (value === "true" || value === "false") return value === "true";
      throw new WorkspaceError("invalid_input", `${field.header} is yes or no.`);
    case "date":
      if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) throw new WorkspaceError("invalid_input", `${field.header} is a date, as 2026-11-22.`);
      return value;
    case "choice":
      if (typeof value !== "string" || !field.choices?.includes(value)) throw new WorkspaceError("invalid_input", `${field.header} is one of ${field.choices?.join(", ")}.`);
      return value;
    default:
      if (typeof value !== "string" && typeof value !== "number") throw new WorkspaceError("invalid_input", `${field.header} is text.`);
      if (String(value).length > 10_000) throw new WorkspaceError("invalid_input", `${field.header} is longer than 10000 characters.`);
      return String(value);
  }
}

/** A date a spreadsheet keeps as its serial number, as the page reads it: 46357 is 2026-12-01. */
export const dateOf = (value: BoundCell) => typeof value === "number" ? new Date(Date.UTC(1899, 11, 30) + Math.round(value * 86_400_000)).toISOString().slice(0, 10) : value;

/** The values a page sent for a binding's writable fields, as cells; any other field is refused. */
function writableValues(stored: StoredBinding, given: Record<string, unknown>) {
  const values: Record<string, BoundCell> = {};
  for (const [header, value] of Object.entries(given)) {
    const field = stored.fields.find((each) => each.header === header);
    if (!field) throw new WorkspaceError("invalid_input", `${header} is not a field of ${stored.name}.`);
    if (!field.writable || field.filledBy) throw new WorkspaceError("invalid_input", `${header} is not a field ${stored.name} writes.`);
    values[header] = cellFor(field, value);
  }
  return values;
}

/** A record as a page may see it: only the fields the binding shows. */
const shownOf = (stored: StoredBinding, record: Record<string, BoundCell>) =>
  Object.fromEntries(stored.fields.filter((field) => field.visible).map((field) => [field.header, field.type === "date" ? dateOf(record[field.header] ?? null) : record[field.header] ?? null]));

const csvCell = (value: BoundCell) => {
  const text = value === null ? "" : String(value);
  // A cell that starts like a formula is kept as text by spreadsheets that open the file.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, "\"\"")}"` : safe;
};

export interface BindingsOptions {
  repository: SitesRepository;
  documents: Documents;
  provider?: BindingProvider;
  access: SiteAccessService;
  events?: Events;
  memberships?: Memberships;
  now?(): number;
}

export function siteBindings({ repository, documents, provider, access, events, memberships, now = Date.now }: BindingsOptions) {
  const unavailable = () => new WorkspaceError("not_enabled", "Binding to sheets needs the Office module, which this server does not run. Pages without bindings work as they are.");
  const using = () => { if (!provider) throw unavailable(); return provider; };
  const announce = async (context: ExecutionContext, site: string, binding: string, change: string) => {
    if (events) await events.publish(context, "sites.binding.changed", { site, binding, change }, { subject: site });
  };
  /** Reads a target as the caller, saying a broken one in the binding's words. */
  async function read(context: ExecutionContext, stored: StoredBinding): Promise<BoundData> {
    try {
      return await using().read(callerOf(context), targetOf(stored));
    } catch (error) {
      if (error instanceof BindingBroken) throw new WorkspaceError("precondition_failed", `${stored.name} is unavailable: ${error.message} Its Site's editors repair it.`);
      throw error;
    }
  }

  /** A binding of a Site by its id or its name. */
  async function find(context: ExecutionContext, site: string, given: string) {
    const all = await repository.bindings(context.workspace, site);
    const found = all.find((entry) => entry.id === given) ?? all.find((entry) => entry.name === given);
    if (!found) throw new WorkspaceError("not_found", `This Site has no binding ${given}.`);
    return found;
  }

  /** Whether the caller may see what a page shows, the published site or a version of the draft. */
  const seeing = (context: ExecutionContext, site: string, version?: number) => version === undefined ? access.view(context, site) : access.preview(context, site);

  /** The source's name for messages, or a word for it when the caller may not see it. */
  const sourceName = async (context: ExecutionContext, source: string) => (await documents.entry(context.workspace, source))?.name ?? "its spreadsheet";

  async function needsSource(context: ExecutionContext, stored: StoredBinding, action: "read" | "edit" | "download") {
    if (await documents.allowed(callerOf(context), stored.source, action)) return;
    const name = await sourceName(context, stored.source);
    const why = action === "read" ? `You can see this page, not ${name}, which ${stored.name} shows. Ask its owner to share it with you.`
      : action === "edit" ? `Adding to ${stored.name} needs edit access to ${name}. Ask its owner for it; a Site cannot give it (SITE-08).`
      : `Downloading ${stored.name} needs permission to download ${name}.`;
    throw new WorkspaceError("forbidden", why);
  }

  const service = {
    find,
    targetOf,
    bindingOf,
    /** Makes a binding as its maker, who edits the Site and may read the workbook, or edit it for one that writes. */
    async create(context: ExecutionContext, site: string, input: BindingInput): Promise<DataBinding> {
      await access.edit(context, site);
      const bindings = using();
      const { operations, direction } = checkedDefinition(input);
      const caller = callerOf(context);
      if (!await documents.allowed(caller, input.source, "read")) throw new WorkspaceError("forbidden", "Binding to a spreadsheet needs read access to it.");
      if (direction === "readwrite" && !await documents.allowed(caller, input.source, "edit")) throw new WorkspaceError("forbidden", "A binding that adds records needs edit access to its spreadsheet.");
      if ((await repository.bindings(context.workspace, site)).some((entry) => entry.name === input.name)) throw new WorkspaceError("conflict", `This Site has a binding named ${input.name} already.`);
      let target: BoundTarget;
      if (input.range) {
        if (!await documents.allowed(caller, input.source, "edit")) throw new WorkspaceError("forbidden", "Keeping a range as a named range changes the spreadsheet: it needs edit access. Bind to a named range or a table it has instead.");
        const pinned = await bindings.pin(caller, input.source, input.sheet, input.range, input.name);
        target = { source: pinned.source, sheet: pinned.sheet, target: pinned.target };
      } else if (input.target) {
        const parts = await bindings.describe(caller, input.source);
        const sheet = parts.sheets.find((entry) => entry.id === input.sheet || entry.name === input.sheet);
        if (!sheet) throw new WorkspaceError("invalid_input", `The spreadsheet has no worksheet ${input.sheet}.`);
        const kept = "name" in input.target ? parts.names.find((entry) => entry.id === (input.target as { name: { id: string } }).name.id)
          : parts.tables.find((entry) => entry.id === (input.target as { table: { id: string } }).table.id);
        if (!kept || kept.sheet !== sheet.id) throw new WorkspaceError("invalid_input", "That named range or table is not on that worksheet. sites.source.describe lists them.");
        target = { source: input.source, sheet: sheet.id, target: "name" in input.target ? { name: kept.id } : { table: kept.id } };
      } else throw new WorkspaceError("invalid_input", "Name a range, such as A1:C20, or a named range or table of the workbook.");
      const data = await bindings.read(caller, target);
      const fields = input.fields ?? data.headers.filter(Boolean).map((header): BindingField => ({ header, type: "text", visible: true, writable: direction === "readwrite", required: false }));
      const missing = fields.filter((field) => !data.headers.includes(field.header)).map((field) => field.header);
      if (missing.length) throw new WorkspaceError("invalid_input", `The range's header row has no ${missing.join(", ")}. Its headers are ${data.headers.filter(Boolean).join(", ")}.`);
      const at = now();
      const stored: StoredBinding = {
        workspace: context.workspace, id: randomUUID(), site, name: input.name, source: target.source, sheet: target.sheet,
        target: "name" in target.target ? { name: { id: target.target.name } } : { table: { id: target.target.table } },
        direction, operations, allowDownload: Boolean(input.allowDownload), fields, createdAt: at, createdBy: personOf(context), updatedAt: at,
      };
      await repository.atomically(async (store) => {
        await store.putBinding(stored);
        await announce(context, site, stored.id, "created");
      });
      return bindingOf(stored);
    },
    /** Changes a binding's fields, operations or downloads, as someone who edits the Site and reads its workbook. */
    async update(context: ExecutionContext, site: string, given: string, change: { fields?: BindingField[]; operations?: string[]; direction?: "read" | "readwrite"; allowDownload?: boolean }) {
      await access.edit(context, site);
      const stored = await find(context, site, given);
      const next = { ...stored, ...change.fields ? { fields: change.fields } : {}, ...change.operations ? { operations: change.operations } : {},
        ...change.direction ? { direction: change.direction } : {}, ...change.allowDownload !== undefined ? { allowDownload: change.allowDownload } : {}, updatedAt: now() };
      const checked = checkedDefinition(next);
      await needsSource(context, next, checked.direction === "readwrite" ? "edit" : "read");
      const data = await read(context, next);
      const missing = next.fields.filter((field) => !data.headers.includes(field.header)).map((field) => field.header);
      if (missing.length) throw new WorkspaceError("invalid_input", `The range's header row has no ${missing.join(", ")}.`);
      await repository.atomically(async (store) => {
        await store.putBinding({ ...next, ...checked });
        await announce(context, site, stored.id, "updated");
      });
      return bindingOf({ ...next, ...checked });
    },
    async remove(context: ExecutionContext, site: string, given: string) {
      await access.edit(context, site);
      const stored = await find(context, site, given);
      await repository.atomically(async (store) => {
        await store.removeBinding(context.workspace, stored.id);
        await announce(context, site, stored.id, "removed");
      });
      return { id: stored.id, removed: true };
    },
    /** Each binding with whether it can be resolved now, as the caller reads it: the validator (SAT-15 step 4). */
    async states(context: ExecutionContext, site: string): Promise<(DataBinding & BindingState)[]> {
      const listed = [];
      for (const stored of await repository.bindings(context.workspace, site)) {
        let state: BindingState;
        if (!provider) state = { state: "broken", reason: unavailable().message };
        else if (!await documents.allowed(callerOf(context), stored.source, "read")) state = { state: "unreadable", reason: "You cannot read its spreadsheet, so whether it resolves is not known to you." };
        else {
          try {
            const data = await provider.read(callerOf(context), targetOf(stored));
            const missing = stored.fields.filter((field) => !data.headers.includes(field.header)).map((field) => field.header);
            state = missing.length ? { state: "broken", reason: `Its header row has no ${missing.join(", ")} any more.`, where: `${data.sheetName}!${data.range}`, missing }
              : { state: "ok", where: `${data.sheetName}!${data.range}` };
          } catch (error) {
            if (!(error instanceof BindingBroken)) throw error;
            state = { state: "broken", reason: error.message };
          }
        }
        listed.push({ ...bindingOf(stored), ...state });
      }
      return listed;
    },
    /** One binding, without data, for a page that shows it. */
    async get(context: ExecutionContext, site: string, given: string, version?: number) {
      await seeing(context, site, version);
      return bindingOf(await find(context, site, given));
    },
    /** The bound fields' records, as the visitor (SAT-15). */
    async query(context: ExecutionContext, input: QueryInput) {
      await seeing(context, input.site, input.version);
      const stored = await find(context, input.site, input.binding);
      if (!stored.operations.includes("list")) throw new WorkspaceError("unsupported", `${stored.name} adds records and lists none.`);
      const visible = stored.fields.filter((field) => field.visible);
      const asked = input.fields ?? visible.map((field) => field.header);
      const outside = asked.filter((header) => !visible.some((field) => field.header === header));
      const filtered = (input.filters ?? []).map((filter) => filter.field).concat(input.sort ? [input.sort.field] : []).filter((header) => !visible.some((field) => field.header === header));
      if (outside.length || filtered.length) throw new WorkspaceError("invalid_input", `${[...new Set([...outside, ...filtered])].join(", ")} is not a field ${stored.name} shows.`);
      await needsSource(context, stored, "read");
      const data = await read(context, stored);
      const index = new Map(data.headers.map((header, at) => [header, at]));
      const missing = asked.filter((header) => !index.has(header));
      if (missing.length) throw new WorkspaceError("precondition_failed", `${stored.name} is unavailable: its header row has no ${missing.join(", ")} any more. Its Site's editors repair it.`);
      // Each record keeps the number of its row below the header, by which a page changes it (S3).
      let numbered = data.rows.map((row, at) => ({ row, number: at + 1 })).filter(({ row }) => row.some((cell) => cell !== null && cell !== ""))
        .map(({ row, number }) => ({ number, record: Object.fromEntries(visible.map((field) => {
          const value = row[index.get(field.header)!] ?? null;
          return [field.header, field.type === "date" ? dateOf(value) : value];
        })) as Record<string, BoundCell> }));
      for (const filter of input.filters ?? []) {
        const needle = filter.contains.toLowerCase();
        numbered = numbered.filter(({ record }) => String(record[filter.field] ?? "").toLowerCase().includes(needle));
      }
      if (input.sort) {
        const { field, direction = "asc" } = input.sort;
        const sign = direction === "desc" ? -1 : 1;
        numbered.sort(({ record: left }, { record: right }) => {
          const [a, b] = [left[field], right[field]];
          if (a === b) return 0;
          if (a === null) return 1;
          if (b === null) return -1;
          return (typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b), undefined, { numeric: true })) * sign;
        });
      }
      // An export takes every record (pageSize Infinity); a page asks for some at a time.
      const pageSize = input.pageSize === Number.POSITIVE_INFINITY ? Math.max(numbered.length, 1) : Math.min(input.pageSize ?? 50, MOST_RECORDS);
      const page = Math.max(1, input.page ?? 1);
      const shown = numbered.slice((page - 1) * pageSize, page * pageSize);
      return {
        binding: stored.name, fields: visible.filter((field) => asked.includes(field.header)).map(({ header, type, writable, filledBy }) => ({ header, type, writable: writable && !filledBy })),
        records: shown.map(({ record }) => Object.fromEntries(asked.map((header) => [header, record[header] ?? null]))),
        rows: shown.map(({ number }) => number), total: numbered.length, page, pageSize, download: stored.allowDownload,
        update: stored.operations.includes("update"),
      };
    },
    /** Adds one record, as the visitor's own change, once for a submission id (SAT-16). */
    async append(context: ExecutionContext, input: { site: string; version?: number; binding: string; values: Record<string, unknown>; submission: string }) {
      await seeing(context, input.site, input.version);
      const stored = await find(context, input.site, input.binding);
      if (!stored.operations.includes("append") || stored.direction !== "readwrite") throw new WorkspaceError("forbidden", `${stored.name} does not add records.`);
      const kept = await repository.submission(context.workspace, stored.id, input.submission);
      if (kept?.result) {
        if (kept.submittedBy !== context.actor.id) throw new WorkspaceError("conflict", "That submission id was used by someone else. Submit with a new one.");
        return { ...kept.result, submission: input.submission, repeated: true };
      }
      if (kept) throw new WorkspaceError("conflict", "That submission is still being added. Ask again in a moment.");
      await needsSource(context, stored, "edit");
      const unknown = Object.keys(input.values).filter((header) => !stored.fields.some((field) => field.header === header));
      if (unknown.length) throw new WorkspaceError("invalid_input", `${unknown.join(", ")} is not a field of ${stored.name}.`);
      const values: Record<string, BoundCell> = {};
      for (const field of stored.fields) {
        const given = input.values[field.header];
        if (field.filledBy) {
          if (given !== undefined) throw new WorkspaceError("invalid_input", `${field.header} is filled in by the workspace, not by the page.`);
          continue;
        }
        if (given !== undefined && !field.writable) throw new WorkspaceError("invalid_input", `${field.header} is not a field ${stored.name} writes.`);
        const cell = cellFor(field, given);
        if (field.required && cell === null) throw new WorkspaceError("invalid_input", `${field.header} is needed.`);
        if (cell !== null) values[field.header] = cell;
      }
      // What the workspace fills: who submitted, by their name and address, and when, by the server's clock.
      const at = now();
      const person = memberships ? (await memberships.people(context.workspace, [context.actor.id]))[0] : undefined;
      for (const field of stored.fields) {
        if (field.filledBy === "submitter") values[field.header] = person?.email ? `${person.name} <${person.email}>` : context.actor.name;
        if (field.filledBy === "time") values[field.header] = new Date(at).toISOString();
      }
      if (!await repository.claimSubmission({ workspace: context.workspace, binding: stored.id, id: input.submission, result: null, submittedBy: context.actor.id, submittedAt: at })) {
        throw new WorkspaceError("conflict", "That submission is being added already.");
      }
      try {
        const added = await using().append(callerOf(context), targetOf(stored), values);
        const result = { row: added.row, values, saved: true };
        await repository.completeSubmission(context.workspace, stored.id, input.submission, result);
        return { ...result, submission: input.submission, repeated: false };
      } catch (error) {
        await repository.releaseSubmission(context.workspace, stored.id, input.submission);
        if (error instanceof BindingBroken) throw new WorkspaceError("precondition_failed", `${stored.name} is unavailable: ${error.message}`);
        throw error;
      }
    },
    /**
     * Changes a record's writable fields as the visitor's own change, when it still holds what the page showed; a
     * record changed since is refused with what it holds now, so the outcome of two changes at once is said (SAT-07).
     */
    async change(context: ExecutionContext, input: { site: string; version?: number; binding: string; row: number; expected: Record<string, unknown>; values: Record<string, unknown> }) {
      await seeing(context, input.site, input.version);
      const stored = await find(context, input.site, input.binding);
      if (!stored.operations.includes("update") || stored.direction !== "readwrite") throw new WorkspaceError("forbidden", `${stored.name} does not change records.`);
      await needsSource(context, stored, "edit");
      const values = writableValues(stored, input.values);
      if (!Object.keys(values).length) throw new WorkspaceError("invalid_input", "Name a field to change.");
      const expected = Object.fromEntries(Object.entries(input.expected).map(([header, value]) => {
        const field = stored.fields.find((each) => each.header === header && each.visible);
        if (!field) throw new WorkspaceError("invalid_input", `${header} is not a field ${stored.name} shows.`);
        // A date the page showed as 2026-12-01 is the serial number the sheet keeps.
        const cell = cellFor(field, value);
        return [header, field.type === "date" && typeof cell === "string" ? (Date.parse(cell) - Date.UTC(1899, 11, 30)) / 86_400_000 : cell];
      }));
      try {
        const done = await using().update(callerOf(context), targetOf(stored), input.row, expected, values);
        return { row: input.row, record: shownOf(stored, done.record), saved: true };
      } catch (error) {
        if (error instanceof BindingConflict) throw new WorkspaceError("conflict", `${error.message} It holds ${JSON.stringify(shownOf(stored, error.current))} now.`);
        if (error instanceof BindingBroken) throw new WorkspaceError("precondition_failed", `${stored.name} is unavailable: ${error.message}`);
        throw error;
      }
    },
    /** The records as they would be with these values, formulas worked out, saved nowhere: trying values (S3). */
    async trial(context: ExecutionContext, input: { site: string; version?: number; binding: string; changes: { row: number; values: Record<string, unknown> }[] }) {
      await seeing(context, input.site, input.version);
      const stored = await find(context, input.site, input.binding);
      await needsSource(context, stored, "read");
      const changes = input.changes.map((change) => ({ row: change.row, values: writableValues(stored, change.values) }));
      let data: BoundData;
      try {
        data = await using().trial(callerOf(context), targetOf(stored), changes);
      } catch (error) {
        if (error instanceof BindingBroken) throw new WorkspaceError("precondition_failed", `${stored.name} is unavailable: ${error.message}`);
        throw error;
      }
      const index = new Map(data.headers.map((header, at) => [header, at]));
      const visible = stored.fields.filter((field) => field.visible && index.has(field.header));
      const rows = data.rows.map((row, at) => ({ row, number: at + 1 })).filter(({ row }) => row.some((cell) => cell !== null && cell !== ""));
      return {
        binding: stored.name, saved: false, rows: rows.map(({ number }) => number),
        records: rows.map(({ row }) => Object.fromEntries(visible.map((field) => {
          const value = row[index.get(field.header)!] ?? null;
          return [field.header, field.type === "date" ? dateOf(value) : value];
        }))),
      };
    },
    /** Whether the visitor may still read and write a binding's data, asked without reading it: what an open page asks every few seconds. */
    async check(context: ExecutionContext, input: { site: string; version?: number; binding: string }) {
      const stored = await find(context, input.site, input.binding);
      const sees = await seeing(context, input.site, input.version).then(() => true, () => false);
      const caller = callerOf(context);
      const read = sees && await documents.allowed(caller, stored.source, "read");
      const write = read && stored.direction === "readwrite" && await documents.allowed(caller, stored.source, "edit");
      return { binding: stored.name, source: stored.source, read, write };
    },
    /** The bound fields as CSV, where the binding and the workbook both allow taking a copy (SAT-10). */
    async export(context: ExecutionContext, input: QueryInput & { format?: "csv" }) {
      await seeing(context, input.site, input.version);
      const stored = await find(context, input.site, input.binding);
      if (!stored.allowDownload) throw new WorkspaceError("forbidden", `${stored.name} does not offer downloads.`);
      await needsSource(context, stored, "read");
      await needsSource(context, stored, "download");
      const all = await service.query(context, { ...input, page: 1, pageSize: Number.POSITIVE_INFINITY });
      const lines = [all.fields.map((field) => csvCell(field.header)).join(","), ...all.records.map((record) => all.fields.map((field) => csvCell(record[field.header] ?? null)).join(","))];
      return {
        name: `${stored.name}.csv`, mediaType: "text/csv", content: `${lines.join("\r\n")}\r\n`, records: all.records.length,
        scope: input.filters?.length ? "filtered" : "all",
      };
    },
  };
  return service;
}
export type SiteBindings = ReturnType<typeof siteBindings>;
