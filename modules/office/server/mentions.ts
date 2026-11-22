import type { CommentRecord, ICommentDatabaseAdapter, UniverCommentService } from "@univerjs-pro/collaboration-comment-service";
import type { ExecutionContext } from "@open-workspace/core/context";
import { FILE_RESOURCE } from "@open-workspace/core/files";
import type { MentionCreated } from "@open-workspace/core/people";
import type { Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";

/*
 * Mentions in the editors' comments (PE1; PEO-004, PEO-005, PEO-006). A comment's text is the Univer SDK's document
 * body as JSON, and a mention in it is a range of the text whose type is MENTION (6) and whose id is the person's. Text
 * that only looks like a mention, "@Bob" pasted from elsewhere, is no range and names nobody (PAT-06).
 *
 * Each person mentioned is told once (PEO-006): when a comment or a reply is made, one exchange.mention.created per
 * person; when one is edited, only for the people it did not mention before. Whether they can open the document is
 * said with it, so that someone who cannot is told only that they were mentioned (PEO-005); notifications (K3) take
 * it from there. The labels of mentions are written again from the people's names whenever comments are read, so a
 * renamed person reads right in every comment (PAT-05).
 */

/** The custom range type of a mention in the SDK's document body. */
const MENTION = 6;
type Range = { startIndex: number; endIndex: number; rangeId: string; rangeType: number };
type Body = { dataStream: string; customRanges?: Range[]; paragraphs?: { startIndex: number }[]; textRuns?: { st: number; ed: number }[]; sectionBreaks?: { startIndex: number }[] };

const parse = (content: string): Body | undefined => {
  try {
    const body = JSON.parse(content) as Body;
    return typeof body?.dataStream === "string" ? body : undefined;
  } catch { return undefined; }
};

/** The people a comment mentions, by id, in the order they first appear. */
export function mentionedIn(content: string): string[] {
  const ranges = parse(content)?.customRanges ?? [];
  return [...new Set(ranges.filter((range) => range.rangeType === MENTION && range.rangeId).sort((left, right) => left.startIndex - right.startIndex).map((range) => range.rangeId))];
}

/** A comment's text with each mention's label drawn from the person's name now; unchanged where nothing differs. */
export function relabelled(content: string, names: ReadonlyMap<string, string>): string {
  const body = parse(content);
  const mentions = (body?.customRanges ?? []).filter((range) => range.rangeType === MENTION && names.has(range.rangeId)).sort((left, right) => right.startIndex - left.startIndex);
  if (!body || !mentions.length) return content;
  let changed = false;
  for (const mention of mentions) {
    const label = `@${names.get(mention.rangeId)}`;
    const old = body.dataStream.slice(mention.startIndex, mention.endIndex + 1);
    if (old === label) continue;
    changed = true;
    const shift = label.length - old.length;
    const after = mention.endIndex + 1;
    const moved = (index: number) => index >= after ? index + shift : index;
    body.dataStream = body.dataStream.slice(0, mention.startIndex) + label + body.dataStream.slice(after);
    body.customRanges = body.customRanges?.map((range) => range === mention ? { ...range, endIndex: range.startIndex + label.length - 1 }
      : { ...range, startIndex: moved(range.startIndex), endIndex: moved(range.endIndex) });
    body.paragraphs = body.paragraphs?.map((paragraph) => ({ ...paragraph, startIndex: moved(paragraph.startIndex) }));
    body.sectionBreaks = body.sectionBreaks?.map((section) => ({ ...section, startIndex: moved(section.startIndex) }));
    body.textRuns = body.textRuns?.map((run) => ({ ...run, st: moved(run.st), ed: run.ed >= after ? run.ed + shift : run.ed }));
  }
  return changed ? JSON.stringify(body) : content;
}

/** The comment store, with the labels of mentions drawn from the people's names as comments are read (PAT-05). */
export function labelledComments(database: ICommentDatabaseAdapter, memberships: Memberships | undefined): ICommentDatabaseAdapter {
  if (!memberships) return database;
  const relabel = async (records: readonly CommentRecord[], customData: Record<string, unknown>) => {
    const context = customData.context as ExecutionContext | undefined;
    const ids = [...new Set(records.flatMap((record) => mentionedIn(record.content)))];
    if (!context || !ids.length) return records;
    const names = new Map((await memberships.people(context.workspace, ids)).map((person) => [person.id, person.name]));
    return records.map((record) => ({ ...record, content: relabelled(record.content, names) }));
  };
  return {
    createRoot: (input, context) => database.createRoot(input, context),
    createReply: (input, context) => database.createReply(input, context),
    async getComment(input, context) {
      const record = await database.getComment(input, context);
      return record ? (await relabel([record], context.customData))[0] : record;
    },
    async listThreads(input, context) { return relabel(await database.listThreads(input, context), context.customData); },
    editComment: (input, context) => database.editComment(input, context),
    setThreadSolved: (input, context) => database.setThreadSolved(input, context),
    deleteComment: (input, context) => database.deleteComment(input, context),
    dispose: () => database.dispose(),
  };
}

export const MENTION_EVENT = "exchange.mention.created";

/**
 * Publishes a mention event for each person a comment newly mentions, once it is kept. Mentioning oneself tells
 * nobody.
 */
export function announceMentions(options: {
  comments: UniverCommentService; database: ICommentDatabaseAdapter; events: Events | undefined; documents: Documents | undefined; memberships: Memberships | undefined;
  log(error: unknown): void;
}) {
  const { comments, database, events, documents, memberships } = options;
  if (!events) return;
  // What an edited comment mentioned before, read as the edit comes in and used once it is kept.
  const before = new Map<string, string[]>();
  const key = (unit: string, thread: string, reply: string) => `${unit}\u0000${thread}\u0000${reply}`;
  comments.use("editComment", async (context, next) => {
    const { unitID, threadID, replyID } = context.request;
    const record = await database.getComment({ unitID, threadID, replyID }, context).catch(() => null);
    before.set(key(unitID, threadID, replyID), record ? mentionedIn(record.content) : []);
    try { await next(); } finally { setTimeout(() => before.delete(key(unitID, threadID, replyID)), 60_000).unref(); }
  });
  comments.on("commentCommitted", async ({ request, update, customData }) => {
    if (!("content" in request)) return;
    const context = customData.context as ExecutionContext | undefined;
    if (!context) return;
    const reply = update.replyId ?? ("replyID" in request ? request.replyID : undefined) ?? update.threadId;
    const earlier = "replyID" in request ? before.get(key(request.unitID, request.threadID, request.replyID)) ?? [] : [];
    const fresh = mentionedIn(request.content).filter((id) => !earlier.includes(id) && id !== context.actor.id);
    if (!fresh.length) return;
    const roles = await memberships?.roles?.(context.workspace, fresh) ?? new Map();
    for (const id of fresh) {
      const role = roles.get(id);
      // Someone who is no member of the organization can open nothing of it.
      const readable = Boolean(role && documents) && await documents!.allowed({
        workspace: context.workspace, user: id,
        context: { workspace: context.workspace, role, actor: { id, name: id, kind: "person" }, scopes: ["read"], channel: context.channel, requestId: context.requestId },
      }, request.unitID, "read").catch(() => false);
      const data: MentionCreated = {
        mention: { kind: "person", id, resource: { workspace: context.workspace, type: FILE_RESOURCE, id: request.unitID }, anchor: { kind: "comment", id: reply } },
        author: { id: context.actor.id, kind: context.actor.kind === "agent" ? "agent" : context.actor.kind === "system" ? "system" : "person" },
        readable,
      };
      await events.publish(context, MENTION_EVENT, data, { subject: id }).catch(options.log);
    }
  });
}
