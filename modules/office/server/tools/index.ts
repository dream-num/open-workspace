import { randomUUID } from "node:crypto";
import { CommandType, UniverInstanceType, type IMutationInfo } from "@univerjs/core";
import type { FUniver } from "@univerjs/core/facade";
import type { Availability, CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { CHANGED_ELSEWHERE, fileEntrySchema } from "@open-workspace/core/files";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, DOCUMENTS } from "@open-workspace/server-core/documents";
import type { ServerModule } from "@open-workspace/server-core/module";
import { COLLABORATION } from "../collaboration.ts";
import { appendText, DocError, emptySmartDocument, isModern, newDocument, newSmartDocument, openDocument, previewOf as docPreview, replaceContent, textOf } from "./docs.ts";
import { keepResources, withUniver } from "./headless.ts";
import { changes, openWorkbook, previewOf as sheetPreview, readSheet, reshape, SheetError, writeRows, type Change } from "./sheets.ts";

/*
 * The capabilities that make documents and change what is in them, for the editors built on Univer. A program
 * does here what a person does in an editor: the change is made to the saved file by a Univer that runs
 * without a page (headless.ts), through the Facade the editors themselves use, and saved the way an
 * editor saves.
 *
 * Their inputs are named, such as rows for a sheet and Markdown for a smart doc. The server does not run code
 * a program sends, which is how univer-workspace gives agents the whole Facade: that needs a place to run the
 * code where it can reach nothing else, and this server has none yet (decision 0002).
 *
 * With collaboration (W8) a program is a participant like a person in an editor: it reads the document's newest
 * revision, its change is recorded as the mutations the Facade ran, and those go to the collaboration service as
 * one changeset under the caller's name, which the service checks, orders and transforms over what others did
 * meanwhile. People who have the document open see the change as it is confirmed (AT-08). Without collaboration the
 * change is saved to Drive conditionally, as before.
 */

/** Runs `work` and gives back the mutations it ran that a document keeps: the ones collaboration carries. */
async function recorded<T>(api: FUniver, work: () => T | Promise<T>) {
  const mutations: IMutationInfo[] = [];
  const listening = api.addEvent(api.Event.CommandExecuted, (event) => {
    if (event.type === CommandType.MUTATION && !event.options?.onlyLocal && !event.options?.fromCollab) mutations.push({ id: event.id, params: event.params });
  });
  try {
    return { result: await work(), mutations };
  } finally { listening.dispose(); }
}

/** The kinds of file the Univer editors make, as the page's apps name them (modules/office/client). */
const kinds = {
  sheet: UniverInstanceType.UNIVER_SHEET, doc: UniverInstanceType.UNIVER_DOC, smartdoc: UniverInstanceType.UNIVER_DOC,
  slide: UniverInstanceType.UNIVER_SLIDE, base: UniverInstanceType.UNIVER_BASE, board: UniverInstanceType.UNIVER_BOARD,
} as const;
type OfficeKind = keyof typeof kinds;

const present = (value: string | undefined) => value?.trim() ? value : undefined;
const id = { type: "string", description: "The file's id, as drive.file.list gives it." };
const sheet = { type: "string", description: "The sheet's name. Left out, it is the first sheet." };
const rowsOfCells = { type: "array", items: { type: "array" } };
const sheetView = {
  type: "object",
  properties: {
    sheets: { type: "array", items: { type: "object", properties: { name: { type: "string" }, rows: { type: "number" }, columns: { type: "number" } }, required: ["name", "rows", "columns"] } },
    sheet: { type: "string" },
    range: { type: ["string", "null"], description: "The block the values are of, or null for a sheet with nothing in it." },
    values: { type: "array", items: { type: "array" }, description: "Row by row, formulas already worked out." },
    formulas: { type: "object", description: "The formulas among the cells, by cell." },
    note: { type: "string" },
  },
  required: ["sheets", "sheet", "range", "values"],
};

const base = { version: 1, module: "office", channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false } as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
const command = { ...base, kind: "command", effect: "write", requires: { scopes: ["write"] } } as const;

/** Whether the packages that run Univer without a page are installed. A server whose packages predate them still starts. */
function headlessAvailability(): Availability {
  try {
    import.meta.resolve("@univer-cli/headless-univer");
    return { state: "ready" };
  } catch {
    return { state: "not_configured", reason: "The packages for working on documents are not installed. Run `pnpm install` and start the server again." };
  }
}

/** A capability of this module. What the sheet and document helpers refuse is the caller's to fix. */
function capability<Input>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => Promise<unknown>): Capability {
  return {
    definition,
    availability: headlessAvailability,
    async run(input, context) {
      try {
        return await run(input as Input, context);
      } catch (error) {
        if (error instanceof SheetError) throw new WorkspaceError("invalid_input", error.message, error.advice ?? {});
        if (error instanceof DocError) throw new WorkspaceError("invalid_input", error.message);
        throw error;
      }
    },
  };
}

export const office: ServerModule = {
  manifest: { id: "office", version: "0.1.0", platform: 1, requires: [DOCUMENTS], optional: [COLLABORATION] },
  start({ config }, services) {
    // The files, through the port the files module provides: this module knows neither it nor the database.
    const documents = services.get(DOCUMENTS);
    const collaboration = services.find(COLLABORATION);
    const license = config.browserLicense;

    /** The file a call was pointed at, if it is the caller's and of a kind the capability works on. */
    async function fileOf(context: ExecutionContext, given: string, ...wanted: OfficeKind[]) {
      const file = await documents.find(callerOf(context), given);
      if (!file) throw new WorkspaceError("not_found", "There is no file with that id. Use drive.file.list to see the ids.");
      if (!wanted.includes(file.kind as OfficeKind)) throw new WorkspaceError("invalid_input", `${file.name} is a ${file.kind} file. This works on ${wanted.join(" and ")} files.`);
      return file;
    }

    /**
     * A change is made to the content as it was read and saved as a change to that revision. An editor
     * may save in the moment between: the change is then made again, to what the editor saved.
     */
    async function onLatest<T>(change: () => Promise<T>): Promise<T> {
      for (let tries = 1; ; tries++) {
        try { return await change(); } catch (error) {
          if (!(error instanceof Error) || error.message !== CHANGED_ELSEWHERE) throw error;
          if (tries === 3) throw new WorkspaceError("conflict", "The file kept being saved by someone else while this ran. Try again.");
        }
      }
    }

    /** Opens a spreadsheet without a page, lets `work` use it, and saves it when `work` changed it. */
    async function inWorkbook<T>(context: ExecutionContext, given: string, saves: boolean, work: (api: Parameters<typeof openWorkbook>[0], workbook: ReturnType<typeof openWorkbook>) => T | Promise<T>) {
      const owner = callerOf(context);
      const file = await fileOf(context, given, "sheet");
      if (collaboration) return withUniver(license, { id: file.id, type: kinds.sheet }, async (api) => {
        const { snapshot: before, revision } = await collaboration.read(owner, file.id);
        const workbook = openWorkbook(api, file.id, file.name, before);
        const { result, mutations } = await recorded(api, () => work(api, workbook));
        if (saves) await collaboration.submit(owner, file.id, mutations.filter((mutation) => (mutation.params as { unitId?: string } | undefined)?.unitId === file.id), revision);
        return result;
      });
      return onLatest(() => withUniver(license, { id: file.id, type: kinds.sheet }, async (api) => {
        // Read here, once it is this call's turn, so that it sees what the call before it saved.
        const { snapshot: before, revision } = await documents.read(owner, file.id);
        const workbook = openWorkbook(api, file.id, file.name, before);
        const result = await work(api, workbook);
        if (saves) await documents.save(owner, file.id, { snapshot: keepResources(workbook.save(), before), preview: sheetPreview(workbook) }, revision);
        return result;
      }));
    }

    const capabilities: Capability[] = [
      capability<{ kind: OfficeKind; name: string; folder?: string; rows?: unknown[][]; text?: string }>({
        ...command, id: "office.document.create", idempotent: false,
        description: "Makes a new file for one of the editors: a spreadsheet (sheet), a paged document (doc), a pageless smart doc (smartdoc), a presentation (slide), a smart table (base) or a whiteboard (board). A sheet can start with rows of cells. A smart doc can start with Markdown: headings, lists, tables, links, quotes and code. A doc can start with text, a paragraph per line, where a line that starts with # is a heading. The other kinds start empty. Answers with the new file's entry.",
        input: {
          type: "object", required: ["kind", "name"],
          properties: {
            kind: { type: "string", enum: Object.keys(kinds) },
            name: { type: "string", description: "The file's name." },
            folder: { type: "string", description: "The id of the folder or project to make it in. Left out, it is made at the top." },
            rows: { ...rowsOfCells, description: "For a sheet: its first rows, top to bottom, each a list of cells from column A. A cell is text, a number, true or false, or null for empty. Text that starts with = is a formula." },
            text: { type: "string", description: "For a smart doc: Markdown. For a doc: paragraphs, one per line." },
          },
        },
        output: fileEntrySchema,
      }, async ({ kind, name, folder, rows, text }, context) => {
        const title = present(name)?.trim();
        if (!title) throw new WorkspaceError("invalid_input", "A name is needed.");
        if (rows !== undefined && kind !== "sheet") throw new WorkspaceError("invalid_input", "Only a sheet starts with rows.");
        if (text !== undefined && kind !== "doc" && kind !== "smartdoc") throw new WorkspaceError("invalid_input", "Only a doc or a smart doc starts with text.");
        const file = { id: randomUUID(), kind, name: title, parentId: folder ?? null };
        const owner = callerOf(context);
        // A file made without content is an entry alone: its editor makes the empty document when it is first opened.
        if (rows === undefined && present(text) === undefined) return documents.create(owner, file);
        return withUniver(license, { id: file.id, type: kinds[kind] }, async (api) => {
          if (kind === "sheet") {
            const workbook = openWorkbook(api, file.id, title, undefined);
            await writeRows(api, workbook, undefined, "A1", rows);
            return documents.create(owner, file, { snapshot: workbook.save(), preview: sheetPreview(workbook) });
          }
          const snapshot = (kind === "smartdoc" ? await newSmartDocument(api, file.id, title, String(text)) : newDocument(api, file.id, title, String(text))).save();
          return documents.create(owner, file, { snapshot, preview: docPreview(snapshot) });
        });
      }),
      capability<{ id: string; sheet?: string; range?: string }>({
        ...query, id: "office.sheet.read",
        description: "Reads cells of a spreadsheet: the range asked for, or everything the sheet holds. Answers with the workbook's sheets, the range read, its values row by row with formulas already worked out, and the formulas themselves by cell.",
        input: { type: "object", required: ["id"], properties: { id, sheet, range: { type: "string", description: "The cells to read, such as A1:D20 or B2. Left out, it is all the sheet's content." } } },
        output: sheetView,
      }, ({ id: given, sheet: name, range }, context) => inWorkbook(context, given, false,
        (_api, workbook) => readSheet(workbook, present(name), present(range)))),
      capability<{ id: string; sheet?: string; cell?: string; rows: unknown }>({
        ...command, id: "office.sheet.write", idempotent: true,
        description: "Writes rows of cells into a spreadsheet, starting at one cell and going right and down. A cell is text, a number, true or false, or null to empty it; text that starts with = is a formula. A sheet that is named and does not exist is added. Answers with the cells written, formulas worked out.",
        input: {
          type: "object", required: ["id", "rows"],
          properties: {
            id, sheet: { type: "string", description: "The sheet's name. Left out, it is the first sheet. A name no sheet has adds a sheet." },
            cell: { type: "string", description: "The top left cell of the rows, such as B2. Left out, it is A1." },
            rows: { ...rowsOfCells, description: "The rows, top to bottom, each a list of cells from left to right." },
          },
        },
        output: sheetView,
      }, ({ id: given, sheet: name, cell, rows }, context) => inWorkbook(context, given, true,
        (api, workbook) => writeRows(api, workbook, present(name), present(cell) ?? "A1", rows))),
      capability<{ id: string; sheet?: string; change: Change; at?: string | number; count?: number; name?: string }>({
        ...command, id: "office.sheet.reshape", idempotent: false,
        description: "Changes the shape of a spreadsheet: inserts or deletes rows or columns, or adds, renames or deletes a sheet. Formulas that point at moved cells follow them. Answers with the workbook's sheets afterwards.",
        input: {
          type: "object", required: ["id", "change"],
          properties: {
            id, sheet,
            change: { type: "string", enum: [...changes] },
            at: { type: ["string", "integer"], description: "For rows, the number of the row to insert before or to delete from, counted from 1. For columns, the letter of the column." },
            count: { type: "integer", description: "How many rows or columns. Left out, it is 1." },
            name: { type: "string", description: "For add_sheet and rename_sheet, the sheet's new name." },
          },
        },
        output: { type: "object", properties: { sheets: sheetView.properties.sheets }, required: ["sheets"] },
      }, ({ id: given, sheet: name, change, at, count, name: title }, context) => inWorkbook(context, given, true,
        (api, workbook) => reshape(api, workbook, present(name), change, { at, count, name: present(title) }))),
      capability<{ id: string }>({
        ...query, id: "office.doc.read",
        description: "Reads the text of a doc or a smart doc, a paragraph per line. Headings start with #. Lists and tables come as plain lines, a line per item or cell.",
        input: { type: "object", required: ["id"], properties: { id } },
        output: { type: "string" },
      }, async ({ id: given }, context) => {
        const file = await fileOf(context, given, "doc", "smartdoc");
        const { snapshot } = await (collaboration ?? documents).read(callerOf(context), file.id);
        const text = snapshot === undefined ? "" : textOf(snapshot);
        // A file nobody has written in yet says so, whether or not an editor has opened it on the service.
        return text || (file.savedAt === undefined ? `${file.name} is empty: nothing has been written in it yet.` : `${file.name} is empty.`);
      }),
      capability<{ id: string; text: string; mode?: "append" | "replace" }>({
        ...command, id: "office.doc.write", idempotent: false,
        description: "Writes text into a doc or a smart doc. mode \"append\" adds paragraphs at the end, one per line, where a line that starts with # is a heading. mode \"replace\" puts the text in place of everything in the document: for a smart doc the text is Markdown (headings, lists, tables, links, quotes, code), for a doc it is paragraphs as in append. Answers with the document's text afterwards.",
        input: {
          type: "object", required: ["id", "text"],
          properties: { id, text: { type: "string", description: "The text to write." }, mode: { type: "string", enum: ["append", "replace"], description: "Left out, it is append." } },
        },
        output: { type: "string" },
      }, async ({ id: given, text: content, mode = "append" }, context) => {
        const written = present(content);
        if (written === undefined) throw new WorkspaceError("invalid_input", "There is no text to write.");
        const owner = callerOf(context);
        const file = await fileOf(context, given, "doc", "smartdoc");
        if (collaboration) return withUniver(license, { id: file.id, type: kinds.doc }, async (api) => {
          const { snapshot: before, revision } = await collaboration.read(owner, file.id);
          const document = openDocument(api, file.id, file.name, before);
          const { mutations } = await recorded(api, async () => {
            if (mode !== "replace") return appendText(document, written);
            // The new content is made beside the document, then put in its place as one edit.
            const scratch = `${file.id}-${randomUUID()}`;
            const made = isModern(before) ? await newSmartDocument(api, scratch, file.name, written) : newDocument(api, scratch, file.name, written);
            const next = made.save();
            await replaceContent(api, document, next);
          });
          await collaboration.submit(owner, file.id, mutations.filter((mutation) => (mutation.params as { unitId?: string } | undefined)?.unitId === file.id), revision);
          return textOf(document.save());
        });
        return onLatest(() => withUniver(license, { id: file.id, type: kinds.doc }, async (api) => {
          const { snapshot: before, revision } = await documents.read(owner, file.id);
          // A file keeps the format it has. One with nothing in it yet takes the format of its kind.
          const modern = before === undefined ? file.kind === "smartdoc" : isModern(before);
          let document;
          if (mode === "replace") {
            document = modern ? await newSmartDocument(api, file.id, file.name, written) : newDocument(api, file.id, file.name, written);
          } else {
            document = before !== undefined ? openDocument(api, file.id, file.name, before)
              : modern ? emptySmartDocument(api, file.id, file.name) : newDocument(api, file.id, file.name, undefined);
            appendText(document, written);
          }
          // What is replaced is the text; what else the file carried, such as its comments, stays with it.
          const snapshot = keepResources(document.save(), before);
          await documents.save(owner, file.id, { snapshot, preview: docPreview(snapshot) }, revision);
          return textOf(snapshot);
        }));
      }),
    ];

    return { capabilities };
  },
};
