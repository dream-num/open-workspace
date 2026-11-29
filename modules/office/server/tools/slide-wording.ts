import type { IDocumentBody } from "@univerjs/core";
import {
  applySlideElementTextDocument, PageElementTypeEnum, resolveSlideElementTextDocument, type ISlidePageElement,
} from "@univerjs-pro/slides";
import { ToolInputError } from "./define.ts";
import type { Presentation } from "./slides.ts";

/** Only native text is sent to the model. Paragraphs and independently styled spans have fixed positions. */
function textLayout(body: IDocumentBody) {
  const { dataStream: stream, textRuns = [] } = body;
  const unsupported = Object.entries(body).some(([key, value]) =>
    !["dataStream", "paragraphs", "textRuns", "sectionBreaks"].includes(key) && value && Object.keys(value).length);
  if (unsupported || !stream.endsWith("\r\n") || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(stream)) {
    throw new ToolInputError("Select a text box containing ordinary text and formatting.");
  }
  const stops = new Set([0, stream.length - 2, stream.length]);
  for (const { st, ed } of textRuns) { stops.add(st); stops.add(ed); }
  for (const match of stream.matchAll(/[\r\n]/g)) { stops.add(match.index); stops.add(match.index + 1); }
  for (const offset of stops) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > stream.length ||
        /[\uD800-\uDBFF]/u.test(stream.charAt(offset - 1)) && /[\uDC00-\uDFFF]/u.test(stream.charAt(offset))) {
      throw new ToolInputError("The text box has an invalid formatting boundary.");
    }
  }
  const ordered = [...stops].sort((a, b) => a - b);
  const lines: string[][] = [[]];
  const spans = [];
  for (let i = 1; i < ordered.length; i++) {
    const start = ordered[i - 1], end = ordered[i], text = stream.slice(start, end);
    const row = lines.at(-1)!;
    const separator = start >= stream.length - 2 || /^[\r\n]+$/u.test(text);
    spans.push({ start, end, text, row: lines.length - 1, column: row.length, separator });
    if (!separator) row.push(text);
    else if (start < stream.length - 2) lines.push([]);
  }
  if (!lines.some(line => line.some(part => part.trim()))) throw new ToolInputError("Select a text box containing words.");
  return { lines, spans };
}

/** A native slide and element ID are required. Filmstrip positions can change between suggestion and review. */
export function reviewSlideWording(deck: Presentation, slideId: string, elementId: string, replacement?: string[][]) {
  const slide = deck.getSlides().find(page => page.getId() === slideId);
  const data = slide?.getData();
  const element = data?.elements[elementId];
  const order = data?.elementOrder?.indexOf(elementId) ?? -1;
  if (!slide || order < 0 || !element || element.visible === false) throw new ToolInputError("The selected text box is no longer available.");
  const doc = resolveSlideElementTextDocument(element, { placeholderLevel: "slide" });
  if (!doc?.body) throw new ToolInputError("Select a text box containing words.");
  const body = doc.body;
  const { lines, spans } = textLayout(body);
  if (replacement === undefined) return lines;
  if (replacement.length !== lines.length || replacement.some((line, row) => !Array.isArray(line) || line.length !== lines[row].length ||
      line.some((part, col) => typeof part !== "string" || !part || (lines[row][col].trim() && !part.trim()) || /[\uD800-\uDFFF]/u.test(part) || /[\u0000-\u001f\u007f\u2028\u2029]/u.test(part)))) {
    throw new ToolInputError("The replacement must keep every paragraph and formatted text span.");
  }
  const offsets = new Map([[0, 0]]);
  const words = [];
  let length = 0;
  for (const span of spans) {
    const text = span.separator ? span.text : replacement[span.row][span.column];
    words.push(text);
    length += text.length;
    offsets.set(span.end, length);
  }
  const offsetOf = (offset: number) => {
    const result = offsets.get(offset);
    if (result === undefined) throw new ToolInputError("The text box has an unsupported document anchor.");
    return result;
  };
  const rewritten = { ...doc, body: { ...body, dataStream: words.join(""),
    ...(body.textRuns && { textRuns: body.textRuns.map(run => ({ ...run, st: offsetOf(run.st), ed: offsetOf(run.ed) })) }),
    ...(body.paragraphs && { paragraphs: body.paragraphs.map(p => ({ ...p, startIndex: offsetOf(p.startIndex) })) }),
    ...(body.sectionBreaks && { sectionBreaks: body.sectionBreaks.map(s => ({ ...s, startIndex: offsetOf(s.startIndex) })) }),
  } };
  // Plain placeholders inherit their layout. Keep that inheritance instead of materializing SDK defaults.
  const plainPlaceholder = element.type === PageElementTypeEnum.Placeholder && !element.placeholder.textConfig?.textData &&
    !element.placeholder.textConfig?.textDataByLevel?.slide;
  const plainTextBox = element.type === PageElementTypeEnum.Text && !element.textData;
  let next: ISlidePageElement | null;
  if (plainPlaceholder || plainTextBox) next = { ...element, text: replacement.map(line => line.join("")).join("\n") };
  else next = applySlideElementTextDocument(element, rewritten);
  if (next?.type === PageElementTypeEnum.Placeholder && next.placeholder.textConfig?.textDataByLevel?.slide) {
    next.placeholder.textConfig.textDataByLevel = { ...next.placeholder.textConfig.textDataByLevel, slide: rewritten };
  }
  const current = slide.getElementById(elementId);
  if (!current || !next) throw new ToolInputError("The selected text box cannot be replaced.");
  slide.deleteElement(current);
  slide.insertElement(next, order);
  return replacement;
}
