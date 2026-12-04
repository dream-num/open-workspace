import { randomUUID } from "node:crypto";
import {
  BooleanNumber, DocumentFlavor, DrawingTypeEnum, generateRandomId, getBodySlice, getDocsEmptySnapshot,
  ImageSourceType, JSONX, LocaleType, NamedStyleType, PositionedObjectLayoutType, TextX, TextXActionType,
  WrapTextType, type IDocDrawingBase, type IDocumentData,
} from "@univerjs/core";
import { buildDocTransform, docDrawingPositionToTransform } from "@univerjs/docs";
import type { FUniver } from "@univerjs/core/facade";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { DocBlock } from "../generate/doc-draft.ts";
import { fitDocImageSize } from "../generate/illustration.ts";
import { ToolInputError } from "./define.ts";

/*
 * What a program does with a document. There are two kinds of document and they take text differently:
 *
 *  - A smart doc is the SDK's modern, pageless format. It is written from Markdown, which the SDK's own
 *    compiler (@univer-cli/doc-markdown-facade) turns into native headings, lists, tables, quotes, code and
 *    links that stay editable.
 *  - A doc is the paged format. It is written as paragraphs, one per line, where a line that starts with
 *    one to six "#" is a heading. Nothing else of Markdown is read there.
 *
 * Adding to the end of either kind takes paragraphs the second way. Reading gives the text back in that
 * shape too: headings marked with "#", everything else as plain lines.
 */

type Document = ReturnType<FUniver["createDocument"]>;

export class DocError extends ToolInputError {}

/** A line of text as a paragraph: `level` is 1 to 6 for a heading. */
function paragraph(line: string) {
  const heading = /^(#{1,6})\s+(.*)$/.exec(line);
  return heading ? { text: heading[2].trim(), level: heading[1].length } : { text: line, level: 0 };
}
const paragraphs = (text: string) => text.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trimEnd()).filter(Boolean).map(paragraph);
const headingStyle = (level: number) => [NamedStyleType.HEADING_1, NamedStyleType.HEADING_2, NamedStyleType.HEADING_3,
  NamedStyleType.HEADING_4, NamedStyleType.HEADING_5, NamedStyleType.HEADING_5][level - 1];

/** Adds paragraphs after what the document holds. */
export function appendText(document: Document, text: string) {
  const lines = paragraphs(text);
  if (!lines.length) throw new DocError("There is no text to add.");
  for (const { text: line, level } of lines) {
    document.appendParagraph(line);
    // The paragraph just added is the last one.
    if (level) document.getParagraphs().at(-1)?.setStyle({ namedStyleType: headingStyle(level) });
  }
}

/**
 * Puts the content of `next` in place of everything `document` holds, as one edit of the document's text, the way the
 * editors' own replacing does. Made so, the change can go to collaboration like any other edit (W8). The last
 * paragraph mark and section break stay: they hold the document's end.
 */
export async function replaceContent(api: FUniver, document: Document, next: IDocumentData) {
  const length = document.getBody().dataStream.length;
  const incoming = next.body ?? { dataStream: "\r\n" };
  const kept = incoming.dataStream.length - 2;
  const textX = new TextX();
  if (kept > 0) textX.push({ t: TextXActionType.INSERT, body: getBodySlice(incoming, 0, kept), len: kept });
  if (length > 2) textX.push({ t: TextXActionType.DELETE, len: length - 2 });
  const actions = JSONX.getInstance().editOp(textX.serialize());
  await api.executeCommand("doc.mutation.rich-text-editing", { unitId: document.getId(), actions, textRanges: [] });
}

export function openDocument(api: FUniver, id: string, name: string, snapshot: unknown): Document {
  return api.createDocument({ ...(snapshot as IDocumentData), id, title: name });
}

/** A paged document holding `text`, or nothing. */
export function newDocument(api: FUniver, id: string, name: string, text: string | undefined): Document {
  const document = openDocument(api, id, name, getDocsEmptySnapshot(id, LocaleType.EN_US, name, DocumentFlavor.TRADITIONAL));
  const [first, ...rest] = text ? paragraphs(text) : [];
  if (first) {
    // An empty document is one empty paragraph: the first line goes into it, the others after it.
    document.insertText(0, first.text);
    if (first.level) document.getParagraphs()[0]?.setStyle({ namedStyleType: headingStyle(first.level) });
    if (rest.length) appendText(document, rest.map(({ text: line, level }) => `${"#".repeat(level)}${level ? " " : ""}${line}`).join("\n"));
  }
  return document;
}

/**
 * A smart doc made from Markdown. The compiler writes a Facade program that creates the document, so the
 * Facade it runs against must not hold one with this id yet.
 */
export async function newSmartDocument(api: FUniver, id: string, name: string, markdown: string): Promise<Document> {
  const [{ compileDocMarkdown, DocMarkdownCompileError }, { registerDocMarkdownRuntime }] = await Promise.all([
    import("@univer-cli/doc-markdown-facade"), import("@univer-cli/doc-markdown-facade/runtime"),
  ]);
  registerDocMarkdownRuntime(api);
  const compiled = await compileDocMarkdown(markdown, { targetUnitId: id, title: name }).catch((error: unknown) => {
    if (!(error instanceof DocMarkdownCompileError)) throw error;
    // The compiler says where the Markdown is something a document cannot hold.
    throw new DocError(`The Markdown cannot be made into a document. ${error.diagnostics.slice(0, 5)
      .map((found) => `${found.source ? `Line ${found.source.line}: ` : ""}${found.message}`).join(" ")}`);
  });
  // The program is the compiler's own output and is given nothing but the Facade.
  await (new Function("univerAPI", `return (async () => {\n${compiled.javascript}\n})();`) as (api: FUniver) => Promise<unknown>)(api);
  const document = api.getDocument(id);
  if (!document) throw new DocError("The Markdown did not make a document.");
  return document;
}

/** An empty smart doc, for one made without text. */
export const emptySmartDocument = (api: FUniver, id: string, name: string) =>
  openDocument(api, id, name, getDocsEmptySnapshot(id, LocaleType.EN_US, name, DocumentFlavor.MODERN));

export const isModern = (snapshot: unknown) => (snapshot as IDocumentData | undefined)?.documentStyle?.documentFlavor === DocumentFlavor.MODERN;

/**
 * The text of a saved document, a paragraph per line. It is read from the snapshot itself: the body is one
 * string in which every paragraph ends with a return, and the marks around tables and blocks are control
 * characters, which are left out.
 */
export function textOf(snapshot: unknown, omitParagraph?: string) {
  const body = (snapshot as IDocumentData | undefined)?.body;
  if (!body) return "";
  const ends = [...(body.paragraphs ?? [])].sort((left, right) => left.startIndex - right.startIndex);
  const lines: string[] = [];
  let from = 0;
  for (const end of ends) {
    const text = body.dataStream.slice(from, end.startIndex).replace(/[\u0000-\u0008\u000a-\u001f]/g, "").trim();
    from = end.startIndex + 1;
    if (!text || (omitParagraph && end.paragraphId === omitParagraph)) continue;
    const style = end.paragraphStyle?.namedStyleType;
    const level = style === NamedStyleType.TITLE ? 1 : style !== undefined && style >= NamedStyleType.HEADING_1 && style <= NamedStyleType.HEADING_5
      ? style - NamedStyleType.HEADING_1 + 1 : 0;
    lines.push(`${"#".repeat(level)}${level ? " " : ""}${text}`);
  }
  return lines.join("\n");
}

export interface DocumentRange { start: number; end: number; revision: number; segment?: string }

/** SDK selections address the original UTF-16 stream, before paragraph and formatting markers are removed. */
function streamForRange(snapshot: unknown, range: DocumentRange) {
  const doc = snapshot as IDocumentData | undefined;
  const { start, end, segment } = range;
  const body = segment ? doc?.headers?.[segment]?.body ?? doc?.footers?.[segment]?.body : doc?.body;
  const text = body?.dataStream;
  if (text === undefined || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > text.length) {
    throw new DocError("The selected range is outside the document segment.");
  }
  const splitsPair = (offset: number) => /[\uD800-\uDBFF]/u.test(text.charAt(offset - 1)) && /[\uDC00-\uDFFF]/u.test(text.charAt(offset));
  if (splitsPair(start) || splitsPair(end)) throw new DocError("A document range cannot split a Unicode character.");
  return text;
}

export function requireRangeRevision(range: DocumentRange, revision: number) {
  if (range.revision !== revision) throw new WorkspaceError("precondition_failed", "The document changed. Select the passage again.");
}

export function selectedText(snapshot: unknown, range: DocumentRange) {
  return streamForRange(snapshot, range).slice(range.start, range.end).replace(/\r/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f]/g, "");
}

export function revisePassage(document: Document, range: DocumentRange, content: string, revision: number) {
  requireRangeRevision(range, revision);
  const stream = streamForRange(document.save(), range);
  const old = stream.slice(range.start, range.end);
  // The SDK's section terminator, inline objects and table boundaries carry structure beyond visible prose.
  if (range.end > stream.length - 2 || /[\u0000-\u0008\u000a-\u000c\u000e-\u001f]/.test(old)) {
    throw new DocError("Select editable text without an object, table boundary or document end.");
  }
  if (/[\u0000-\u0008\u000b-\u000c\u000e-\u001f]/.test(content) || /[\ud800-\udfff]/u.test(content)) {
    throw new DocError("The replacement must be well-formed plain text.");
  }
  const selected = { startOffset: range.start, endOffset: range.end, segmentId: range.segment };
  if (!document.deleteRange(selected) || !document.insertText(range.start, content, range.segment)) {
    throw new DocError("The document could not apply the replacement to this passage.");
  }

}

/** The few lines a file list shows of a document, as the editor gives them. */
export const previewOf = (snapshot: unknown) => ((snapshot as IDocumentData | undefined)?.body?.dataStream ?? "").slice(0, 500)
  .replace(/\r/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f]/g, "").split("\n").map((line) => line.trim()).filter(Boolean).slice(0, 6).join("\n");

/** Builds a scratch document of the given flavor containing the ordered heading and paragraph blocks. */
function documentFromBlocks(api: FUniver, id: string, name: string, modern: boolean, blocks: readonly DocBlock[]): Document {
  const flavor = modern ? DocumentFlavor.MODERN : DocumentFlavor.TRADITIONAL;
  const document = openDocument(api, id, name, getDocsEmptySnapshot(id, LocaleType.EN_US, name, flavor));
  const [first, ...rest] = blocks;
  if (first) {
    document.insertText(0, first.text);
    const firstParagraph = document.getParagraphs()[0];
    if (first.kind === "heading") firstParagraph?.setStyle({ namedStyleType: headingStyle(first.level ?? 2) });
    else firstParagraph?.setStyle({ namedStyleType: NamedStyleType.NORMAL_TEXT });
    for (const block of rest) {
      const added = document.appendParagraph(block.text);
      if (block.kind === "heading") added.setStyle({ namedStyleType: headingStyle(block.level ?? 2) });
      else added.setStyle({ namedStyleType: NamedStyleType.NORMAL_TEXT });
    }
  }
  return document;
}

/**
 * Places reviewed headings and paragraphs into a doc or smartdoc (BP19; GEN-005, GEN-006, GEN-011):
 * - `replace` puts the blocks in place of the whole body as one rich-text edit.
 * - `insert` into an empty document fills it without leaving a blank leading paragraph; into a non-empty document it
 *   inserts before `beforeParagraph` (or appends at the end when omitted).
 */
export async function placeDocBlocks(api: FUniver, document: Document, blocks: readonly DocBlock[], mode: "insert" | "replace", beforeParagraph?: string) {
  if (mode === "replace" && beforeParagraph !== undefined) {
    throw new DocError("beforeParagraph belongs to insert mode.");
  }
  let insertIndex: number | undefined;
  if (mode === "insert" && beforeParagraph !== undefined) {
    insertIndex = document.getParagraphs().findIndex((p) => p.getId() === beforeParagraph);
    if (insertIndex < 0) throw new WorkspaceError("precondition_failed", "The paragraph selected for insertion no longer exists.");
  }
  const snapshot = document.save();
  const empty = (snapshot.body?.dataStream ?? "\r\n") === "\r\n";
  if (mode === "replace" || empty) {
    const scratch = `${document.getId()}-${randomUUID()}`;
    const built = documentFromBlocks(api, scratch, snapshot.title ?? "", isModern(snapshot), blocks);
    await replaceContent(api, document, built.save());
    // replaceContent keeps the document's trailing paragraph mark, so apply the final block's style explicitly.
    const last = blocks.at(-1);
    if (last) {
      document.getParagraphs().at(-1)?.setStyle({
        namedStyleType: last.kind === "heading" ? headingStyle(last.level ?? 2) : NamedStyleType.NORMAL_TEXT,
      });
    }
  } else if (insertIndex !== undefined) {
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      const inserted = document.insertParagraph(insertIndex + i, block.text);
      if (block.kind === "heading") inserted.setStyle({ namedStyleType: headingStyle(block.level ?? 2) });
      else inserted.setStyle({ namedStyleType: NamedStyleType.NORMAL_TEXT });
    }
  } else {
    for (const block of blocks) {
      const added = document.appendParagraph(block.text);
      if (block.kind === "heading") added.setStyle({ namedStyleType: headingStyle(block.level ?? 2) });
      else added.setStyle({ namedStyleType: NamedStyleType.NORMAL_TEXT });
    }
  }
  return { text: textOf(document.save()), blocks: blocks.length };
}

export interface DocImagePlacement {
  source: string;
  sourceType: ImageSourceType;
  intrinsic: { width: number; height: number };
  alt: string;
  width?: number;
  height?: number;
  beforeParagraph?: string;
}

/**
 * Inserts an inline image drawing into a doc or smart doc (BP19; GEN-009, GEN-011) at `beforeParagraph` or at the end
 * of the document body. Uses Univer's native `doc.command.insert-doc-image` so collaboration and version history keep
 * the drawing and its custom block as one atomic change.
 */
export async function placeDocImage(api: FUniver, document: Document, input: DocImagePlacement) {
  const unitId = document.getId();
  const size = fitDocImageSize(input.intrinsic, {
    ...(input.width !== undefined ? { width: input.width } : {}),
    ...(input.height !== undefined ? { height: input.height } : {}),
  });
  let insertOffset: number;
  if (input.beforeParagraph !== undefined) {
    const bodyParagraphs = [...(document.getBody().paragraphs ?? [])].sort((left, right) => left.startIndex - right.startIndex);
    const index = bodyParagraphs.findIndex((p) => p.paragraphId === input.beforeParagraph);
    if (index < 0) throw new WorkspaceError("precondition_failed", "The paragraph selected for insertion no longer exists.");
    insertOffset = index === 0 ? 0 : bodyParagraphs[index - 1].startIndex + 1;
  } else {
    const stream = document.getBody().dataStream ?? "\r\n";
    if (stream !== "\r\n") document.appendParagraph("");
    insertOffset = Math.max(0, (document.getBody().dataStream ?? "\r\n").length - 2);
  }
  const drawingId = generateRandomId(6);
  const docTransform = buildDocTransform(size.width, size.height);
  const transform = docDrawingPositionToTransform(docTransform);
  const drawing: IDocDrawingBase & { imageSourceType: ImageSourceType; source: string } = {
    unitId,
    subUnitId: unitId,
    drawingId,
    drawingType: DrawingTypeEnum.DRAWING_IMAGE,
    imageSourceType: input.sourceType,
    source: input.source,
    transform,
    docTransform,
    behindDoc: BooleanNumber.FALSE,
    title: input.alt,
    description: input.alt,
    layoutType: PositionedObjectLayoutType.INLINE,
    wrapText: WrapTextType.BOTH_SIDES,
    distB: 0,
    distL: 0,
    distR: 0,
    distT: 0,
  };
  const ok = await api.executeCommand("doc.command.insert-doc-image", {
    unitId,
    drawings: [drawing],
    textRange: { startOffset: insertOffset, endOffset: insertOffset, collapsed: true },
  });
  if (!ok) throw new DocError("The image could not be inserted into this document.");
  return {
    drawingId,
    width: size.width,
    height: size.height,
    alt: input.alt,
    sourceType: input.sourceType,
  };
}
