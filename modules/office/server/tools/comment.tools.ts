import { createHash } from "node:crypto";
import type { JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { fileRef } from "@open-workspace/core/files";
import { WorkspaceError } from "@open-workspace/core/errors";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { commentMentionRanges, commentMentions } from "../comment-mentions.ts";
import type { CommentReaction, CommentPlace, KeptComment, KeptThread, OfficeComments } from "../comments.ts";
import { readComment, writeComment, type CommentMentionToWrite } from "./comment-text.ts";
import { capability, command, id, query, ToolInputError } from "./define.ts";
import type { ToolKit } from "./kit.ts";
import { mentionable, type MentionableOptions } from "./mentionable.ts";

/*
 * Comments for programs (MN3; decision 0094, points 1 and 5): the threads of every document of the editors, read,
 * started, answered, edited and deleted, with the people they mention, as the comment panel does. Commenting is the right
 * asked, never editing. They open no document in the headless queue: its tasks ask for editing and may run twice.
 */

const KINDS = ["doc", "smartdoc", "sheet", "slide", "base", "board"];
const TEXT_MAX = 10_000;

interface MentionInput { person: string; replace?: string; withoutNotifying?: boolean }
interface Written { text?: string; mentions?: MentionInput[]; attachments?: string[] }
type AttachmentCard = { state: "available"; id: string; name: string; kind: string; mimeType?: string } | { state: "restricted" };
interface Listed {
  commentId: string; replyToCommentId?: string; author: { id: string; name: string }; text: string; createdAt: number;
  attachments: AttachmentCard[]; reactions: readonly CommentReaction[];
  mentions: { person: { id: string; name: string }; withoutNotifying?: true }[];
}

const text: JsonSchema = { type: "string", maxLength: TEXT_MAX, pattern: "^[^\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f]*$", description: "The comment's words; a line break starts a new paragraph. A name written here mentions nobody: give `mentions`." };
const mentions: JsonSchema = {
  type: "array", maxItems: 50, description: "The people the comment mentions. Each is told once, after the organization's delay.",
  items: {
    type: "object", required: ["person"], additionalProperties: false,
    properties: {
      person: { type: "string", minLength: 1, maxLength: 200, description: "The person's directory id, from organization.people.search." },
      replace: { type: "string", minLength: 1, maxLength: 500, description: "Words of the text the mention takes the place of, their first occurrence. Left out, it goes at the end." },
      withoutNotifying: { type: "boolean", description: "Mention the person and tell them nothing, now or later." },
    },
  },
};
const threadId: JsonSchema = { type: "string", minLength: 1, maxLength: 200, description: "The thread's id, as office.comment.list gives it." };
const commentId: JsonSchema = { type: "string", minLength: 1, maxLength: 200, description: "The comment's id, as office.comment.list gives it." };
const replyToCommentId: JsonSchema = { ...commentId, description: "The id of the comment this reply answers within the same thread. Omit it for an ordinary thread reply." };
const attachments: JsonSchema = {
  type: "array", maxItems: 20, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 200 },
  description: "Ordered Drive file IDs the caller can read. Each reader opens them with their own Drive access.",
};
const attachmentCard: JsonSchema = { type: "object", required: ["state"], properties: {
  state: { type: "string", enum: ["available", "restricted"] }, id, name: { type: "string" }, kind: { type: "string" }, mimeType: { type: "string" },
} };
const reactions: JsonSchema = { type: "array", items: { type: "object", required: ["emoji", "count", "mine"], properties: {
  emoji: { type: "string" }, count: { type: "integer", minimum: 1 }, mine: { type: "boolean" },
} } };
const person: JsonSchema = { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } } };
const place = {
  quote: { type: "string", minLength: 1, maxLength: 1000, pattern: "^[^\\u0000-\\u001f]*$", description: "In a doc or a smart doc: the words of the body it is about, exactly as they are there and inside one paragraph; their first occurrence." },
  sheetId: { type: "string", minLength: 1, description: "In a spreadsheet: the worksheet's id, as office.range.list gives it. Left out, it is the first sheet." },
  cell: { type: "string", pattern: "^[A-Z]{1,3}[1-9][0-9]{0,6}$", description: "In a spreadsheet: the cell, such as B2." },
  pageId: { type: "string", minLength: 1, description: "In a presentation: the slide's id, as office.slide.read gives it. In a board: the page's, the first when left out." },
  elementId: { type: "string", minLength: 1, description: "In a presentation or a board: the element's id." },
  tableId: { type: "string", minLength: 1, description: "In a smart table: the table's id, the first when left out." },
  recordId: { type: "string", minLength: 1, description: "In a smart table: the record's id." },
} satisfies Record<keyof CommentPlace, JsonSchema>;
const comment: JsonSchema = {
  type: "object", required: ["commentId", "author", "text", "createdAt", "mentions", "attachments", "reactions"],
  properties: {
    attachments: { type: "array", items: attachmentCard }, reactions,
    commentId: { type: "string" }, replyToCommentId, author: person, text: { type: "string" }, createdAt: { type: "number", description: "When it was written, in milliseconds." },
    mentions: { type: "array", items: { type: "object", required: ["person"], properties: { person, withoutNotifying: { type: "boolean", description: "Set when its author chose to tell nobody of it." } } } },
  },
};
const made: JsonSchema = { type: "object", required: ["id", "threadId", "commentId", "comment"], properties: { id: { type: "string" }, threadId: { type: "string" }, commentId: { type: "string" }, comment } };
/** Commenting on a file is posting to it. Nothing here declares an edit or a deletion of the file: a grant of those is another thing. */
const acts = [{ act: "post", resource: "drive.file", target: "id", reaches: ["people" as const] }];
const TELLING = "Each person named in `mentions` is told once, after the organization's delay; notifications.mention.undo takes the telling back before. A person who cannot read the document is refused with the reason person_cannot_read and nothing is written: give them access first with drive.access.grant, or mention them with withoutNotifying.";

export interface CommentToolsOptions extends MentionableOptions {
  kit: Pick<ToolKit, "fileOf">;
  documents: Pick<Documents, "find">;
  comments: OfficeComments;
}

export function commentTools({ kit, comments, documents, authorization, names, findable }: CommentToolsOptions): Capability[] {
  const named = mentionable({ authorization, names, findable });

  async function listed(context: ExecutionContext, file: string, kept: readonly KeptComment[]): Promise<Listed[]> {
    const mentioned = kept.map((each) => [...commentMentions(file, each.content).values()]);
    const now = await names(context, mentioned.flat().map((mention) => mention.person));
    const cards = new Map<string, AttachmentCard>();
    for (const id of new Set(kept.flatMap((item) => item.attachments ?? []))) {
      const file = await documents.find(callerOf(context), id);
      cards.set(id, file && file.kind !== "folder"
        ? { state: "available", id: file.id, name: file.name, kind: file.kind, ...(file.mediaType ? { mimeType: file.mediaType } : {}) }
        : { state: "restricted" });
    }
    return kept.map((each, index) => ({
      attachments: (each.attachments ?? []).map((id) => cards.get(id)!), reactions: each.reactions ?? [],
      commentId: each.commentId, ...(each.replyToCommentId !== undefined ? { replyToCommentId: each.replyToCommentId } : {}), author: each.author, text: readComment(each.body, now), createdAt: each.createdAt,
      mentions: mentioned[index].map((mention) => ({
        person: { id: mention.person, name: now.get(mention.person) ?? mention.label.replace(/^@/, "") }, ...(mention.withoutNotifying ? { withoutNotifying: true as const } : {}),
      })),
    }));
  }
  async function threadOf(context: ExecutionContext, file: string, thread: string): Promise<KeptThread> {
    const [found] = await comments.threads(context, file, thread);
    if (!found) throw new WorkspaceError("not_found", "There is no such comment thread in this document.", { hint: "Read the threads with `office.comment.list`.", hintCapabilities: ["office.comment.list"] });
    return found;
  }
  async function bodyOf(context: ExecutionContext, file: string, input: Written, before?: KeptComment) {
    const was = new Map(before ? [...commentMentions(file, before.content).values()].map((mention) => [mention.person, mention.label.replace(/^@/, "")]) : []);
    const kept = new Map(before ? commentMentionRanges(before.body).map((range) => [range.rangeId, range.properties]) : []);
    const now = await names(context, [...was.keys()]);
    const write: CommentMentionToWrite[] = [];
    for (const mention of input.mentions ?? []) {
      const label = was.get(mention.person);
      // Someone the comment names already is neither told again nor refused for having left or lost access since.
      if (label !== undefined) write.push({ ...mention, name: now.get(mention.person) ?? label, ...(mention.withoutNotifying ? {} : { kept: kept.get(mention.person) }) });
      else write.push({ ...mention, name: (await named(context, file, mention.person, mention.withoutNotifying)).name });
    }
    return writeComment(file, input.text ?? "", write, Boolean((input.attachments ?? before?.attachments)?.length));
  }
  async function answer(context: ExecutionContext, file: string, thread: string, written: string) {
    const kept = (await threadOf(context, file, thread)).comments.find((each) => each.commentId === written);
    if (!kept) throw new WorkspaceError("not_found", "The comment was deleted meanwhile.");
    const [shown] = await listed(context, file, [kept]);
    return { id: file, threadId: thread, commentId: written, comment: shown };
  }
  /** What a comment in someone's name says and whom it tells, for its confirmation (AGP-031, WSA-061). */
  const speaking = (tool: Capability): Capability => ({
    ...tool,
    async confirmation(given, context) {
      const input = given as unknown as Written & { id: string; threadId?: string; commentId?: string; replyToCommentId?: string } & CommentPlace;
      const told = (input.mentions ?? []).filter((mention) => !mention.withoutNotifying).map((mention) => mention.person);
      const now = await names(context, told);
      return {
        shown: { ...(told.length ? { recipients: told.map((each) => now.get(each) ?? each) } : {}), ...(input.attachments?.length ? { attachments: input.attachments.map((id) => ({ id })) } : {}) },
        bound: {
          file: input.id, thread: input.threadId ?? null, comment: input.commentId ?? null, place: Object.keys(place).map((name) => input[name as keyof CommentPlace] ?? null),
          ...(input.replyToCommentId !== undefined ? { replyToCommentId: input.replyToCommentId } : {}),
          ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
          mentions: input.mentions ?? [], text: createHash("sha256").update(input.text ?? "").digest("hex"),
        },
      };
    },
  });

  return [
    capability<{ id: string; threadId?: string; commentId?: string; cursor?: string; limit?: number }>({
      ...query, id: "office.comment.list",
      acts: [{ act: "read", resource: "drive.file", target: "id" }],
      description: "Lists the comment threads of a doc, a smart doc, a spreadsheet, a presentation, a smart table or a board, resolved ones included: where each stands (the words of a document, the sheet and cell, the slide or board element, the table's record), and its comments in order, the one that started it first, each with its author, its words and the people it mentions, by the names they have now. Whoever reads the document reads its comments. Threads whose place is gone or hidden are left out.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: {
        id, commentId, threadId: { ...threadId, description: "Only this thread." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "How many threads to answer with, 50 when left out." }, cursor: { type: "string", maxLength: 200, description: "Where the previous answer said to go on." },
      } },
      output: { type: "object", required: ["id", "threads", "supportsCommentAttachments", "supportsCommentReactions"], properties: {
        canComment: { type: "boolean", description: "For a comment lookup, whether this reader can reply or resolve its thread." },
        supportsCommentAttachments: { type: "boolean" }, supportsCommentReactions: { type: "boolean" },
        id: { type: "string" }, cursor: { type: "string", description: "Give it back for the threads after these; absent at the end." },
        threads: { type: "array", items: { type: "object", required: ["threadId", "resolved", "place", "comments"], properties: {
          threadId: { type: "string" }, resolved: { type: "boolean" }, place: { type: "object", properties: Object.fromEntries(Object.keys(place).map((name) => [name, { type: "string" }])) }, comments: { type: "array", items: comment },
        } } },
      } },
    }, async (input, context) => {
      const file = await kit.fileOf(context, input.id, ...KINDS);
      const limit = input.limit ?? 50;
      if (input.commentId && (input.cursor || input.threadId)) throw new ToolInputError("Use a comment id without a cursor or thread id.");
      const threads = input.threadId !== undefined
        ? [await threadOf(context, file.id, input.threadId)]
        : await comments.threads(context, file.id, undefined, { cursor: input.cursor, take: input.commentId ? 1 : limit + 1, commentId: input.commentId });
      if (input.cursor !== undefined && threads[0]?.threadId !== input.cursor) throw new ToolInputError("The cursor's thread is gone. Read the comments again from the start.");
      const page = threads.slice(0, limit);
      const shown = await listed(context, file.id, page.flatMap((thread) => thread.comments));
      const next = threads[limit]?.threadId;
      const canComment = input.commentId ? await authorization()?.check(context, fileRef(context.workspace, file.id), "comment").then(() => true, () => false) : undefined;
      return {
        ...(canComment !== undefined && { canComment }),
        id: file.id, supportsCommentAttachments: comments.supportsCommentAttachments, supportsCommentReactions: comments.supportsCommentReactions, ...(next ? { cursor: next } : {}),
        threads: page.map((thread) => ({ threadId: thread.threadId, resolved: thread.resolved, place: thread.place, comments: shown.splice(0, thread.comments.length) })),
      };
    }),
    speaking(capability<{ id: string } & CommentPlace & Written>({
      ...command, id: "office.comment.add", idempotent: false, acts,
      description: `Starts a comment thread in a doc, a smart doc, a spreadsheet, a presentation, a smart table or a board, as its caller; commenting access is enough. Say where by the document's kind: \`quote\` for the words of a document, \`cell\` for a spreadsheet, \`pageId\` and \`elementId\` for a slide, \`elementId\` for a board, \`recordId\` for a smart table. ${TELLING}`,
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id, ...place, text, mentions, attachments } },
      output: made,
    }, async (input, context) => {
      const file = await kit.fileOf(context, input.id, ...KINDS);
      const at = Object.fromEntries(Object.keys(place).flatMap((name) => input[name as keyof CommentPlace] !== undefined ? [[name, input[name as keyof CommentPlace]]] : [])) as CommentPlace;
      const body = await bodyOf(context, file.id, input);
      const started = await comments.start(context, file.id, at, body, input.attachments);
      return answer(context, file.id, started.threadId, started.commentId);
    })),
    speaking(capability<{ id: string; threadId: string; replyToCommentId?: string } & Written>({
      ...command, id: "office.comment.reply", idempotent: false, acts,
      description: `Answers in a comment thread of a document of the editors, as its caller; commenting access is enough. ${TELLING}`,
      input: { type: "object", required: ["id", "threadId"], additionalProperties: false, properties: { id, threadId, replyToCommentId, text, mentions, attachments } },
      output: made,
    }, async (input, context) => {
      const file = await kit.fileOf(context, input.id, ...KINDS);
      const thread = await threadOf(context, file.id, input.threadId);
      if (input.replyToCommentId !== undefined && !thread.comments.some((comment) => comment.commentId === input.replyToCommentId)) {
        throw new WorkspaceError("not_found", "The comment to reply to no longer exists in this thread.");
      }
      const written = await comments.reply(context, file.id, input.threadId, await bodyOf(context, file.id, input), input.replyToCommentId, input.attachments);
      return answer(context, file.id, written.threadId, written.commentId);
    })),
    speaking(capability<{ id: string; threadId: string; commentId: string } & Written>({
      ...command, id: "office.comment.edit", idempotent: true, acts,
      description: `Replaces the words of a comment the caller wrote. Give its mentions again: one left out is taken out, and its person is not told when they were not told yet; someone the comment named already is not told again. ${TELLING}`,
      input: { type: "object", required: ["id", "threadId", "commentId", "text"], additionalProperties: false, properties: { id, threadId, commentId, text, mentions, attachments } },
      output: made,
    }, async (input, context) => {
      const file = await kit.fileOf(context, input.id, ...KINDS);
      const before = (await threadOf(context, file.id, input.threadId)).comments.find((each) => each.commentId === input.commentId);
      if (!before) throw new WorkspaceError("not_found", "There is no such comment in this thread.");
      await comments.edit(context, file.id, input.threadId, input.commentId, await bodyOf(context, file.id, input, before), input.attachments);
      return answer(context, file.id, input.threadId, input.commentId);
    })),
    capability<{ id: string; threadId: string }>({
      ...command, id: "office.comment.resolve", idempotent: true, acts,
      description: "Resolves a visible discussion by file and thread id with the comment editor's permissions and returns its resolved state.",
      input: { type: "object", required: ["id", "threadId"], additionalProperties: false, properties: { id, threadId } },
      output: { type: "object", required: ["resolved"], properties: { resolved: { type: "boolean" } } },
    }, async (input, context) => {
      const file = await kit.fileOf(context, input.id, ...KINDS);
      const thread = await threadOf(context, file.id, input.threadId);
      if (!thread.resolved) await comments.resolve(context, file.id, input.threadId);
      return { resolved: true };
    }),
    capability<{ id: string; threadId: string; commentId: string; emoji: string; active: boolean }>({
      ...command, id: "office.comment.reaction.set", idempotent: true, acts,
      description: "Adds or removes the caller's emoji reaction on one comment. Repeating the same request keeps the same count.",
      input: { type: "object", required: ["id", "threadId", "commentId", "emoji", "active"], additionalProperties: false, properties: {
        id, threadId, commentId, emoji: { type: "string", minLength: 1, maxLength: 64 }, active: { type: "boolean" },
      } },
      output: { type: "object", required: ["reactions"], properties: { reactions } },
    }, async (input, context) => {
      const file = await kit.fileOf(context, input.id, ...KINDS);
      const thread = await threadOf(context, file.id, input.threadId);
      if (!thread.comments.some((entry) => entry.commentId === input.commentId)) throw new WorkspaceError("not_found", "There is no such comment in this thread.");
      return { reactions: await comments.react(context, file.id, input.threadId, input.commentId, input.emoji, input.active) };
    }),
    capability<{ id: string; threadId: string; commentId?: string }>({
      ...command, id: "office.comment.delete", effect: "destructive", idempotent: true, acts,
      description: "Deletes a comment the caller wrote, or the whole thread when `commentId` is left out or names the comment that started it. Someone who manages the document may delete anyone's. A person it mentions who was not told yet is not told.",
      input: { type: "object", required: ["id", "threadId"], additionalProperties: false, properties: { id, threadId, commentId: { ...commentId, description: "One comment of the thread. Left out, the whole thread is deleted." } } },
      output: { type: "object", required: ["id", "threadId"], properties: { id: { type: "string" }, threadId: { type: "string" }, commentId: { type: "string" } } },
    }, async (input, context) => {
      const file = await kit.fileOf(context, input.id, ...KINDS);
      const thread = await threadOf(context, file.id, input.threadId);
      if (input.commentId !== undefined && !thread.comments.some((each) => each.commentId === input.commentId)) throw new WorkspaceError("not_found", "There is no such comment in this thread.");
      await comments.remove(context, file.id, input.threadId, input.commentId);
      return { id: file.id, threadId: input.threadId, ...(input.commentId !== undefined ? { commentId: input.commentId } : {}) };
    }),
  ];
}
