import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import type { IDocumentBody } from "@univerjs/core";
import { UniverCommentService } from "@univerjs-pro/collaboration-comment-service";
import type { NotificationPage } from "@open-workspace/core/notification";
import type { OfficeMentions } from "@open-workspace/core/office-mention";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Mentions in the comments of Office documents (MN3, decision 0094, points 1, 5 and 6), through the server as it is put
 * together, on both databases. A person's comment is sent as the page sends it, by the SDK's own comment routes, its
 * mentions the MENTION ranges of its content; a program's by the office.comment capabilities, over HTTP and MCP. The
 * package's scenarios MN3-3 to MN3-6 and MN3-8, by name.
 */

const MODULES = "files,drive,organization,authorization,admin,localization,notifications,office,exchange";

async function until<T>(what: () => T | Promise<T>, done: (value: T) => boolean, timeout = 40_000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await what();
    if (done(value)) return value;
    if (Date.now() > end) throw new Error(`Waited ${timeout} ms in vain; last: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
/** Longer than the delay and the worker's passes after it: what is not told by then is not told. */
const pastTheDelay = (seconds: number) => new Promise((resolve) => setTimeout(resolve, seconds * 1000 + 2500));

/** A comment's content as the page sends it; `pickedIn` is the document for a person picked there. */
function content(...parts: (string | { person: string; pickedIn: string })[]) {
  let dataStream = "";
  const customRanges: object[] = [];
  for (const part of parts) {
    if (typeof part === "string") { dataStream += part; continue; }
    const label = `@${part.person}`;
    customRanges.push({ rangeType: 6, rangeId: part.person, startIndex: dataStream.length, endIndex: dataStream.length + label.length - 1, wholeEntity: true, properties: { pickedIn: part.pickedIn, mentionId: `m-${dataStream.length}` } });
    dataStream += label;
  }
  return JSON.stringify({ dataStream: `${dataStream}\r\n`, paragraphs: [{ startIndex: dataStream.length, paragraphId: "p1" }], customRanges });
}

interface Sent { threadId: string; replies: { replyId: string }[] }
interface Answered { replyId: string }
interface Comment {
  attachments: { state: "available" | "restricted"; id?: string; name?: string }[];
  reactions: { emoji: string; count: number; mine: boolean }[];
  commentId: string; replyToCommentId?: string; author: { id: string; name: string }; text: string; mentions: { person: { id: string; name: string }; withoutNotifying?: true }[] }
interface Threads { supportsCommentAttachments: boolean; supportsCommentReactions: boolean; id: string; cursor?: string; threads: { threadId: string; resolved: boolean; place: Record<string, string>; comments: Comment[] }[] }
interface Made { id: string; threadId: string; commentId: string; comment: Comment }

async function workspace(context: TestContext, database: "sqlite" | "postgres", delaySeconds: number) {
  const pg = database === "postgres" ? await startTestPostgres() : undefined;
  let server: Awaited<ReturnType<typeof accountsServer>>;
  try {
    server = await accountsServer(context, {
      WORKSPACE_MODULES: MODULES, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_TESTING: "1",
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, [...installed]);
  } catch (error) {
    await pg?.stop();
    throw error;
  }
  if (pg) context.after(() => pg.stop());
  const ok = async <T>(id: string, input: object, headers: Headers): Promise<T> => {
    const answer = await server.capability(id, input, headers);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const refused = async (id: string, input: object, headers: Headers) => {
    const answer = await server.capability(id, input, headers);
    assert.notEqual(answer.status, 200, `${id} should have been refused: ${JSON.stringify(answer.body)}`);
    return answer.body as { code: string; message: string; detail?: { reason?: string } };
  };
  const tool = async <T>(id: string, input: object, headers: Headers): Promise<T> => {
    const result = (await server.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, headers)).body.result as { isError?: boolean; content: { text: string }[] };
    assert.ok(!result.isError, `${id}: ${result.content[0].text}`);
    return JSON.parse(result.content[0].text) as T;
  };
  const hedy = await server.person("hedy", "owner");
  const people = { ada: await server.person("ada", "member"), bob: await server.person("bob", "member"), carol: await server.person("carol", "member"), dan: await server.person("dan", "member") };
  await ok("admin.setting.change", { key: "notifications.mention.delaySeconds", value: delaySeconds, expectedVersion: 0 }, hedy);

  await server.server.app.listen({ port: 0, host: "127.0.0.1" });
  const port = (server.server.app.server.address() as AddressInfo).port;
  /** A call of the SDK's comment routes, as the page of `who` makes it. */
  const native = (file: string, action: string, payload: object, who: Headers) => new Promise<{ status: number; body: { comment: Sent; reply: Answered } }>((resolve, reject) => {
    const sent = httpRequest({ host: "127.0.0.1", port, method: "POST", path: `/universer-api/comment/unit/${file}/${action}`, headers: { host: "127.0.0.1:4999", "content-type": "application/json", ...who } }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: text ? JSON.parse(text) : undefined }));
    });
    sent.on("error", reject);
    sent.end(JSON.stringify({ unitId: file, memberId: "editor-session", mention: [], ...payload }));
  });
  const comment = async (file: string, action: string, payload: object, who: Headers) => {
    const answer = await native(file, action, payload, who);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return { ...answer.body.comment, ...answer.body.reply };
  };
  const events = async (type: string) => (await server.database.work.outbox.list({ workspace: "default", type, limit: 100 }))
    .map((event) => event.data as { mention: { id: string; anchor: { kind: string; id: string } }; author?: { id: string }; reason?: string }).reverse();
  const told = async (who: Headers) => (await ok<NotificationPage>("notifications.notification.list", {}, who)).notifications.filter((entry) => entry.category === "mention");
  return { ...server, ...people, hedy, ok, refused, tool, native, comment, events, told };
}

for (const database of ["sqlite", "postgres"] as const) {
test(database + ": a small comment page reads only the requested threads and the next cursor", async (context) => {
  const { ok, refused, ada } = await workspace(context, database, 1);
  const { id } = await ok<{ id: string }>("office.document.create", { kind: "sheet", name: "Comments", rows: [["Review"]] }, ada);
  for (const cell of ["A1", "A2", "A3", "A4"]) {
    await ok<Made>("office.comment.add", { id, cell, text: cell }, ada);
  }
  const all = await ok<Threads>("office.comment.list", { id }, ada);
  const ids = all.threads.map(thread => thread.threadId);
  assert.equal(ids.length, 4);
  const reads = context.mock.method(UniverCommentService.prototype, "listComments");
  const first = await ok<Threads>("office.comment.list", { id, limit: 1 }, ada);
  const next = await ok<Threads>("office.comment.list", { id, limit: 1, cursor: first.cursor }, ada);
  assert.deepEqual([first.cursor, next.cursor], [ids[1], ids[2]]);
  assert.deepEqual([...first.threads, ...next.threads], all.threads.slice(0, 2));
  assert.equal((await refused("office.comment.list", { id, cursor: "gone" }, ada)).code, "invalid_input");
  assert.deepEqual(reads.mock.calls.map(call => call.arguments[0].threadIDs), [ids.slice(0, 2), ids.slice(1, 3)]);
});

test(database + ": a person mentioned in a sent comment is told once after the delay if they may read the document; an edit tells only whom it newly names, and neither a list beside the text, a typed name nor a pasted mention tells anyone", async (context) => {
  const { ok, ada, bob, carol, dan, comment, events, told } = await workspace(context, database, 1);
  const doc = await ok<{ id: string }>("office.document.create", { kind: "doc", name: "Launch plan", text: "The launch is in May." }, ada);
  // Opened, as the page does before it can send a comment.
  await ok("office.comment.list", { id: doc.id }, ada);
  // Bob may only comment, Dan only read, and Carol cannot open it.
  await ok("drive.access.grant", { id: doc.id, subject: { kind: "user", id: "bob" }, role: "commenter" }, ada);
  await ok("drive.access.grant", { id: doc.id, subject: { kind: "user", id: "dan" }, role: "viewer" }, ada);
  const picked = (person: string) => ({ person, pickedIn: doc.id });

  const root = await comment(doc.id, "add", { content: content("Ask ", picked("bob"), ", ", picked("carol"), " and again ", picked("bob")), mention: ["dan"] }, ada);
  const created = await until(() => events("office.mention.created"), (found) => found.length >= 2);
  assert.deepEqual(created.map((event) => [event.mention.id, event.mention.anchor, event.author?.id]), [
    ["bob", { kind: "comment", id: `${doc.id}/${root.replies[0].replyId}` }, "ada"], ["carol", { kind: "comment", id: `${doc.id}/${root.replies[0].replyId}` }, "ada"],
  ]);
  const [first] = await until(() => told(bob), (found) => found.length === 1);
  assert.deepEqual([first.title, first.app, first.link], ["ada mentioned you in a comment", "office", `/#/file/${doc.id}?commentId=${root.replies[0].replyId}`]);

  // Bob, who may only comment, answers and names Dan; an edit of Ada's comment keeps Bob in it.
  await comment(doc.id, "reply", { threadId: root.threadId, content: content(picked("dan"), " knows") }, bob);
  await comment(doc.id, "edit", { threadId: root.threadId, replyId: root.replies[0].replyId, content: content("Please ask ", picked("bob"), " and ", picked("carol")) }, ada);
  // A name typed, and one pasted from another place.
  await comment(doc.id, "reply", { threadId: root.threadId, content: content("@dan and ", { person: "dan", pickedIn: "" }) }, ada);
  await until(() => told(dan), (found) => found.length === 1);
  await pastTheDelay(1);
  assert.deepEqual((await events("office.mention.created")).map((event) => [event.mention.id, event.author?.id]), [["bob", "ada"], ["carol", "ada"], ["dan", "bob"]]);
  assert.equal((await told(bob)).length, 1);
  assert.equal((await told(dan)).length, 1);
  // PAT-04 as the owner settled it: nobody who cannot read the document is told of it.
  assert.deepEqual(await told(carol), []);
});

test(database + ": a mention edited out of a comment, and one in a comment or a thread deleted, within the delay tells nobody", async (context) => {
  const { ok, ada, bob, dan, comment, events, told } = await workspace(context, database, 4);
  const sheet = await ok<{ id: string }>("office.document.create", { kind: "sheet", name: "Budget", rows: [["Owner"]] }, ada);
  await ok("office.comment.list", { id: sheet.id }, ada);
  for (const id of ["bob", "dan"]) await ok("drive.access.grant", { id: sheet.id, subject: { kind: "user", id }, role: "viewer" }, ada);
  const picked = (person: string) => ({ person, pickedIn: sheet.id });
  const edited = await comment(sheet.id, "add", { content: content("Ask ", picked("bob")) }, ada);
  await comment(sheet.id, "edit", { threadId: edited.threadId, replyId: edited.replies[0].replyId, content: content("Ask someone") }, ada);
  const reply = await comment(sheet.id, "reply", { threadId: edited.threadId, content: content(picked("dan")) }, ada);
  await comment(sheet.id, "delete", { threadId: edited.threadId, replyId: reply.replyId }, ada);
  const thread = await comment(sheet.id, "add", { content: content("Ask ", picked("bob"), " or ", picked("dan")) }, ada);
  await comment(sheet.id, "delete", { threadId: thread.threadId }, ada);
  const removed = await until(() => events("office.mention.removed"), (found) => found.length >= 4);
  assert.deepEqual(removed.map((event) => `${event.mention.id} ${event.reason}`).sort(), ["bob deleted", "bob removed", "dan deleted", "dan deleted"]);
  assert.equal((await events("office.mention.created")).length, 4);
  await pastTheDelay(4);
  assert.deepEqual([await told(bob), await told(dan)], [[], []]);
});

test(database + ": a reply identifies the selected comment by id across accounts and keeps its text when the target is deleted", async (context) => {
  const { ok, refused, tool, app, ada, bob, carol, dan } = await workspace(context, database, 1);
  const { id } = await ok<{ id: string }>("office.document.create", { kind: "sheet", name: "Design review", rows: [["Costs"]] }, ada);
  for (const person of ["bob", "carol", "dan"]) {
    await ok("drive.access.grant", { id, subject: { kind: "user", id: person }, role: person === "dan" ? "viewer" : "commenter" }, ada);
  }
  const { threadId } = await ok<Made>("office.comment.add", { id, cell: "A1", text: "Review" }, ada);
  const first = await ok<Made>("office.comment.reply", { id, threadId, text: "First estimate" }, bob);
  const second = await ok<Made>("office.comment.reply", { id, threadId, text: "Second estimate" }, bob);
  assert.equal(first.comment.replyToCommentId, undefined);
  assert.equal(second.comment.replyToCommentId, undefined);
  const targeted = { id, threadId, replyToCommentId: second.commentId, text: "This estimate is approved" };
  const listed = async () => (await ok<Threads>("office.comment.list", { id, threadId }, dan)).threads[0].comments;
  const program = await app("Carol's assistant", carol);
  const answer = await tool<Made>("office.comment.reply", targeted, program.headers);
  assert.equal(answer.comment.replyToCommentId, second.commentId);
  const replies = await ok<NotificationPage>("notifications.notification.list", { sources: [{ app: "office", category: "reply" }] }, bob);
  assert.deepEqual(replies.notifications.map(row => row.link), [`/#/file/${id}?commentId=${answer.commentId}`]);
  const found = await ok<Threads>("office.comment.list", { id, commentId: answer.commentId }, bob);
  assert.equal(found.threads[0].threadId, threadId);
  assert.deepEqual((await listed()).map((comment) => [comment.text, comment.replyToCommentId]), [
    ["Review", undefined], ["First estimate", undefined], ["Second estimate", undefined], [targeted.text, second.commentId],
  ]);
  const other = await ok<Made>("office.comment.add", { id, cell: "B2", text: "Other review" }, ada);
  assert.equal((await refused("office.comment.reply", { ...targeted, threadId: other.threadId }, carol)).code, "not_found");
  assert.equal((await refused("office.comment.reply", targeted, dan)).code, "forbidden");
  await ok("office.comment.delete", { id, threadId, commentId: second.commentId }, bob);
  assert.equal((await refused("office.comment.reply", targeted, carol)).code, "not_found");
  const remaining = await listed();
  assert.equal(remaining.length, 3);
  assert.equal((await refused("office.comment.resolve", { id, threadId }, dan)).code, "forbidden");
  assert.deepEqual(await tool("office.comment.resolve", { id, threadId }, program.headers), { resolved: true });
  assert.deepEqual(await ok("office.comment.resolve", { id, threadId }, ada), { resolved: true });
  assert.deepEqual(remaining.find((comment) => comment.commentId === answer.commentId), answer.comment);
});

test(database + ": comment attachments use each reader's Drive access and reactions belong to each person", async (context) => {
  const { ok, refused, tool, app, native, ada, bob, dan } = await workspace(context, database, 1);
  const { id } = await ok<{ id: string }>("office.document.create", { kind: "sheet", name: "Design", rows: [["Review"]] }, ada);
  const design = await ok<{ id: string }>("office.document.create", { kind: "doc", name: "Sketch" }, ada);
  const notes = await ok<{ id: string }>("office.document.create", { kind: "doc", name: "Notes" }, ada);
  for (const [person, role] of [["bob", "commenter"], ["dan", "viewer"]]) {
    await ok("drive.access.grant", { id, subject: { kind: "user", id: person }, role }, ada);
  }
  const list = (who: Headers) => ok<Threads>("office.comment.list", { id }, who);
  const support = await list(ada);
  assert.ok(support.supportsCommentAttachments && support.supportsCommentReactions);
  const { comment, threadId, commentId } = await ok<Made>("office.comment.add", { id, cell: "A1", attachments: [design.id, notes.id] }, ada);
  assert.equal(comment.text, "");
  assert.deepEqual(comment.attachments.map((file) => file.id), [design.id, notes.id]);
  const read = async (who: Headers) => (await list(who)).threads[0].comments;
  assert.deepEqual((await read(bob))[0].attachments, [{ state: "restricted" }, { state: "restricted" }]);
  await ok("drive.access.grant", { id: design.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);
  assert.equal((await read(bob))[0].attachments[0].name, "Sketch");
  const reply = await ok<Made>("office.comment.reply", { id, threadId, replyToCommentId: commentId, attachments: [design.id], text: "🎉" }, bob);
  assert.equal(reply.comment.text, "🎉");
  assert.equal(reply.comment.replyToCommentId, commentId);
  await ok("drive.access.revoke", { id: design.id, subject: { kind: "user", id: "bob" } }, ada);
  assert.deepEqual((await read(bob))[1].attachments, [{ state: "restricted" }]);
  await ok("office.comment.edit", { id, threadId, commentId: reply.commentId, text: "Thanks" }, bob);
  assert.deepEqual((await read(ada))[1].attachments.map((file) => file.id), [design.id]);
  assert.equal((await native(id, "reply", { threadId, content: content("Review"), attachments: [notes.id] }, bob)).status, 403);
  const program = await app("Design review assistant", bob);
  const set = { id, threadId, commentId: reply.commentId, emoji: "👍", active: true };
  const react = "office.comment.reaction.set";
  await Promise.all([tool(react, set, program.headers), ok(react, set, bob)]);
  await ok(react, set, ada);
  assert.deepEqual((await read(bob))[1].reactions, [{ emoji: "👍", count: 2, mine: true }]);
  assert.deepEqual((await read(dan))[1].reactions, [{ emoji: "👍", count: 2, mine: false }]);
  assert.equal((await refused(react, set, dan)).code, "forbidden");
  const unset = await ok<{ reactions: Comment["reactions"] }>(react, { ...set, active: false }, bob);
  assert.deepEqual(unset.reactions, [{ emoji: "👍", count: 1, mine: false }]);
  await ok(react, { ...set, active: false }, bob);
  assert.deepEqual((await read(ada))[1].reactions, [{ emoji: "👍", count: 1, mine: true }]);
  await ok("office.comment.edit", { id, threadId, commentId, text: "Review", attachments: [] }, ada);
  assert.deepEqual((await read(ada))[0].attachments, []);
  await ok("office.comment.delete", { id, threadId, commentId: reply.commentId }, bob);
  assert.equal((await refused(react, set, ada)).code, "not_found");
});

test(database + ": a program lists, starts, answers, edits and deletes comments with mentions over HTTP and MCP, under the rights a person has, in every kind of document", async (context) => {
  const { ok, refused, tool, app, ada, bob, carol, dan, events, told, native, call, database: stored } = await workspace(context, database, 1);
  const doc = await ok<{ id: string }>("office.document.create", { kind: "doc", name: "Launch plan", text: "The launch is in May.\nBob leads it." }, ada);
  await ok("drive.access.grant", { id: doc.id, subject: { kind: "user", id: "bob" }, role: "commenter" }, ada);
  await ok("drive.access.grant", { id: doc.id, subject: { kind: "user", id: "dan" }, role: "viewer" }, ada);
  const program = await app("Bob's assistant", bob);

  // Bob, who may only comment, starts a thread on the document's words, for himself over HTTP and by a program over MCP.
  const started = await ok<Made>("office.comment.add", { id: doc.id, quote: "in May", text: "Is Dan sure?\nAsk him", mentions: [{ person: "dan", replace: "Dan" }] }, bob);
  assert.deepEqual(started.comment, { commentId: started.commentId, attachments: [], reactions: [], author: { id: "bob", name: "bob" }, text: "Is @dan sure?\nAsk him", createdAt: (started.comment as unknown as { createdAt: number }).createdAt, mentions: [{ person: { id: "dan", name: "dan" } }] });
  // The list can fall back to the original quote even if the document has lost its decoration.
  async function selectedText() {
    const response = await call("GET", `/workspace-api/files/${doc.id}/content`, undefined, ada);
    assert.equal(response.status, 200);
    const { dataStream, customDecorations } = response.body.body as IDocumentBody;
    return customDecorations?.filter((mark) => mark.id === started.commentId).map((mark) => dataStream.slice(mark.startIndex, mark.endIndex + 1)) ?? [];
  }
  assert.deepEqual(await until(selectedText, marks => marks.length > 0), ["in May"]);
  const answered = await tool<Made>("office.comment.reply", { id: doc.id, threadId: started.threadId, text: "June, says", mentions: [{ person: "ada", withoutNotifying: true }] }, program.headers);
  assert.equal(answered.comment.text, "June, says @ada");
  const [notice] = await until(() => told(dan), (found) => found.length === 1);
  assert.equal(notice.title, "bob mentioned you in a comment");

  // Whoever reads the document reads its threads, each with the words it is about.
  const listed = await ok<Threads>("office.comment.list", { id: doc.id }, dan);
  assert.deepEqual(listed.threads.map((thread) => [thread.threadId, thread.resolved, thread.place, thread.comments.map((each) => each.text)]), [
    [started.threadId, false, { quote: "in May" }, ["Is @dan sure?\nAsk him", "June, says @ada"]],
  ]);
  assert.deepEqual(await tool<Threads>("office.comment.list", { id: doc.id }, program.headers), listed);
  const mentions = await ok<OfficeMentions>("office.mention.list", { id: doc.id }, ada);
  assert.deepEqual(mentions.mentions, [
    { person: { id: "dan", name: "dan" }, anchor: { kind: "comment", id: `${doc.id}/${started.commentId}` }, place: "comment", threadId: started.threadId, commentId: started.commentId },
    { person: { id: "ada", name: "ada" }, anchor: { kind: "comment", id: `${doc.id}/${answered.commentId}` }, place: "comment", threadId: started.threadId, commentId: answered.commentId, withoutNotifying: true },
  ]);
  // Names are the directory's, not the ones written (PAT-05).
  await stored.accounts.putUser({ id: "dan", name: "Daniel", email: "dan@example.com" }, Date.now(), true);
  assert.equal((await ok<Threads>("office.comment.list", { id: doc.id, threadId: started.threadId }, ada)).threads[0].comments[0].text, "Is @Daniel sure?\nAsk him");

  // Someone who cannot read the document is answered as such, and nothing is kept; without notifying it is the author's to decide.
  assert.equal((await refused("office.comment.reply", { id: doc.id, threadId: started.threadId, text: "", mentions: [{ person: "carol" }] }, bob)).detail?.reason, "person_cannot_read");
  assert.equal((await refused("office.comment.reply", { id: doc.id, threadId: started.threadId, text: "", mentions: [{ person: "nobody" }] }, bob)).code, "not_found");
  assert.equal((await ok<Threads>("office.comment.list", { id: doc.id }, ada)).threads[0].comments.length, 2);

  // An edit gives the mentions again: Dan is not told twice. Only one's own comment can be edited, and a reader writes none.
  const edited = await ok<Made>("office.comment.edit", { id: doc.id, threadId: started.threadId, commentId: started.commentId, text: "Dan, June?", mentions: [{ person: "dan", replace: "Dan" }, { person: "carol", withoutNotifying: true }] }, bob);
  assert.equal(edited.comment.text, "@Daniel, June? @carol");
  assert.equal((await refused("office.comment.edit", { id: doc.id, threadId: started.threadId, commentId: started.commentId, text: "No" }, ada)).code, "forbidden");
  assert.equal((await refused("office.comment.add", { id: doc.id, quote: "launch", text: "No" }, dan)).code, "forbidden");
  assert.equal((await refused("office.comment.reply", { id: doc.id, threadId: started.threadId, text: "No" }, dan)).code, "forbidden");
  assert.equal((await refused("office.comment.list", { id: doc.id }, carol)).code, "not_found");
  assert.equal((await refused("office.comment.add", { id: doc.id, quote: "in July", text: "No" }, bob)).code, "invalid_input");
  assert.equal((await refused("office.comment.add", { id: doc.id, cell: "A1", text: "No" }, bob)).code, "invalid_input");
  assert.equal((await refused("office.comment.reply", { id: doc.id, threadId: "none", text: "No" }, bob)).code, "not_found");

  // One reply goes, then the thread, with its place in the document.
  assert.equal((await refused("office.comment.delete", { id: doc.id, threadId: started.threadId }, dan)).code, "forbidden");
  const away = { id: doc.id, threadId: started.threadId, commentId: answered.commentId };
  // An app asks Bob before it deletes anything, as before every act that cannot be undone.
  await assert.rejects(tool("office.comment.delete", away, program.headers), /waits for a decision/);
  await ok("office.comment.delete", away, bob);
  assert.equal((await ok<Threads>("office.comment.list", { id: doc.id }, ada)).threads[0].comments.length, 1);
  assert.deepEqual(await selectedText(), ["in May"]);
  await ok("office.comment.delete", { id: doc.id, threadId: started.threadId }, bob);
  assert.deepEqual(await until(selectedText, marks => marks.length === 0), []);
  assert.deepEqual((await ok<Threads>("office.comment.list", { id: doc.id }, ada)).threads, []);
  assert.deepEqual((await ok<OfficeMentions>("office.mention.list", { id: doc.id }, ada)).mentions, []);
  await pastTheDelay(1);
  assert.equal((await told(dan)).length, 1);
  assert.deepEqual([await told(ada), await told(carol)], [[], []]);
  assert.deepEqual((await events("office.mention.created")).map((event) => event.mention.id), ["dan"]);

  // The other kinds, each thread where its document has places for it.
  const sheet = await ok<{ id: string }>("office.document.create", { kind: "sheet", name: "Budget", rows: [["Owner"]] }, ada);
  const smart = await ok<{ id: string }>("office.document.create", { kind: "smartdoc", name: "Notes", text: "Meet on Monday." }, ada);
  const deck = await ok<{ id: string }>("office.document.create", { kind: "slide", name: "Pitch", slides: [{ title: "Opening" }] }, ada);
  const board = await ok<{ id: string }>("office.document.create", { kind: "board", name: "Ideas" }, ada);
  const table = await ok<{ id: string }>("office.document.create", { kind: "base", name: "Tasks" }, ada);
  const { slides: [slide] } = await ok<{ slides: { id: string; elements: { id: string }[] }[] }>("office.slide.read", { id: deck.id }, ada);
  const places = {
    sheet: [sheet.id, { cell: "B2" }], smartdoc: [smart.id, { quote: "Monday" }], slide: [deck.id, { pageId: slide.id, elementId: slide.elements[0].id }],
    board: [board.id, { elementId: (await ok<{ added: string[] }>("office.board.add", { id: board.id, items: [{ type: "sticky", text: "Idea" }] }, ada)).added[0] }],
    base: [table.id, { recordId: (await ok<{ records: { id: string }[] }>("office.base.write", { id: table.id, records: [{ values: { Name: "Call" } }] }, ada)).records[0].id }],
  } as const;
  for (const [kind, [id, place]] of Object.entries(places)) {
    await ok("drive.access.grant", { id, subject: { kind: "user", id: "bob" }, role: "commenter" }, ada);
    const made = await ok<Made>("office.comment.add", { id, ...place, text: "See", mentions: [{ person: "ada" }] }, bob);
    const { threads: [thread] } = await ok<Threads>("office.comment.list", { id }, ada);
    assert.deepEqual([thread.threadId, thread.comments[0].text], [made.threadId, "See @ada"], kind);
    for (const [name, value] of Object.entries(place)) assert.equal(thread.place[name], value, `${kind}: ${name}`);
  }
  await until(() => told(ada), (found) => found.length === Object.keys(places).length);
  // A resolved thread says so, and the threads come in pages.
  const [sheetId] = places.sheet;
  const resolved = (await ok<Threads>("office.comment.list", { id: sheetId }, ada)).threads[0];
  assert.equal((await native(sheetId, "solved", { threadId: resolved.threadId, solved: 1 }, ada)).status, 200);
  const second = await ok<Made>("office.comment.add", { id: sheetId, cell: "A1", text: "And this" }, bob);
  const page = await ok<Threads>("office.comment.list", { id: sheetId, limit: 1 }, ada);
  const rest = await ok<Threads>("office.comment.list", { id: sheetId, limit: 1, cursor: page.cursor }, ada);
  assert.equal(rest.cursor, undefined);
  assert.deepEqual([...page.threads, ...rest.threads].map((thread) => [thread.threadId, thread.resolved]).sort(), [[resolved.threadId, true], [second.threadId, false]].sort());
});
}
