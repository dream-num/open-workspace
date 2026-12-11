import { CustomRangeType, DataStreamTreeTokenType, type ICustomRange, type IDocumentBody, type ITextStyle } from "@univerjs/core";
import { mentionQueryAt } from "@open-workspace/client-core/people/mentions";
import { OFFICE_MENTION_FIELD, OFFICE_MENTION_ID, OFFICE_MENTION_PICKED_IN, officeMentionInstruction, officeMentionPerson } from "@open-workspace/core/office-mention";

/*
 * A mention in an editor's text, without the editor (MN2; decision 0094, point 4): where an @ asks for a person, the
 * body a picked person is written as, and the text without a mention again after an Undo. The field is the owner's
 * integration note's: the person's id in its instruction, "@" and the name between its two marks.
 */

/** The question an @ asks: where the @ is, the caret after what was typed, and what was typed after it. */
export interface MentionQuery { start: number; caret: number; search: string }

/**
 * The question the caret is in, in a text: an @ that begins a word, as in Chat and To-dos (client-core's mention rule),
 * and not inside a field or a link already there. In a cell, nothing while the cell is a formula or forced text.
 */
export function mentionQuery(body: IDocumentBody | undefined, caret: number, sheetCell: boolean): MentionQuery | undefined {
  const stream = body?.dataStream;
  if (!stream || caret < 1 || caret > stream.length) return undefined;
  if (sheetCell && /^[=＝'＇]/.test(stream)) return undefined;
  const asked = mentionQueryAt(stream, caret);
  if (!asked || /[\u0000-\u001f]/.test(asked.query)) return undefined;
  if (body.customRanges?.some((range) => range.startIndex < caret && range.endIndex >= asked.start)) return undefined;
  return { start: asked.start, caret, search: asked.query };
}

/**
 * How a mention looks in the text: the color and the tint of Google's person chip, since the SDK draws a field as
 * text only (docs/ui/editor.md, "Mentions in the text"). Kept in the document, so it reads the same for everyone.
 */
export const MENTION_STYLE: ITextStyle = { cl: { rgb: "#0b57d0" }, bg: { rgb: "#e9eef6" } };

/** Whether a range is a mention's field. */
export const isMentionField = (range: ICustomRange) => range.rangeType === CustomRangeType.FIELD
  && (range.properties as { fieldType?: unknown } | undefined)?.fieldType === OFFICE_MENTION_FIELD
  && Boolean(officeMentionPerson((range.properties as { instruction?: unknown }).instruction));

/** Whether a text holds a mention. */
export const holdsMention = (body: IDocumentBody | undefined) => Boolean(body?.customRanges?.some(isMentionField));

/**
 * The body a picked person is written as: the field, styled as a mention, and a plain space after it to type on. The
 * field names the document it was picked in and the mention's own id, which its copies keep: only a mention picked
 * here tells anyone (platform/core/src/office-mention.ts).
 */
export function mentionBody(person: { id: string; name: string }, rangeId: string, pickedIn: string): IDocumentBody {
  const label = `@${person.name}`;
  const field = `${DataStreamTreeTokenType.CUSTOM_RANGE_START}${label}${DataStreamTreeTokenType.CUSTOM_RANGE_END}`;
  return {
    dataStream: `${field} `,
    customRanges: [{
      rangeType: CustomRangeType.FIELD, rangeId, startIndex: 0, endIndex: field.length - 1, wholeEntity: false,
      properties: { fieldType: OFFICE_MENTION_FIELD, instruction: officeMentionInstruction(person.id), sourceKind: "complex", [OFFICE_MENTION_PICKED_IN]: pickedIn, [OFFICE_MENTION_ID]: rangeId },
    }],
    textRuns: [{ st: 0, ed: field.length, ts: MENTION_STYLE }],
  };
}

/** Whether a name can be written in a field: not empty, and without control characters or line separators. */
export const writableName = (name: string) => Boolean(name.trim()) && !/[\u0000-\u001f\u007f\u2028\u2029]/.test(name);

/** The mention's own id a field carries: the one its copies keep, or its range id. */
export const mentionIdOf = (range: ICustomRange) => {
  const own = (range.properties as Record<string, unknown> | undefined)?.[OFFICE_MENTION_ID];
  return typeof own === "string" && own ? own : range.rangeId;
};

/**
 * Where a mention is in a text, by the mention's id: each copy of it, from its start to after its end and the space
 * after it, which the panel wrote with it, the last first so that taking them out in that order keeps the others' places.
 */
export function mentionSpans(body: IDocumentBody | undefined, mentionId: string): { start: number; end: number }[] {
  if (!body) return [];
  return (body.customRanges ?? []).filter((range) => isMentionField(range) && mentionIdOf(range) === mentionId)
    .sort((left, right) => right.startIndex - left.startIndex)
    .map((range) => {
      const end = range.endIndex + 1;
      return { start: range.startIndex, end: body.dataStream[end] === " " ? end + 1 : end };
    });
}

/** A text without `[start, end)`: what follows moves back, and what lay inside goes. For a cell's own short text. */
export function withoutSpan(body: IDocumentBody, start: number, end: number): IDocumentBody {
  const cut = end - start;
  const at = (index: number) => index < start ? index : index >= end ? index - cut : start;
  const textRuns = (body.textRuns ?? []).map((run) => ({ ...run, st: at(run.st), ed: at(run.ed) })).filter((run) => run.ed > run.st);
  const paragraphs = (body.paragraphs ?? []).filter((paragraph) => paragraph.startIndex < start || paragraph.startIndex >= end)
    .map((paragraph) => ({ ...paragraph, startIndex: at(paragraph.startIndex) }));
  const customRanges = (body.customRanges ?? []).filter((range) => range.endIndex < start || range.startIndex >= end)
    .map((range) => ({ ...range, startIndex: at(range.startIndex), endIndex: at(range.endIndex) }));
  return { ...body, dataStream: body.dataStream.slice(0, start) + body.dataStream.slice(end), textRuns, paragraphs, customRanges };
}
