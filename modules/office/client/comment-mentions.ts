import { CustomRangeType, type ICustomRange, type IDocumentBody } from "@univerjs/core";
import type { IThreadComment, IThreadCommentDataSource } from "@univerjs/thread-comment";
import { OFFICE_MENTION_ID, OFFICE_MENTION_PICKED_IN, OFFICE_MENTION_WITHOUT_NOTIFYING, officeCommentMentionProperties } from "@open-workspace/core/office-mention";
import { withoutSpan } from "./mention-text.ts";

/*
 * Mentions in comments, without the editor (MN3; decision 0094, point 5). In a comment a mention is the SDK's own
 * `MENTION` range with the person's id as its `rangeId`, which the SDK draws in the sent comment. Copying a range gives
 * it a new id and keeps its properties, so what is sent is settled when the comment is: a mention picked in this page
 * gets its person back and says it was picked in this document, one the comment had already stays as it was, and one
 * pasted from anywhere else is sent as the words it shows, since it names nobody any more.
 */

const isMention = (range: ICustomRange) => range.rangeType === CustomRangeType.MENTION;
const idOf = (range: ICustomRange) => {
  const own = (range.properties as Record<string, unknown> | undefined)?.[OFFICE_MENTION_ID];
  return typeof own === "string" && own ? own : undefined;
};

/** The body a person picked in a comment is written as: the mention, and a plain space after it to type on. */
export function commentMentionBody(person: { id: string; name: string }, writing: { unit: string; mentionId: string; withoutNotifying?: boolean }): IDocumentBody {
  const label = `@${person.name}`;
  return {
    dataStream: `${label} `,
    customRanges: [{ rangeType: CustomRangeType.MENTION, rangeId: person.id, startIndex: 0, endIndex: label.length - 1, wholeEntity: true, properties: officeCommentMentionProperties(writing) }],
  };
}

/**
 * A comment's text as it is sent, and whom it newly names. `picked` are the people picked in this page, by the mention's
 * own id; `former` is the comment's text before an edit.
 */
export function sentComment(body: IDocumentBody, unit: string, picked: ReadonlyMap<string, string>, former: IDocumentBody | undefined, newId: () => string): { body: IDocumentBody; mentions: string[]; names: string[] } {
  const before = (former?.customRanges ?? []).filter(isMention);
  const had = new Set(before.map((range) => range.rangeId));
  const mentions: string[] = [], names: string[] = [];
  const customRanges = (body.customRanges ?? []).flatMap((range): ICustomRange[] => {
    if (!isMention(range)) return [range];
    const id = idOf(range);
    const kept = before.find((each) => id !== undefined ? idOf(each) === id : each.rangeId === range.rangeId);
    if (kept) return [{ ...range, rangeId: kept.rangeId, properties: kept.properties }];
    // The SDK's own Reply button writes a mention without saying more of it: its person was picked by pressing it.
    const person = id === undefined ? range.rangeId : picked.get(id);
    if (person === undefined) return [];
    mentions.push(id ?? "");
    if (!had.has(person) && !(range.properties as Record<string, unknown> | undefined)?.[OFFICE_MENTION_WITHOUT_NOTIFYING]) names.push(person);
    return [{ ...range, rangeId: person, wholeEntity: true, properties: { ...range.properties, ...officeCommentMentionProperties({ unit, mentionId: id ?? newId() }), [OFFICE_MENTION_PICKED_IN]: unit } }];
  });
  return { body: { ...body, customRanges }, mentions, names };
}

/**
 * A comment's text without the mentions of a person, after an Undo: each goes with the space the panel wrote after it.
 * A comment that says nothing else keeps the name as words, so that the comment stays.
 */
export function withoutCommentMention(body: IDocumentBody, person: string): IDocumentBody {
  const spans = (body.customRanges ?? []).filter((range) => isMention(range) && range.rangeId === person).sort((left, right) => right.startIndex - left.startIndex);
  let next = body;
  for (const { startIndex, endIndex } of spans) next = withoutSpan(next, startIndex, body.dataStream[endIndex + 1] === " " ? endIndex + 2 : endIndex + 1);
  return next.dataStream.trim() ? next : { ...body, customRanges: (body.customRanges ?? []).filter((range) => !isMention(range) || range.rangeId !== person) };
}

/**
 * The SDK's source of comments with what is sent settled first. `sent` hears of a comment that was kept, with the
 * people it newly names: only then is there a mention, a draft names nobody.
 */
export function settlingMentions(source: IThreadCommentDataSource, options: { unit: string; picked: Map<string, string>; former(comment: IThreadComment): IDocumentBody | undefined; newId(): string; sent(names: string[]): void }): IThreadCommentDataSource {
  async function settled<Result>(comment: IThreadComment, former: IDocumentBody | undefined, send: (comment: IThreadComment) => Promise<Result>): Promise<Result> {
    if (!comment.text?.customRanges?.some(isMention)) return send(comment);
    const { body, mentions, names } = sentComment(comment.text, options.unit, options.picked, former, options.newId);
    // In place: the text is the SDK's own copy of the draft, and what it then shows here is this text too.
    comment.text.customRanges = body.customRanges;
    const result = await send(comment);
    if (result === false) return result;
    for (const id of mentions) options.picked.delete(id);
    if (names.length) options.sent(names);
    return result;
  }
  return Object.assign(Object.create(source) as IThreadCommentDataSource, {
    addComment: (comment: IThreadComment) => settled(comment, undefined, (each) => source.addComment(each)),
    updateComment: (...[comment, ...updates]: Parameters<IThreadCommentDataSource["updateComment"]>) =>
      settled(comment, options.former(comment), (each) => source.updateComment(each, ...updates)),
  });
}
