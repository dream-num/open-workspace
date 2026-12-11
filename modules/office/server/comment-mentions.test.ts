import assert from "node:assert/strict";
import { test } from "node:test";
import type { CommentRecord, ICommentDatabaseAdapter } from "@univerjs-pro/collaboration-comment-service";
import type { ExecutionContext } from "@open-workspace/core/context";
import { commentMentions, watchCommentMentions, type CommentMentionsTelling } from "./comment-mentions.ts";
import { officeMentionEvents } from "./mentions.ts";

/** A comment as the page keeps it: text with people mentioned in it. */
function comment(...parts: (string | { person: string; pickedIn?: string; withoutNotifying?: true })[]) {
  let dataStream = "";
  const customRanges: object[] = [];
  for (const part of parts) {
    if (typeof part === "string") { dataStream += part; continue; }
    const label = `@${part.person}`;
    const { person, ...properties } = part;
    customRanges.push({ rangeType: 6, rangeId: person, startIndex: dataStream.length, endIndex: dataStream.length + label.length - 1, wholeEntity: true, properties });
    dataStream += label;
  }
  return JSON.stringify({ dataStream: `${dataStream}\r\n`, customRanges });
}
const picked = (person: string) => ({ person, pickedIn: "file" });

test("whom a comment names is read from its MENTION ranges, each person once; one picked elsewhere or made without notifying tells nobody", () => {
  const found = commentMentions("file", comment("Ask ", picked("bob"), ", ", { person: "carol", pickedIn: "other" }, ", ", { person: "dan", pickedIn: "file", withoutNotifying: true }, ", ", { person: "eve" }, " and ", picked("bob")));
  assert.deepEqual([...found.values()], [
    { person: "bob", label: "@bob", tells: true }, { person: "carol", label: "@carol", tells: false },
    { person: "dan", label: "@dan", tells: false, withoutNotifying: true }, { person: "eve", label: "@eve", tells: true },
  ]);
  // A pasted mention beside a picked one of the same person: the pick tells.
  assert.equal(commentMentions("file", comment({ person: "bob", pickedIn: "" }, picked("bob"))).get("bob")!.tells, true);
  // Words, broken content and ranges without a person or a place name nobody.
  for (const content of ["@bob, please", "{", "null", "[]", JSON.stringify({ dataStream: "@bob\r\n", customRanges: {} }),
    JSON.stringify({ dataStream: "@bob\r\n", customRanges: [null, { rangeType: 6, rangeId: "", startIndex: 0, endIndex: 3 }, { rangeType: 6, rangeId: "bob", startIndex: 3 }, { rangeType: 0, rangeId: "bob", startIndex: 0, endIndex: 3 }] })]) {
    assert.equal(commentMentions("file", content).size, 0, content);
  }
});

/** The SDK's store as far as it is used here, with the events and the tasks of a server that has one file. */
function store() {
  const rows = new Map<string, CommentRecord>();
  const events: { type: string; person: string; comment: string; reason?: string; author?: string; id: string }[] = [];
  const tasks = new Map<string, unknown>();
  const logged: unknown[] = [];
  let down = false;
  let run!: (payload: never) => Promise<unknown>;
  const at = (threadID: string, replyID: string) => `${threadID}/${replyID}`;
  const keep = (input: { unitID: string; threadID: string; authorUserID: string; content: string }, replyID: string) => {
    rows.set(at(input.threadID, replyID), { ...input, replyID, mentions: [], solved: false, createdAt: 1, updatedAt: 1, generation: 1 } as unknown as CommentRecord);
    return { status: "created" as const };
  };
  const database = {
    createRoot: async (input: never) => keep(input, (input as { threadID: string }).threadID),
    createReply: async (input: never) => keep(input, (input as { replyID: string }).replyID),
    getComment: async ({ threadID, replyID }: { threadID: string; replyID: string }) => rows.get(at(threadID, replyID)),
    listThreads: async ({ threadIDs }: { threadIDs: string[] }) => [...rows.values()].filter((row) => threadIDs.includes(row.threadID)),
    async editComment({ threadID, replyID, content }: { threadID: string; replyID: string; content: string }) {
      const row = rows.get(at(threadID, replyID))!;
      if (row.content === content) return { status: "unchanged" };
      rows.set(at(threadID, replyID), { ...row, content });
      return { status: "edited" };
    },
    async deleteComment({ threadID, replyID, fails }: { threadID: string; replyID?: string; fails?: boolean }) {
      if (fails) throw new Error("The store is away.");
      for (const row of [...rows.values()]) if (row.threadID === threadID && (!replyID || row.replyID === replyID)) rows.delete(at(threadID, row.replyID));
      return { status: "deleted" };
    },
  } as unknown as ICommentDatabaseAdapter;
  const watched = watchCommentMentions(database);
  watched.tell({
    events: {
      definitions: () => [officeMentionEvents.created, officeMentionEvents.removed],
      async publish(_context: unknown, type: string, data: { mention: { id: string; anchor: { id: string } }; reason?: string; author?: { id: string } }, options: { id: string }) {
        if (down) throw new Error("The outbox is away.");
        // An event is published once by its id.
        if (!events.some((event) => event.id === options.id)) events.push({ type: type.split(".").at(-1)!, person: data.mention.id, comment: data.mention.anchor.id, ...(data.reason ? { reason: data.reason } : {}), author: data.author?.id, id: options.id });
      },
    },
    tasks: {
      define(definition: { run: typeof run }) { run = definition.run; },
      async enqueue(_kind: string, payload: unknown) { const id = String(tasks.size + 1); tasks.set(id, payload); return { id }; },
      async cancel(id: string) { tasks.delete(id); },
    },
    memberships: { people: async (_workspace: string, ids: string[]) => ids.filter((id) => id !== "stranger").map((id) => ({ id, name: id })) },
    capabilities: () => undefined, isFile: async () => true, log: (error: unknown) => logged.push(error),
  } as unknown as CommentMentionsTelling);
  const caller: ExecutionContext = { workspace: "default", actor: { id: "ada", name: "Ada", kind: "person" }, channel: "page", scopes: ["write"], requestId: "r1" };
  const context = { userID: "ada", customData: { context: caller } } as never;
  const took = () => events.splice(0).map(({ id: _id, author: _author, ...event }) => event);
  const authors = () => events.map((event) => [event.person, event.author]).sort();
  return { watched: watched.store, context, took, authors, tasks, logged, setDown: (value: boolean) => { down = value; }, recover: async () => { for (const [id, payload] of tasks) { await run(payload as never); tasks.delete(id); } } };
}
const root = (content: string) => ({ unitID: "file", threadID: "t1", authorUserID: "ada", content, mentions: [] }) as never;
const edit = (content: string) => ({ unitID: "file", threadID: "t1", replyID: "t1", content, mentions: [], expectedGeneration: 1 }) as never;

test("a comment tells whom it newly names: not again when edited, only the new one, and the removal of one edited out or deleted", async () => {
  const { watched, context, took, tasks } = store();
  await watched.createRoot(root(comment("Ask ", picked("bob"), " and ", picked("stranger"))), context);
  // Someone who is not in the organization is told nothing.
  assert.deepEqual(took(), [{ type: "created", person: "bob", comment: "file/t1" }]);
  await watched.editComment(edit(comment("Please ask ", picked("bob"), ", ", picked("stranger"), " and ", picked("carol"))), context);
  assert.deepEqual(took(), [{ type: "created", person: "carol", comment: "file/t1" }]);
  // The same words again change nothing.
  await watched.editComment(edit(comment("Please ask ", picked("bob"), ", ", picked("stranger"), " and ", picked("carol"))), context);
  assert.deepEqual(took(), []);
  await watched.editComment(edit(comment("Please ask ", picked("stranger"), " and ", picked("carol"))), context);
  assert.deepEqual(took(), [{ type: "removed", person: "bob", comment: "file/t1", reason: "removed" }]);
  // A list beside the text tells nobody, whatever it says.
  await watched.createReply({ unitID: "file", threadID: "t1", replyID: "r2", authorUserID: "ada", content: comment("Fine @bob"), mentions: [{ userID: "bob" }] } as never, context);
  assert.deepEqual(took(), []);
  await watched.createReply({ unitID: "file", threadID: "t1", replyID: "r3", authorUserID: "ada", content: comment(picked("bob")), mentions: [] } as never, context);
  assert.deepEqual(took(), [{ type: "created", person: "bob", comment: "file/r3" }]);
  // Deleting the thread takes back every mention in it.
  await watched.deleteComment({ unitID: "file", threadID: "t1", expectedGeneration: 1 } as never, context);
  assert.deepEqual(took().map((event) => `${event.type} ${event.person} ${event.comment} ${event.reason}`).sort(), [
    "removed bob file/r3 deleted", "removed carol file/t1 deleted", "removed stranger file/t1 deleted",
  ]);
  assert.equal(tasks.size, 0, "nothing is left to publish again");
});

test("a comment kept while the events cannot be published is told once by the task that stays, and one edited meanwhile as it is then", async () => {
  const { watched, context, took, tasks, logged, setDown, recover } = store();
  setDown(true);
  await watched.createRoot(root(comment("Ask ", picked("bob"), " and ", picked("carol"))), context);
  assert.equal(logged.length, 1, "the comment is kept, its telling is not lost");
  assert.equal(tasks.size, 1);
  setDown(false);
  await watched.editComment(edit(comment("Ask ", picked("bob"))), context);
  assert.deepEqual(took(), [{ type: "removed", person: "carol", comment: "file/t1", reason: "removed" }]);
  await recover();
  assert.deepEqual(took(), [{ type: "created", person: "bob", comment: "file/t1" }]);
  await recover();
  assert.deepEqual(took(), []);
});

test("a comment or a person whose id is not well formed is no mention, and the others of the thread are told of and taken back all the same", async () => {
  const { watched, context, took, tasks, logged } = store();
  const reply = (replyID: string, content: string) => ({ unitID: "file", threadID: "t1", replyID, authorUserID: "ada", content, mentions: [] }) as never;
  await watched.createRoot(root(comment(picked("b\ud800"), " and ", picked("bob"))), context);
  assert.deepEqual(took(), [{ type: "created", person: "bob", comment: "file/t1" }]);
  for (const id of ["r\ud800", "a\u0000b", "x".repeat(200)]) await watched.createReply(reply(id, comment(picked("carol"))), context);
  assert.deepEqual(took(), []);
  await watched.deleteComment({ unitID: "file", threadID: "t1" } as never, context);
  assert.deepEqual(took(), [{ type: "removed", person: "bob", comment: "file/t1", reason: "deleted" }]);
  assert.deepEqual([tasks.size, logged], [0, []]);
});

test("a telling that comes late names only whom its own write named, as the comment's author, and not whom another write has named since", async () => {
  const { watched, context, authors, recover, setDown } = store();
  const as = (id: string) => ({ ...context as object, userID: id, customData: { context: { ...(context as { customData: { context: object } }).customData.context, actor: { id, name: id, kind: "person" } } } }) as never;
  const edit = (content: string) => ({ unitID: "file", threadID: "t1", replyID: "t1", expectedAuthorUserID: "ada", content, mentions: [] }) as never;
  setDown(true);
  await watched.createRoot(root(comment(picked("bob"))), context);
  // Hedy, who manages the document, takes the thread away and fails; Ada names Carol meanwhile.
  await watched.deleteComment({ unitID: "file", threadID: "t1", fails: true } as never, as("hedy")).catch(() => undefined);
  await watched.editComment(edit(comment(picked("bob"), " and ", picked("carol"))), context);
  setDown(false);
  await recover();
  assert.deepEqual(authors(), [["bob", "ada"], ["carol", "ada"]]);
});
