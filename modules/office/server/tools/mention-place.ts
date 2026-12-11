import { CustomRangeType, generateRandomId, JSONX, TextX, TextXActionType, type IDocumentBody, type IDocumentData, type ITextStyle } from "@univerjs/core";
import type { FUniver } from "@univerjs/core/facade";
import { OFFICE_MENTION_STYLE, officeMentionProperties, type OfficeMentionWriting } from "@open-workspace/core/office-mention";
import { ToolInputError } from "./define.ts";
import type { openDocument } from "./docs.ts";
import { position } from "./sheets.ts";
import type { Workbook } from "./sheets.ts";
import type { Presentation } from "./slides.ts";

/*
 * A mention written into a document by a program (MN2; office.mention.create): the same field the panel of the page
 * writes, put into a document's text, a cell or a shape through the Facade, as one edit of that text.
 */

/** Where in a text the mention goes: in place of some words, or at the end, after words of its own. */
export interface MentionSpot { replace?: string; text?: string }
/** The person, as the field shows them, and what the field says of the mention. */
export interface MentionToPlace extends MentionSpot { person: { id: string; name: string }; writing: OfficeMentionWriting }

/** The text's last position a program may write at: before the paragraph's end and the section's, if it has them. */
const endOf = (stream: string) => stream.endsWith("\r\n") ? stream.length - 2 : stream.length;

/** The edits of a text that write the mention, as the text-x actions an editor makes. */
export function mentionEdit(body: IDocumentBody, { person, writing, replace, text }: MentionToPlace) {
  const stream = body.dataStream;
  let start = endOf(stream), cut = 0;
  if (replace !== undefined) {
    // The words of a mention already there are its field's, not text to replace.
    const inField = (at: number) => (body.customRanges ?? []).some((range) => range.startIndex < at + replace.length && range.endIndex >= at);
    start = stream.indexOf(replace);
    while (start >= 0 && inField(start)) start = stream.indexOf(replace, start + 1);
    if (start < 0) throw new ToolInputError(`The text to put the mention in place of is not there: "${replace}". Give it exactly as the text has it, inside one paragraph.`);
    cut = replace.length;
  }
  const label = `\u001f@${person.name}\u001e`;
  const before = replace !== undefined || !text ? "" : `${/[^\s\u0000-\u001f]$/.test(stream.slice(0, start)) && !/^\s/.test(text) ? " " : ""}${text}${/\s$/.test(text) ? "" : " "}`;
  const lead = replace === undefined && !before && /[^\s\u0000-\u001f]$/.test(stream.slice(0, start)) ? " " : before;
  // The letters keep the font and size the text has there; only the color says it is a mention.
  const here = body.textRuns?.find((run) => run.st <= Math.max(0, start - (cut ? 0 : 1)) && run.ed > Math.max(0, start - (cut ? 0 : 1)))?.ts;
  const insert: IDocumentBody = {
    dataStream: lead + label,
    customRanges: [{ rangeType: CustomRangeType.FIELD, rangeId: writing.mentionId, startIndex: lead.length, endIndex: lead.length + label.length - 1, wholeEntity: false, properties: officeMentionProperties(person.id, writing) }],
    textRuns: [...(lead && here ? [{ st: 0, ed: lead.length, ts: here }] : []), { st: lead.length, ed: lead.length + label.length, ts: { ...here, ...OFFICE_MENTION_STYLE } as ITextStyle }],
  };
  const edit = new TextX();
  if (start > 0) edit.push({ t: TextXActionType.RETAIN, len: start });
  edit.push({ t: TextXActionType.INSERT, body: insert, len: insert.dataStream.length });
  if (cut) edit.push({ t: TextXActionType.DELETE, len: cut });
  return edit.serialize();
}

/** The text with the mention in it, for a text the Facade takes as a whole: a cell's or a shape's. */
const written = (data: IDocumentData, mention: MentionToPlace): IDocumentData => {
  const body = structuredClone(data.body!);
  return { ...data, body: TextX.apply(body, mentionEdit(body, mention)) };
};
/** A cell's or an empty shape's text as a document of its own. */
const plain = (text: string): IDocumentData => {
  const stream = text.replace(/\r\n?|\n/g, "\r");
  const paragraphs = [...stream.matchAll(/\r/g)].map((end) => ({ startIndex: end.index, paragraphId: generateRandomId(6) }));
  return {
    id: generateRandomId(6), documentStyle: {},
    body: { dataStream: `${stream}\r\n`, paragraphs: [...paragraphs, { startIndex: stream.length, paragraphId: generateRandomId(6) }], sectionBreaks: [{ startIndex: stream.length + 1, sectionId: generateRandomId(6) }] },
  };
};

interface HoldsText { getRichText(): { getData(): IDocumentData } | null; setRichText(value: ReturnType<FUniver["newRichTextFromDocumentData"]>): unknown }
function intoText(api: FUniver, holder: HoldsText, mention: MentionToPlace) {
  const data = holder.getRichText()?.getData();
  holder.setRichText(api.newRichTextFromDocumentData(written(data?.body ? data : plain(""), mention)));
}

/** Writes a mention into a document's body, or into the text of one of its shapes. */
export async function mentionInDocument(api: FUniver, document: ReturnType<typeof openDocument>, elementId: string | undefined, mention: MentionToPlace) {
  if (elementId !== undefined) {
    const shape = document.getShape(elementId);
    if (!shape || !("getText" in shape)) throw new ToolInputError(`There is no shape ${elementId} that holds text in this document.`);
    intoText(api, shape.getText(), mention);
    return;
  }
  const actions = JSONX.getInstance().editOp(mentionEdit(document.getBody(), mention));
  await api.executeCommand("doc.mutation.rich-text-editing", { unitId: document.getId(), actions, textRanges: [] });
}

/** Writes a mention into a cell's text, or into the text of a shape on a sheet. */
export function mentionInWorkbook(api: FUniver, workbook: Workbook, at: { sheetId?: string; cell?: string; elementId?: string }, mention: MentionToPlace) {
  const sheet = at.sheetId === undefined ? workbook.getSheets()[0] : workbook.getSheetBySheetId(at.sheetId);
  if (!sheet) throw new ToolInputError(`There is no sheet with the id ${at.sheetId}. office.range.list gives the ids.`);
  if (at.elementId !== undefined) {
    const shape = sheet.getShape(at.elementId);
    if (!shape || !("getText" in shape)) throw new ToolInputError(`There is no shape ${at.elementId} that holds text on this sheet.`);
    intoText(api, shape.getText(), mention);
    return;
  }
  if (!at.cell) throw new ToolInputError("Say which cell in `cell`, such as B2, or which shape in `elementId`.");
  const { row, column } = position(at.cell);
  if (row >= sheet.getMaxRows() || column >= sheet.getMaxColumns()) throw new ToolInputError(`The sheet has no cell ${at.cell}.`);
  const range = sheet.getRange(row, column);
  const cell = range.getCellData();
  // A mention is off in a formula, as in the page (decision 0094, point 4).
  if (cell?.f || cell?.si) throw new ToolInputError("A mention cannot be put in a formula: choose a cell of text.");
  const data = cell?.p?.body ? cell.p : plain(cell?.v === undefined || cell.v === null ? "" : range.getDisplayValue());
  if (!cell?.p?.body && /^[=＝'＇]/.test(data.body!.dataStream)) throw new ToolInputError("A mention cannot be put in a formula: choose a cell of text.");
  // The rich text is the cell's value now, as the page's editor leaves it: a plain one kept beside it would be read instead.
  range.setValueForCell({ p: written(data, mention), v: null, t: null });
}

/** Writes a mention into the text of a shape, a text box or a placeholder on a slide. */
export function mentionInPresentation(api: FUniver, presentation: Presentation, at: { pageId?: string; elementId?: string }, mention: MentionToPlace) {
  if (!at.pageId || !at.elementId) throw new ToolInputError("Say which slide in `pageId` and which element on it in `elementId`, by the ids office.slide.read gives.");
  const slide = presentation.getSlides().find((page) => page.getId() === at.pageId);
  if (!slide) throw new ToolInputError(`There is no slide with the id ${at.pageId}.`);
  const element = slide.getElements().find((entry) => entry.getId() === at.elementId);
  if (!element) throw new ToolInputError(`There is no element ${at.elementId} on that slide. office.slide.read lists them.`);
  const holder: unknown = "getText" in element ? element.getText() : element;
  if (!holder || typeof (holder as HoldsText).setRichText !== "function" || ("getRichText" in element && !element.getRichText())) {
    throw new ToolInputError("That element holds no text a program can write in: choose a shape, a text box or a placeholder.");
  }
  intoText(api, holder as HoldsText, mention);
}
