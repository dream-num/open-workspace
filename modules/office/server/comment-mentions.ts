import { createHash, randomUUID } from "node:crypto";
import { CustomRangeType, type IDocumentBody } from "@univerjs/core";
import type { CommentRecord, ICommentDatabaseAdapter } from "@univerjs-pro/collaboration-comment-service";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import type { MentionCreated, MentionRemoved } from "@open-workspace/core/mention";
import { OFFICE_MENTION_PICKED_IN, OFFICE_MENTION_WITHOUT_NOTIFYING, isOfficeMentionId, type OfficeMentionAnchor } from "@open-workspace/core/office-mention";
import type { Tasks } from "@open-workspace/server-core/tasks";
import { authorOf, findable, mentionRefOf, officeMentionEvents, shownName, type MentionTelling } from "./mentions.ts";

/*
 * Mentions in comments, read on the server (MN3; decision 0094, points 5 and 6). In a comment a mention is the SDK's own
 * `MENTION` range, the person's id as its `rangeId`, in the comment's text. Comments are kept beside the document and
 * send no changeset, so this stands where each is written: around the SDK's comment store. It compares whom a comment
 * names before and after the write, and publishes `office.mention.created` and `office.mention.removed` for what changed,
 * under the rules of the text (mentions.ts): a person is told only of a mention newly picked for them, once, when the
 * organization's delay ends, if they may read the document then.
 *
 * The people are read from the comment's text. The list of mentions the SDK sends beside it is not looked at: 1.6.0
 * leaves it empty, and a page must not have someone told by saying so.
 *
 * A mention here is the comment and the person: one telling however often the comment names them.
 */

/** Whom a comment names. */
export interface CommentMention {
  person: string;
  /** The text it shows, "@" and the name as it was written. */
  label: string;
  /** Its author chose to tell nobody. */
  withoutNotifying?: true;
  /** It is a mention picked here, which tells its person; a pasted one carries the unit it was picked in, or none. */
  tells: boolean;
}

/** A comment's text as the SDK keeps it: a document's body in JSON, or plain words from an import. */
export function commentBody(content: string): IDocumentBody {
  try {
    const value = JSON.parse(content) as { dataStream?: unknown; body?: { dataStream?: unknown } } | null;
    if (value && typeof value === "object") {
      if (typeof value.dataStream === "string") return value as unknown as IDocumentBody;
      if (typeof value.body?.dataStream === "string") return value.body as unknown as IDocumentBody;
    }
  } catch { /* Plain words. */ }
  return { dataStream: content };
}

/** The `MENTION` ranges of a comment that name a person, in the order of the text. */
export const commentMentionRanges = (body: IDocumentBody) => (Array.isArray(body.customRanges) ? body.customRanges : [])
  .filter((range) => range?.rangeType === CustomRangeType.MENTION && isOfficeMentionId(range.rangeId, 256) && Number.isSafeInteger(range.startIndex) && Number.isSafeInteger(range.endIndex) && range.endIndex >= range.startIndex)
  .sort((left, right) => left.startIndex - right.startIndex);

/**
 * Whom a comment of the document names, each once. A range that does not say where it was picked is a program's, which
 * is an author picking the person: the page says it of every mention it sends (client/comment-mentions.ts).
 */
export function commentMentions(unit: string, content: string | undefined): Map<string, CommentMention> {
  const found = new Map<string, CommentMention>();
  if (!content) return found;
  const body = commentBody(content);
  for (const range of commentMentionRanges(body)) {
    const properties = range.properties as Record<string, unknown> | undefined;
    const quiet = properties?.[OFFICE_MENTION_WITHOUT_NOTIFYING] === true;
    const pickedIn = properties?.[OFFICE_MENTION_PICKED_IN];
    const tells = !quiet && (pickedIn === undefined || pickedIn === unit);
    const before = found.get(range.rangeId);
    if (before && (before.tells || !tells)) continue;
    found.set(range.rangeId, {
      person: range.rangeId, label: shownName(body.dataStream, range.startIndex, range.endIndex), tells,
      ...(quiet ? { withoutNotifying: true as const } : {}),
    });
  }
  return found;
}

/** A mention in a comment as `MentionRef` anchors it: the comment, in its document. */
export const commentMentionAnchor = (unit: string, comment: string): OfficeMentionAnchor => ({ place: "comment", unit, mentionId: comment });

/** A write: the comments it touches, whom each told before it, and whom it newly names. */
interface Intent {
  /** This write's own id, so that its events are published once, however often they are tried. */
  write: string;
  file: string;
  thread: string;
  replyTo?: string;
  isCreate?: boolean;
  comments: { id: string; told: string[]; names: string[] }[];
  actor: Pick<ExecutionContext, "workspace" | "actor" | "channel" | "requestId" | "correlationId" | "causationId">;
}

export interface CommentMentionsTelling extends MentionTelling {
  tasks: Tasks;
  reply?(context: ExecutionContext, file: string, comment: string, recipient: string): Promise<void>;
  /** Called when a new comment or reply is created so users subscribed to all comments on the file are notified. */
  created?(context: ExecutionContext, file: string, comment: string, exclude: ReadonlySet<string>): Promise<void>;
  /** Whether the unit is a document of the organization, and not one the SDK made for itself. */
  isFile(workspace: string, unit: string): Promise<boolean>;
  log(error: unknown): void;
}

const KIND = "office.comment.mention.deliver";
const digest = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/**
 * The SDK's comment store with its writes watched. `tell` starts the telling once the server has events and tasks; until
 * then, and for what the server itself writes, the store is as it was.
 *
 * A durable task is queued before a write that may change whom a comment names, and taken back once the events are
 * published. If the server stops between the two the task publishes them: it reads the comments as they are then.
 */
export function watchCommentMentions(store: ICommentDatabaseAdapter) {
  let telling: CommentMentionsTelling | undefined;

  /** The comments of one thread as they are kept now. */
  async function threadOf(file: string, thread: string): Promise<readonly CommentRecord[]> {
    const request = { unitID: file, threadIDs: [thread] };
    return (await store.listThreads(request, { userID: "workspace", customData: { trusted: true }, request })).filter((row) => row.threadID === thread);
  }

  async function publish({ events, memberships, capabilities, reply, created: onCreated }: CommentMentionsTelling, { write, file, thread, comments, actor, replyTo, isCreate }: Intent) {
    const now = new Map((await threadOf(file, thread)).map((row) => [row.replyID, row]));
    const context: ExecutionContext = { ...actor, scopes: [] };
    const ref = (person: string, comment: string) => mentionRefOf(actor.workspace, file, { person, label: "", anchor: commentMentionAnchor(file, comment) });
    const created: { person: string; comment: string }[] = [];
    for (const { id: comment, told, names } of comments) {
      const row = now.get(comment);
      const named = commentMentions(file, row?.content);
      // Naming the same author explicitly (including a silent mention) takes precedence over a reply alert.
      const recipient = replyTo && now.get(replyTo)?.authorUserID;
      const notifiedElsewhere = new Set<string>(named.keys());
      if (recipient && row?.authorUserID === actor.actor.id && recipient !== actor.actor.id && !named.has(recipient)) {
        await reply?.(context, file, comment, recipient);
        notifiedElsewhere.add(recipient);
      }
      if (isCreate && row?.authorUserID === actor.actor.id) {
        await onCreated?.(context, file, comment, notifiedElsewhere);
      }
      for (const person of told) {
        if (named.has(person)) continue;
        const data: MentionRemoved = { mention: ref(person, comment), reason: row ? "removed" : "deleted" };
        await events.publish(context, officeMentionEvents.removed.type, data, { subject: file, id: digest([write, "removed", comment, person]) });
      }
      // Only whom this write named, where its comment is the writer's own and still names them: the thread is read as it
      // is now, and may have been written again by others since.
      if (row?.authorUserID === actor.actor.id) for (const person of names) if (named.get(person)?.tells) created.push({ person, comment });
    }
    // Only people the comment's author may find in the directory; whether they may read the document is asked when the delay ends.
    const known = await findable({ memberships, capabilities }, actor, [...new Set(created.map((entry) => entry.person))]);
    for (const { person, comment } of created) {
      if (!known.has(person)) continue;
      const data: MentionCreated = { mention: ref(person, comment), author: authorOf(actor.actor), readable: true };
      await events.publish(context, officeMentionEvents.created.type, data, { subject: file, id: digest([write, "created", comment, person]) });
    }
  }

  /**
   * Runs a write and tells what it changed. `touched` are the comments it writes or takes away; those that name nobody
   * before and after, the commonest case, cost one look at their text.
   */
  async function told<Result>(context: { customData: Readonly<Record<string, unknown>> }, at: { unitID: string; threadID: string }, touched: readonly { id: string; before?: string }[], after: string | undefined,
    write: () => Promise<Result>, done: (result: Result) => boolean, replyTo?: string, isCreate = false): Promise<Result> {
    const caller = context.customData.context as ExecutionContext | undefined;
    const { unitID: file, threadID: thread } = at;
    // A comment whose id is not well formed is no place of a mention, and does not keep the others of its thread from being told of.
    const whoIsTold = (content: string | undefined) => [...commentMentions(file, content).values()].filter((mention) => mention.tells).map((mention) => mention.person);
    const comments = touched.filter(({ id }) => isOfficeMentionId(id)).map(({ id, before }) => {
      const told = whoIsTold(before);
      return { id, told, names: whoIsTold(after).filter((person) => !told.includes(person)) };
    });
    const tell = telling;
    const notifySubscribers = isCreate && Boolean(tell?.created);
    if (!tell || !caller || !comments.length || !isOfficeMentionId(thread) || !(notifySubscribers || replyTo || comments.some((comment) => comment.told.length) || commentMentions(file, after).size)
      || !tell.events.definitions().some((event) => event.type === officeMentionEvents.created.type) || !await tell.isFile(caller.workspace, file)) return write();
    const { workspace, actor, channel, requestId, correlationId, causationId } = caller;
    const intent: Intent = { write: randomUUID(), file, thread, comments, replyTo, ...(isCreate ? { isCreate: true } : {}), actor: { workspace, actor, channel, requestId, correlationId, causationId } };
    // By then the write was kept or never will be: the SDK's store answers within one request.
    const task = await tell.tasks.enqueue(KIND, intent, { workspace, actor: SYSTEM_ACTOR, channel: "automation", scopes: [], requestId }, { runAfter: Date.now() + 60_000 });
    // When it throws, the task stays and reads what was kept after all.
    const result = await write();
    try {
      if (done(result)) await publish(tell, intent);
      await tell.tasks.cancel(task.id);
    } catch (error) {
      // The comment is kept. Its telling is tried again by the task.
      tell.log(error);
    }
    return result;
  }

  const watched: ICommentDatabaseAdapter = {
    setCommentReaction: (input, context) => store.setCommentReaction(input, context),
    createRoot: (input, context) => told(context, input, [{ id: input.threadID }], input.content, () => store.createRoot(input, context), (result) => result.status === "created", undefined, true),
    createReply: (input, context) => told(context, input, [{ id: input.replyID }], input.content, () => store.createReply(input, context), (result) => result.status === "created", input.replyToCommentID ?? input.threadID, true),
    async editComment(input, context) {
      const before = await store.getComment(input, context);
      return told(context, input, [{ id: input.replyID, before: before?.content }], input.content, () => store.editComment(input, context), (result) => result.status === "edited");
    },
    async deleteComment(input, context) {
      const rows = (await threadOf(input.unitID, input.threadID)).filter((row) => input.replyID === undefined || input.replyID === input.threadID || row.replyID === input.replyID);
      return told(context, input, rows.map((row) => ({ id: row.replyID, before: row.content })), undefined, () => store.deleteComment(input, context), (result) => result.status === "deleted");
    },
    getComment: (input, context) => store.getComment(input, context),
    listThreads: (input, context) => store.listThreads(input, context),
    setThreadSolved: (input, context) => store.setThreadSolved(input, context),
    dispose: () => store.dispose(),
  };

  return {
    store: watched,
    tell(options: CommentMentionsTelling) {
      telling = options;
      options.tasks.define({
        kind: KIND, queue: "events", maxAttempts: 100, description: "Publishes whom a comment newly mentions, or no longer does, when the server stopped before it could.",
        run: (intent: Intent) => publish(options, intent),
      });
    },
  };
}
