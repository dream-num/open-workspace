import { randomUUID } from "node:crypto";
import type { IBaseSnapshot, IDocumentBody, IDocumentData, IWorkbookData } from "@univerjs/core";
import type { CollabMemberContext } from "@univerjs-pro/collaboration-service";
import type { UniverCommentService } from "@univerjs-pro/collaboration-comment-service";
import { CollabError } from "@univerjs-pro/collaboration-service";
import type { IBoardData } from "@univerjs-pro/boards";
import type { ISlideData } from "@univerjs-pro/slides";
import { DEFAULT_DOC_SUBUNIT_ID } from "@univerjs/docs-thread-comment";
import { CommentSolvedStatus } from "@univerjs/protocol";
import { AddCommentMutation, DeleteCommentMutation, deserializeThreadCommentAnchor, getDT, serializeThreadCommentAnchor, ThreadCommentAnchorKind } from "@univerjs/thread-comment";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { callerOf } from "@open-workspace/server-core/documents";
import { token } from "@open-workspace/server-core/module";
import type { Collaboration } from "./collaboration.ts";
import { commentBody } from "./comment-mentions.ts";
import { commentLocations, commentVisible, visibleBoardPages, visibleSheets, visibleSlides } from "./knowledge-comments.ts";

/*
 * The comments of the editors' documents for the workspace's own capabilities (MN3): read, started, answered, edited and
 * deleted through the SDK's comment service, as the editors do, so its rules, its rooms and what listens to it (the search
 * index, the mentions, the AI disclosure) are the same for a program as for a person. A thread's place is the document's:
 * starting one sends the changeset an editor sends, made only of the comment, which needs commenting and not editing.
 */

/** Where a thread stands, by the document's kind. */
export interface CommentPlace {
  /** The words of a document it is about. */
  quote?: string;
  sheetId?: string;
  cell?: string;
  pageId?: string;
  elementId?: string;
  tableId?: string;
  recordId?: string;
}

export interface CommentReaction { emoji: string; count: number; mine: boolean }
interface CommentMediaFields {
  attachments?: readonly string[];
  reactions?: readonly CommentReaction[];
}

/** Optional until the collaboration packages with file attachments and reactions are installed. */
interface CommentMediaService {
  supportsCommentAttachments?: boolean;
  supportsCommentReactions?: boolean;
  setCommentReaction?(input: { unitID: string; threadID: string; replyID: string; emoji: string; active: boolean }, context: CollabMemberContext): Promise<readonly CommentReaction[]>;
}

export interface KeptComment extends CommentMediaFields { commentId: string; replyToCommentId?: string; author: { id: string; name: string }; body: IDocumentBody; content: string; createdAt: number }
export interface KeptThread { threadId: string; resolved: boolean; place: CommentPlace; comments: KeptComment[] }

export interface OfficeComments {
  readonly supportsCommentAttachments: boolean;
  readonly supportsCommentReactions: boolean;
  react(context: ExecutionContext, file: string, thread: string, comment: string, emoji: string, active: boolean): Promise<readonly CommentReaction[]>;
  /** The threads the caller may read, each where its place is still there to see; only the one named, when one is. */
  threads(context: ExecutionContext, file: string, thread?: string, range?: { cursor?: string; take: number }): Promise<KeptThread[]>;
  start(context: ExecutionContext, file: string, place: CommentPlace, body: IDocumentBody, attachments?: string[]): Promise<{ threadId: string; commentId: string }>;
  reply(context: ExecutionContext, file: string, thread: string, body: IDocumentBody, replyToCommentId?: string, attachments?: string[]): Promise<{ threadId: string; commentId: string }>;
  /** Only one's own comment. */
  edit(context: ExecutionContext, file: string, thread: string, comment: string, body: IDocumentBody, attachments?: string[]): Promise<void>;
  /** One comment, or the whole thread: one's own, or anyone's for who manages the document. */
  remove(context: ExecutionContext, file: string, thread: string, comment?: string): Promise<void>;
}

export const OFFICE_COMMENTS = token<OfficeComments>("office.comments", "the comments of the editors' documents, through the collaboration service");

/** How many threads are asked of the SDK at once. */
const PAGE = 100;

const invalid = (message: string) => new WorkspaceError("invalid_input", message);

function placeOf(kind: string, snapshot: unknown, subUnitId: string, thread: { threadId: string; id: string; ref: string }): CommentPlace {
  const anchor = deserializeThreadCommentAnchor(thread.ref);
  const element = anchor && "elementId" in anchor ? { elementId: anchor.elementId } : {};
  switch (kind) {
    case "sheet": return { sheetId: subUnitId, ...(anchor ? element : { cell: thread.ref }) };
    case "slide": case "board": return { pageId: subUnitId, ...(anchor ? element : { elementId: thread.ref }) };
    case "base": return { tableId: subUnitId, recordId: anchor && "recordId" in anchor ? anchor.recordId : thread.ref };
    default: {
      if (anchor) return element;
      const data = snapshot as IDocumentData;
      const bodies = [data.body, ...[...Object.values(data.headers ?? {}), ...Object.values(data.footers ?? {})].map((segment) => segment?.body)];
      for (const body of bodies) {
        const mark = body?.customDecorations?.find((each) => each.id === thread.id || each.id === thread.threadId);
        // The marks of a field, such as a mention's, are the document's and not its words.
        if (body && mark) return { quote: body.dataStream.slice(mark.startIndex, mark.endIndex + 1).replace(/[\u0000-\u0009\u000b-\u001f]/g, "") };
      }
      return thread.ref ? { quote: thread.ref } : {};
    }
  }
}

/** The sub unit, the `ref` and the range a new thread stands on, as the editors write them; refuses a place that is not there. */
function anchorOf(kind: string, snapshot: unknown, place: CommentPlace): { subUnitId: string; ref: string; range?: { startOffset: number; endOffset: number; segmentId: string; collapsed: false } } {
  const given = Object.entries(place).filter(([, value]) => value !== undefined).map(([name]) => name);
  const only = (...names: (keyof CommentPlace)[]) => {
    const extra = given.find((name) => !names.includes(name as keyof CommentPlace));
    if (extra) throw invalid(`\`${extra}\` does not say where a comment goes in this document. Give ${names.map((name) => `\`${name}\``).join(" and ")}.`);
  };
  switch (kind) {
    case "sheet": {
      only("cell", "sheetId");
      const sheets = visibleSheets(snapshot as IWorkbookData);
      const subUnitId = place.sheetId ?? [...sheets.keys()][0];
      if (!place.cell) throw invalid("Give the `cell` the comment is on, such as B2.");
      if (!subUnitId || !sheets.has(subUnitId)) throw invalid(`There is no sheet ${place.sheetId ?? ""} to comment on.`);
      return { subUnitId, ref: place.cell };
    }
    case "slide": case "board": {
      only("pageId", "elementId");
      const pages: ReadonlyMap<string, unknown> = kind === "slide" ? visibleSlides(snapshot as ISlideData) : visibleBoardPages(snapshot as IBoardData);
      const subUnitId = place.pageId ?? (kind === "board" ? [...pages.keys()][0] : undefined);
      if (!subUnitId || !place.elementId) throw invalid(kind === "slide" ? "Give the `pageId` of the slide and the `elementId` the comment is on." : "Give the `elementId` the comment is on.");
      const ref = serializeThreadCommentAnchor({ kind: kind === "slide" ? ThreadCommentAnchorKind.SLIDE_ELEMENT : ThreadCommentAnchorKind.BOARD_ELEMENT, pageId: subUnitId, elementId: place.elementId });
      if (!commentVisible(kind, snapshot)(subUnitId, ref)) throw invalid(`There is no element ${place.elementId} there to comment on.`);
      return { subUnitId, ref };
    }
    case "base": {
      only("tableId", "recordId");
      const subUnitId = place.tableId ?? (snapshot as IBaseSnapshot).tableOrder?.[0];
      if (!subUnitId || !place.recordId) throw invalid("Give the `recordId` the comment is on, and its `tableId`.");
      const ref = serializeThreadCommentAnchor({ kind: ThreadCommentAnchorKind.BASE_RECORD, tableId: subUnitId, recordId: place.recordId });
      if (!commentVisible(kind, snapshot)(subUnitId, ref)) throw invalid(`There is no record ${place.recordId} there to comment on.`);
      return { subUnitId, ref };
    }
    default: {
      only("quote");
      if (!place.quote) throw invalid("Give the words of the document the comment is on, as `quote`.");
      const start = (snapshot as IDocumentData).body?.dataStream.indexOf(place.quote) ?? -1;
      if (start < 0) throw invalid(`The document does not say "${place.quote}". Give the words exactly as its text has them, inside one paragraph.`);
      return { subUnitId: DEFAULT_DOC_SUBUNIT_ID, ref: place.quote, range: { startOffset: start, endOffset: start + place.quote.length, segmentId: "", collapsed: false } };
    }
  }
}

export function officeComments({ comments, collaboration }: { comments: UniverCommentService & CommentMediaService; collaboration: Collaboration }): OfficeComments {
  const as = (context: ExecutionContext) => ({ userID: context.actor.id, memberID: `program:${randomUUID()}`, customData: { context, admitted: true } });
  async function asked<Result>(work: () => Promise<Result>): Promise<Result> {
    try { return await work(); } catch (error) {
      if (!(error instanceof CollabError)) throw error;
      if (error.code === "PERMISSION_DENIED") throw new WorkspaceError("forbidden", error.message);
      if (error.code === "INVALID_REQUEST") throw invalid(error.message);
      if (error.code === "UNIT_NOT_FOUND") throw new WorkspaceError("not_found", "There is no such comment in this document.");
      throw new WorkspaceError("conflict", `The comment could not be changed: ${error.message}`);
    }
  }

  function attachmentInput(attachments: string[] | undefined) {
    if (attachments === undefined) return {};
    if (!comments.supportsCommentAttachments) throw new WorkspaceError("precondition_failed", "The installed comment service does not support attachments.");
    return { attachments };
  }

  const service: OfficeComments = {
    get supportsCommentAttachments() { return comments.supportsCommentAttachments === true; },
    get supportsCommentReactions() { return comments.supportsCommentReactions === true; },
    async react(context, file, thread, comment, emoji, active) {
      if (!comments.supportsCommentReactions || !comments.setCommentReaction) throw new WorkspaceError("precondition_failed", "The installed comment service does not support reactions.");
      return asked(() => comments.setCommentReaction!({ unitID: file, threadID: thread, replyID: comment, emoji, active }, as(context)));
    },
    async threads(context, file, thread, range) {
      // Reading the document asks whether the caller may read it, and for a protected one whether from here.
      const { snapshot, kind } = await collaboration.read(callerOf(context), file);
      const places = commentLocations(kind, snapshot).filter((entry) => thread === undefined || entry.thread.threadId === thread);
      const start = range?.cursor === undefined ? 0 : places.findIndex((entry) => entry.thread.threadId === range.cursor);
      if (start < 0) return [];
      const take = range?.take ?? places.length;
      const found: KeptThread[] = [];
      // An anchor can outlive its thread. Count only threads the service actually returned.
      for (let at = start; at < places.length && found.length < take;) {
        const page = places.slice(at, at + Math.min(PAGE, take - found.length));
        at += page.length;
        const { comments: kept, users } = await asked(() => comments.listComments({ unitID: file, threadIDs: page.map((entry) => entry.thread.threadId) }, as(context)));
        for (const { subUnitId, thread: placed } of page) {
          const replies = kept[placed.threadId]?.replies ?? [];
          if (!replies.length) continue;
          found.push({
            threadId: placed.threadId, resolved: kept[placed.threadId].solved === CommentSolvedStatus.Solved, place: placeOf(kind, snapshot, subUnitId, placed),
            comments: replies.map((reply: typeof replies[number] & CommentMediaFields) => ({
              commentId: reply.replyId, attachments: reply.attachments, reactions: reply.reactions,
              ...("replyToCommentId" in reply && typeof reply.replyToCommentId === "string" ? { replyToCommentId: reply.replyToCommentId } : {}),
              author: { id: reply.userId, name: users[reply.userId]?.name || reply.userId }, body: commentBody(reply.content), content: reply.content, createdAt: Number(reply.createTimestamp),
            })),
          });
        }
      }
      return found;
    },
    async start(context, file, place, body, attachments) {
      const caller = callerOf(context);
      const { snapshot, revision, kind } = await collaboration.read(caller, file);
      const { subUnitId, ref, range } = anchorOf(kind, snapshot, place);
      const thread = await asked(() => comments.addComment({ unitID: file, content: JSON.stringify(body), mentions: [], ...attachmentInput(attachments) }, as(context)));
      const { threadId, replies: [root] } = thread;
      try {
        // The SDK derives the same mark for programmatic and interactive comments.
        await collaboration.submit(caller, file, [{ id: AddCommentMutation.id, params: {
          unitId: file, subUnitId, ...(range ? { deriveDocumentCommentAnchor: true } : {}),
          comment: { id: root.replyId, threadId, ref, personId: context.actor.id, dT: getDT(), unitId: file, subUnitId, text: body, ...range },
        } }], revision);
      } catch (error) {
        // A thread without its place is seen by nobody: what was kept of it is taken back.
        await comments.deleteComment({ unitID: file, threadID: threadId }, { ...as(context), customData: { context, trusted: true } }).catch(() => undefined);
        throw error;
      }
      return { threadId, commentId: root.replyId };
    },
    async reply(context, file, thread, body, replyToCommentId, attachments) {
      if (replyToCommentId !== undefined && !("supportsReplyToCommentId" in comments && comments.supportsReplyToCommentId === true)) {
        throw new WorkspaceError("precondition_failed", "The installed comment service does not support replies to a specific comment.");
      }
      const request = { unitID: file, threadID: thread, content: JSON.stringify(body), mentions: [], ...attachmentInput(attachments), ...(replyToCommentId !== undefined ? { replyToCommentId } : {}) };
      const reply = await asked(() => comments.replyComment(request, as(context)));
      return { threadId: reply.threadId, commentId: reply.replyId };
    },
    edit: (context, file, thread, comment, body, attachments) => asked(() => comments.editComment({ unitID: file, threadID: thread, replyID: comment, content: JSON.stringify(body), mentions: [], ...attachmentInput(attachments) }, as(context))),
    async remove(context, file, thread, comment) {
      await asked(() => comments.deleteComment({ unitID: file, threadID: thread, ...(comment !== undefined ? { replyID: comment } : {}) }, as(context)));
      if (comment !== undefined && comment !== thread) return;
      // The thread's place goes too, as when an editor deletes it. One left behind names a thread nobody finds, and is skipped.
      const caller = callerOf(context);
      const { snapshot, revision, kind } = await collaboration.read(caller, file);
      const place = commentLocations(kind, snapshot).find((entry) => entry.thread.threadId === thread);
      if (place) await collaboration.submit(caller, file, [{ id: DeleteCommentMutation.id, params: { unitId: file, subUnitId: place.subUnitId, commentId: place.thread.id } }], revision).catch(() => undefined);
    },
  };
  return service;
}
