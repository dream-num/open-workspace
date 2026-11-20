import { randomUUID } from "node:crypto";
import { UniverInstanceType } from "@univerjs/core";
import type { Principal } from "../../../../platform/core/src/api.ts";
import { CHANGED_ELSEWHERE } from "../../../../platform/core/src/files.ts";
import type { Documents } from "../../../../platform/server-core/src/documents.ts";
import type { ServerModule, Tool } from "../../../../platform/server-core/src/module.ts";
import { appendText, emptySmartDocument, isModern, newDocument, newSmartDocument, openDocument, previewOf as docPreview, textOf } from "./docs.ts";
import { keepResources, withUniver } from "./headless.ts";
import { changes, openWorkbook, previewOf as sheetPreview, readSheet, reshape, writeRows, type Change } from "./sheets.ts";

/*
 * The tools that make documents and change what is in them, for the editors built on Univer. A program
 * does here what a person does in an editor: the change is made to the saved file by a Univer that runs
 * without a page (headless.ts), through the Facade the editors themselves use, and saved the way an
 * editor saves.
 *
 * These are tools with named inputs, such as rows for a sheet and Markdown for a smart doc. The server does
 * not run code a program sends, which is how univer-workspace gives agents the whole Facade: that needs a
 * place to run the code where it can reach nothing else, and this server has none yet.
 *
 * A file that is open in an editor while a tool changes it does not show the change until it is opened
 * again, and the editor's next save puts its own content back. The page has no live channel for that yet.
 */

/** The kinds of file the Univer editors make, as the page's apps name them (modules/office/client). */
const kinds = {
  sheet: UniverInstanceType.UNIVER_SHEET, doc: UniverInstanceType.UNIVER_DOC, smartdoc: UniverInstanceType.UNIVER_DOC,
  slide: UniverInstanceType.UNIVER_SLIDE, base: UniverInstanceType.UNIVER_BASE, board: UniverInstanceType.UNIVER_BOARD,
} as const;
type OfficeKind = keyof typeof kinds;

const text = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined;
const answer = (value: unknown) => ({ text: JSON.stringify(value) });
const id = { type: "string", description: "The file's id, as files_list gives it." };
const sheet = { type: "string", description: "The sheet's name. Left out, it is the first sheet." };

export function office(documents: Documents): ServerModule {
  return {
    name: "office",
    start({ config }) {
      const license = config.browserLicense;

      /** The file a tool was pointed at, if it is the caller's and of a kind the tool works on. */
      async function fileOf(principal: Principal, given: unknown, ...wanted: OfficeKind[]) {
        const file = await documents.find(principal.user.id, String(given));
        if (!file) throw new Error("There is no file with that id. Use files_list to see the ids.");
        if (!wanted.includes(file.kind as OfficeKind)) throw new Error(`${file.name} is a ${file.kind} file. This tool works on ${wanted.join(" and ")} files.`);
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
            if (tries === 3) throw new Error("The file kept being saved by someone else while this ran. Try again.");
          }
        }
      }

      /** Opens a spreadsheet without a page, lets `work` use it, and saves it when `work` changed it. */
      async function inWorkbook<T>(principal: Principal, given: unknown, saves: boolean, work: (api: Parameters<typeof openWorkbook>[0], workbook: ReturnType<typeof openWorkbook>) => T | Promise<T>) {
        const owner = principal.user.id;
        const file = await fileOf(principal, given, "sheet");
        return onLatest(() => withUniver(license, { id: file.id, type: kinds.sheet }, async (api) => {
          // Read here, once it is this call's turn, so that it sees what the call before it saved.
          const { snapshot: before, revision } = await documents.read(owner, file.id);
          const workbook = openWorkbook(api, file.id, file.name, before);
          const result = await work(api, workbook);
          if (saves) await documents.save(owner, file.id, { snapshot: keepResources(workbook.save(), before), preview: sheetPreview(workbook) }, revision);
          return result;
        }));
      }

      const tools: Tool[] = [{
        name: "document_create",
        description: "Makes a new file for one of the editors: a spreadsheet (sheet), a paged document (doc), a pageless smart doc (smartdoc), a presentation (slide), a smart table (base) or a whiteboard (board). A sheet can start with rows of cells. A smart doc can start with Markdown: headings, lists, tables, links, quotes and code. A doc can start with text, a paragraph per line, where a line that starts with # is a heading. The other kinds start empty. Answers with the new file's entry.",
        input: {
          type: "object", required: ["kind", "name"],
          properties: {
            kind: { type: "string", enum: Object.keys(kinds) },
            name: { type: "string", description: "The file's name." },
            folder: { type: "string", description: "The id of the folder or project to make it in. Left out, it is made at the top." },
            rows: { type: "array", items: { type: "array" }, description: "For a sheet: its first rows, top to bottom, each a list of cells from column A. A cell is text, a number, true or false, or null for empty. Text that starts with = is a formula." },
            text: { type: "string", description: "For a smart doc: Markdown. For a doc: paragraphs, one per line." },
          },
        },
        scope: "write",
        async call({ kind, name, folder, rows, text: content }, principal) {
          if (!Object.hasOwn(kinds, String(kind))) throw new Error(`kind must be one of ${Object.keys(kinds).join(", ")}.`);
          const made = kind as OfficeKind;
          const title = text(name)?.trim();
          if (!title) throw new Error("A name is needed.");
          if (rows !== undefined && made !== "sheet") throw new Error("Only a sheet starts with rows.");
          if (content !== undefined && made !== "doc" && made !== "smartdoc") throw new Error("Only a doc or a smart doc starts with text.");
          const file = { id: randomUUID(), kind: made, name: title, parentId: folder === undefined ? null : String(folder) };
          const owner = principal.user.id;
          // A file made without content is an entry alone: its editor makes the empty document when it is first opened.
          if (rows === undefined && text(content) === undefined) return answer(await documents.create(owner, file));
          return answer(await withUniver(license, { id: file.id, type: kinds[made] }, async (api) => {
            if (made === "sheet") {
              const workbook = openWorkbook(api, file.id, title, undefined);
              await writeRows(api, workbook, undefined, "A1", rows);
              return documents.create(owner, file, { snapshot: workbook.save(), preview: sheetPreview(workbook) });
            }
            const snapshot = (made === "smartdoc" ? await newSmartDocument(api, file.id, title, String(content)) : newDocument(api, file.id, title, String(content))).save();
            return documents.create(owner, file, { snapshot, preview: docPreview(snapshot) });
          }));
        },
      }, {
        name: "sheet_read",
        description: "Reads cells of a spreadsheet: the range asked for, or everything the sheet holds. Answers with the workbook's sheets, the range read, its values row by row with formulas already worked out, and the formulas themselves by cell.",
        input: { type: "object", required: ["id"], properties: { id, sheet, range: { type: "string", description: "The cells to read, such as A1:D20 or B2. Left out, it is all the sheet's content." } } },
        scope: "read",
        call: ({ id: given, sheet: name, range }, principal) => inWorkbook(principal, given, false,
          (_api, workbook) => answer(readSheet(workbook, text(name), text(range)))),
      }, {
        name: "sheet_write",
        description: "Writes rows of cells into a spreadsheet, starting at one cell and going right and down. A cell is text, a number, true or false, or null to empty it; text that starts with = is a formula. A sheet that is named and does not exist is added. Answers with the cells written, formulas worked out.",
        input: {
          type: "object", required: ["id", "rows"],
          properties: {
            id, sheet: { type: "string", description: "The sheet's name. Left out, it is the first sheet. A name no sheet has adds a sheet." },
            cell: { type: "string", description: "The top left cell of the rows, such as B2. Left out, it is A1." },
            rows: { type: "array", items: { type: "array" }, description: "The rows, top to bottom, each a list of cells from left to right." },
          },
        },
        scope: "write",
        call: ({ id: given, sheet: name, cell, rows }, principal) => inWorkbook(principal, given, true,
          async (api, workbook) => answer(await writeRows(api, workbook, text(name), text(cell) ?? "A1", rows))),
      }, {
        name: "sheet_reshape",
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
        scope: "write",
        call({ id: given, sheet: name, change, at, count, name: title }, principal) {
          if (!changes.includes(change as Change)) throw new Error(`change must be one of ${changes.join(", ")}.`);
          return inWorkbook(principal, given, true, async (api, workbook) => answer(await reshape(api, workbook, text(name), change as Change, {
            at: typeof at === "number" || typeof at === "string" ? at : undefined, count: count === undefined ? undefined : Number(count), name: text(title),
          })));
        },
      }, {
        name: "doc_read",
        description: "Reads the text of a doc or a smart doc, a paragraph per line. Headings start with #. Lists and tables come as plain lines, a line per item or cell.",
        input: { type: "object", required: ["id"], properties: { id } },
        scope: "read",
        async call({ id: given }, principal) {
          const file = await fileOf(principal, given, "doc", "smartdoc");
          const { snapshot } = await documents.read(principal.user.id, file.id);
          return { text: snapshot === undefined ? `${file.name} is empty: nothing has been written in it yet.` : textOf(snapshot) || `${file.name} is empty.` };
        },
      }, {
        name: "doc_write",
        description: "Writes text into a doc or a smart doc. mode \"append\" adds paragraphs at the end, one per line, where a line that starts with # is a heading. mode \"replace\" puts the text in place of everything in the document: for a smart doc the text is Markdown (headings, lists, tables, links, quotes, code), for a doc it is paragraphs as in append. Answers with the document's text afterwards.",
        input: {
          type: "object", required: ["id", "text"],
          properties: { id, text: { type: "string", description: "The text to write." }, mode: { type: "string", enum: ["append", "replace"], description: "Left out, it is append." } },
        },
        scope: "write",
        async call({ id: given, text: content, mode = "append" }, principal) {
          const written = text(content);
          if (written === undefined) throw new Error("There is no text to write.");
          if (mode !== "append" && mode !== "replace") throw new Error("mode must be append or replace.");
          const owner = principal.user.id;
          const file = await fileOf(principal, given, "doc", "smartdoc");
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
            return { text: textOf(snapshot) };
          }));
        },
      }];

      return { tools };
    },
  };
}
