import { randomUUID } from "node:crypto";
import { createParagraphId, createSectionId, CustomRangeType, type ICustomRange, type IDocumentBody } from "@univerjs/core";
import { officeCommentMentionProperties } from "@open-workspace/core/office-mention";
import { commentMentionRanges } from "../comment-mentions.ts";
import { ToolInputError } from "./define.ts";

/*
 * A comment's text for programs (MN3): written from plain words and the people it mentions, as the comment editor keeps
 * it, and read back as words that show each person's name as it is now.
 */

/** A person to mention in a comment, with the name to write. */
export interface CommentMentionToWrite {
  person: string;
  name: string;
  /** Words of the text the mention takes the place of, their first occurrence; left out, it goes at the end. */
  replace?: string;
  withoutNotifying?: boolean;
  /** What the mention said of itself when the comment named the person already: it is the same mention still. */
  kept?: Record<string, unknown>;
}

export function writeComment(unit: string, text: string, mentions: readonly CommentMentionToWrite[], hasAttachments = false): IDocumentBody {
  const words = text.replace(/\r\n?/g, "\n").trimEnd();
  const placed: { start: number; end: number; mention: CommentMentionToWrite }[] = [];
  const last: CommentMentionToWrite[] = [];
  for (const mention of mentions) {
    if (mention.replace === undefined) { last.push(mention); continue; }
    const within = (at: number) => placed.some((each) => at < each.end && at + mention.replace!.length > each.start);
    let start = words.indexOf(mention.replace);
    while (start >= 0 && within(start)) start = words.indexOf(mention.replace, start + 1);
    if (start < 0) throw new ToolInputError(`The comment's text does not say "${mention.replace}"${placed.length ? " outside the other mentions" : ""}, so the mention has no place.`);
    placed.push({ start, end: start + mention.replace.length, mention });
  }
  placed.sort((left, right) => left.start - right.start);
  let stream = "";
  const customRanges: ICustomRange[] = [];
  const write = (mention: CommentMentionToWrite) => {
    const label = `@${mention.name}`;
    customRanges.push({
      startIndex: stream.length, endIndex: stream.length + label.length - 1, rangeId: mention.person, rangeType: CustomRangeType.MENTION, wholeEntity: true,
      properties: mention.kept ?? officeCommentMentionProperties({ unit, mentionId: randomUUID(), ...(mention.withoutNotifying ? { withoutNotifying: true as const } : {}) }),
    });
    stream += label;
  };
  let at = 0;
  for (const { start, end, mention } of placed) {
    stream += words.slice(at, start);
    write(mention);
    at = end;
  }
  stream += words.slice(at);
  for (const mention of last) {
    if (stream && !/\s$/.test(stream)) stream += " ";
    write(mention);
  }
  if (!stream.trim() && !hasAttachments) throw new ToolInputError("Give the comment text, someone to mention, or an attachment.");
  // Each line is a paragraph, which ends in the mark that took its line break's place.
  stream = `${stream.replace(/\n/g, "\r")}\r\n`;
  const ids = new Set<string>();
  const paragraphs = [...stream.matchAll(/\r/g)].map((mark) => ({ startIndex: mark.index, paragraphId: createParagraphId(ids) }));
  return { dataStream: stream, paragraphs, sectionBreaks: [{ startIndex: stream.length - 1, sectionId: createSectionId(new Set()) }], customRanges };
}

/** A comment's words, each mention showing its person's name now; someone the reader may not find keeps the name written. */
export function readComment(body: IDocumentBody, names: ReadonlyMap<string, string>): string {
  let stream = body.dataStream;
  for (const range of commentMentionRanges(body).reverse()) {
    const name = names.get(range.rangeId);
    if (name) stream = `${stream.slice(0, range.startIndex)}@${name}${stream.slice(range.endIndex + 1)}`;
  }
  return stream.replace(/\r?\n$/, "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f]/g, "").replace(/\n+$/, "");
}
