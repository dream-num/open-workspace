import assert from "node:assert/strict";
import { test } from "node:test";
import type { ICommentDatabaseAdapter, UniverCommentService } from "@univerjs-pro/collaboration-comment-service";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { MentionCreated } from "@open-workspace/core/people";
import type { Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { announceMentions, labelledComments, mentionedIn, relabelled } from "./mentions.ts";

/* Mentions in the editors' comments (PE1): what is one, labels drawn from names, and each person told once. */

const MENTION = 6;
/** A comment's text as the SDK keeps it, with mentions of people by id at the given places. */
const body = (text: string, mentions: { id: string; label: string }[] = []) => {
  let dataStream = text;
  const customRanges = mentions.map(({ id, label }) => {
    const startIndex = dataStream.length;
    dataStream += `${label} `;
    return { rangeId: id, rangeType: MENTION, startIndex, endIndex: startIndex + label.length - 1, wholeEntity: true, properties: {} };
  });
  dataStream += "\r\n";
  return JSON.stringify({ dataStream, customRanges, paragraphs: [{ startIndex: dataStream.length - 2 }] });
};

test("a mention is a range naming a person; text that only looks like one names nobody (PAT-06)", () => {
  assert.deepEqual(mentionedIn(body("See ", [{ id: "bob", label: "@Bob" }, { id: "eve", label: "@Eve" }, { id: "bob", label: "@Bob" }])), ["bob", "eve"]);
  assert.deepEqual(mentionedIn(body("@Bob pasted from elsewhere")), []);
  assert.deepEqual(mentionedIn("not json"), []);
});

test("a mention's label is drawn from the person's name as comments are read (PAT-05)", async () => {
  const content = body("Ask ", [{ id: "bob", label: "@Bob" }, { id: "eve", label: "@Eve" }]);
  const renamed = relabelled(content, new Map([["bob", "Robert"], ["eve", "Eve"]]));
  const parsed = JSON.parse(renamed) as { dataStream: string; customRanges: { rangeId: string; startIndex: number; endIndex: number }[]; paragraphs: { startIndex: number }[] };
  assert.equal(parsed.dataStream, "Ask @Robert @Eve \r\n");
  assert.deepEqual(parsed.customRanges.map((range) => parsed.dataStream.slice(range.startIndex, range.endIndex + 1)), ["@Robert", "@Eve"]);
  assert.equal(parsed.paragraphs[0].startIndex, parsed.dataStream.length - 2);
  assert.equal(relabelled(content, new Map([["bob", "Bob"]])), content, "nothing changes where the name is the same");
  // The store reads them so, for the organization the request works in.
  const record = { unitID: "doc", threadID: "t", replyID: "r", authorUserID: "ada", content, mentions: [], solved: 0, createdAt: 1, updatedAt: 1, generation: "1" };
  const database = { listThreads: async () => [record], getComment: async () => record } as unknown as ICommentDatabaseAdapter;
  const memberships = { people: async (_workspace: string, ids: string[]) => ids.map((id) => ({ id, name: id === "bob" ? "Robert" : "Eve" })) } as unknown as Memberships;
  const read = await labelledComments(database, memberships).listThreads({ unitID: "doc", threadIDs: ["t"] }, { userID: "ada", customData: { context: { workspace: "acme" } }, request: {} as never });
  assert.match(JSON.parse(read[0].content).dataStream, /@Robert/);
});

test("each person mentioned is told once, with whether they can open the document (PEO-005, PEO-006, PAT-04, PAT-07)", async () => {
  const middleware = new Map<string, (context: unknown, next: () => Promise<void>) => Promise<void>>();
  let committed: ((event: unknown) => Promise<void>) | undefined;
  const comments = {
    use: (action: string, run: (context: unknown, next: () => Promise<void>) => Promise<void>) => { middleware.set(action, run); return { dispose() {} }; },
    on: (_event: string, listener: (event: unknown) => Promise<void>) => { committed = listener; return { dispose() {} }; },
  } as unknown as UniverCommentService;
  const stored = new Map<string, string>();
  const database = { getComment: async ({ replyID }: { replyID: string }) => stored.has(replyID) ? { content: stored.get(replyID)! } : null } as unknown as ICommentDatabaseAdapter;
  const published: MentionCreated[] = [];
  const events = { publish: async (_context: unknown, type: string, data: MentionCreated) => { assert.equal(type, "exchange.mention.created"); published.push(data); } } as unknown as Events;
  // Bob may open the document; Carol is a member who may not; Mallory is no member.
  const documents = { allowed: async ({ user }: { user: string }) => user === "bob" } as unknown as Documents;
  const memberships = { roles: async (_workspace: string, ids: string[]) => new Map(ids.filter((id) => id !== "mallory").map((id) => [id, "member"])) } as unknown as Memberships;
  announceMentions({ comments, database, events, documents, memberships, log: (error) => { throw error; } });
  const ada: ExecutionContext = { workspace: "acme", role: "member", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "page", requestId: "r" };
  const customData = { context: ada };

  // A comment mentioning Bob, Carol, Mallory and Ada herself: three are told, Ada is not.
  const first = body("Look ", [{ id: "bob", label: "@Bob" }, { id: "carol", label: "@Carol" }, { id: "mallory", label: "@Mallory" }, { id: "ada", label: "@Ada" }]);
  await committed!({ request: { unitID: "doc", content: first, mentions: [] }, update: { threadId: "t1", replyId: "r1" }, customData });
  assert.deepEqual(published.map(({ mention, readable }) => [mention.id, readable]), [["bob", true], ["carol", false], ["mallory", false]]);
  assert.deepEqual(published[0].mention.resource, { workspace: "acme", type: "drive.file", id: "doc" });
  assert.deepEqual(published[0].mention.anchor, { kind: "comment", id: "r1" });
  assert.deepEqual(published[0].author, { id: "ada", kind: "person" });

  // Edited to add Eve: only Eve is told; the others are not told again.
  stored.set("r1", first);
  const edited = body("Look ", [{ id: "bob", label: "@Bob" }, { id: "eve", label: "@Eve" }]);
  const edit = { unitID: "doc", threadID: "t1", replyID: "r1", content: edited, mentions: [] };
  await middleware.get("editComment")!({ request: edit, customData, userID: "ada", memberID: "m" }, async () => undefined);
  await committed!({ request: edit, update: { threadId: "t1", replyId: "r1" }, customData });
  assert.deepEqual(published.slice(3).map(({ mention }) => mention.id), ["eve"]);
  // A comment with no mention, or one only looking like it, tells nobody.
  await committed!({ request: { unitID: "doc", content: body("@Bob, see above"), mentions: [] }, update: { threadId: "t2", replyId: "r2" }, customData });
  assert.equal(published.length, 4);
});
