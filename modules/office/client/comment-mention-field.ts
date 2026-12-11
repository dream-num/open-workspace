import { generateRandomId, ICommandService, isCommentEditorID, type ICustomRange, type IDocumentBody, type Injector } from "@univerjs/core";
import { IThreadCommentDataSourceService, ThreadCommentModel, UpdateCommentCommand } from "@univerjs/thread-comment";
import { OFFICE_MENTION_ID } from "@open-workspace/core/office-mention";
import { commentMentionBody, settlingMentions, withoutCommentMention } from "./comment-mentions";

/*
 * The one place where the workspace's people panel meets the SDK's editor of comments (MN3). The SDK offers no way to
 * put an editor of ours in its place, so what is here goes by the editor's id, its commands and its source of
 * comments. A seam for that in the SDK would replace this file, and neither the panel (mentions.tsx) nor what is kept
 * of a mention (comment-mentions.ts) with it (DESIGN.md, "Open").
 */

export interface CommentMentionField {
  /** Whether an editor of the page is one a comment is written in. */
  holds(editorId: string): boolean;
  /** What a person picked in a comment is written as. Nobody is mentioned until the comment is sent. */
  body(person: { id: string; name: string }, withoutNotifying: boolean): IDocumentBody;
  personOf(range: ICustomRange): string;
  /** Takes the mentions of a person out of a comment that was sent, after an Undo. */
  takeOut(commentId: string, person: string): Promise<void>;
  stop(): void;
}

/** The comments of one open document; `sent` hears of each that was kept and newly names someone. */
export function commentMentionField(injector: Injector, file: { id: string }, sent: () => void): CommentMentionField {
  /** The people picked in drafts here, by the mention's own id, until the comment that names them is kept. */
  const picked = new Map<string, string>();
  const newId = () => generateRandomId(12);
  const comments = injector.has(IThreadCommentDataSourceService) ? injector.get(IThreadCommentDataSourceService) : undefined;
  const source = comments?.dataSource;
  if (comments && source) {
    comments.dataSource = settlingMentions(source, {
      unit: file.id, picked, newId, sent,
      former: (comment) => injector.get(ThreadCommentModel).getComment(comment.unitId, comment.subUnitId, comment.id)?.text,
    });
  }
  return {
    holds: isCommentEditorID,
    personOf: (range) => picked.get(range.properties?.[OFFICE_MENTION_ID]) ?? range.rangeId,
    body(person, withoutNotifying) {
      const mentionId = newId();
      picked.set(mentionId, person.id);
      return commentMentionBody(person, { unit: file.id, mentionId, withoutNotifying });
    },
    async takeOut(commentId, person) {
      const comment = injector.get(ThreadCommentModel).getUnit(file.id).flatMap((thread) => [thread.root, ...thread.children]).find((each) => each.id === commentId);
      if (!comment) return;
      const text = withoutCommentMention(comment.text, person);
      await injector.get(ICommandService).executeCommand(UpdateCommentCommand.id, { unitId: file.id, subUnitId: comment.subUnitId, payload: { commentId, text: structuredClone(text) } });
    },
    stop() { if (comments && source) comments.dataSource = source; },
  };
}
