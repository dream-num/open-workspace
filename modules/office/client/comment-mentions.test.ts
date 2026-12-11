import assert from "node:assert/strict";
import { test } from "node:test";
import type { ICustomRange, IDocumentBody } from "@univerjs/core";
import type { IThreadComment, IThreadCommentDataSource } from "@univerjs/thread-comment";
import { commentMentionBody, sentComment, settlingMentions, withoutCommentMention } from "./comment-mentions.ts";

/** A draft of `parts`: words, and mentions as they stand in it. */
function draft(...parts: (string | { id: string; label: string; properties?: Record<string, unknown> })[]): IDocumentBody {
  let dataStream = "";
  const customRanges: ICustomRange[] = [];
  for (const part of parts) {
    if (typeof part === "string") { dataStream += part; continue; }
    customRanges.push({ rangeType: 6, rangeId: part.id, startIndex: dataStream.length, endIndex: dataStream.length + part.label.length - 1, wholeEntity: true, properties: part.properties ?? {} });
    dataStream += part.label;
  }
  return { dataStream: `${dataStream}\r\n`, paragraphs: [{ startIndex: dataStream.length, paragraphId: "p1" }], customRanges };
}
const here = (mentionId: string) => ({ pickedIn: "file", mentionId });
const newId = () => "new";
const named = (body: IDocumentBody) => body.customRanges!.map((range) => [range.rangeId, (range.properties as { pickedIn?: string }).pickedIn, body.dataStream.slice(range.startIndex, range.endIndex + 1)]);

test("a comment is sent with the people picked in it, a copy of one with its person again, and a mention pasted from elsewhere as words", () => {
  assert.deepEqual(commentMentionBody({ id: "bob", name: "Bob" }, { unit: "file", mentionId: "m1" }), {
    dataStream: "@Bob ", customRanges: [{ rangeType: 6, rangeId: "bob", startIndex: 0, endIndex: 3, wholeEntity: true, properties: here("m1") }],
  });
  const sent = sentComment(draft("Ask ", { id: "bob", label: "@Bob", properties: here("m1") }, ", ", { id: "x7", label: "@Bob", properties: here("m1") }, " or ", { id: "y8", label: "@Carol", properties: { pickedIn: "file", mentionId: "old" } }),
    "file", new Map([["m1", "bob"], ["m2", "dan"]]), undefined, newId);
  assert.deepEqual(named(sent.body), [["bob", "file", "@Bob"], ["bob", "file", "@Bob"]]);
  assert.equal(sent.body.dataStream, "Ask @Bob, @Bob or @Carol\r\n");
  assert.deepEqual([sent.names, sent.mentions], [["bob", "bob"], ["m1", "m1"]]);
  // The SDK's Reply button writes a mention that says nothing of itself: pressing it picked the person.
  assert.deepEqual(named(sentComment(draft({ id: "ada", label: "@Ada" }, " yes"), "file", new Map(), undefined, newId).body), [["ada", "file", "@Ada"]]);
});

test("a mention picked quietly in a draft stays quiet when the comment is sent", () => {
  const { body, names } = sentComment(commentMentionBody({ id: "bob", name: "Bob" }, { unit: "file", mentionId: "m1", withoutNotifying: true }), "file", new Map([["m1", "bob"]]), undefined, newId);
  assert.deepEqual(names, []);
  assert.equal(body.customRanges?.[0].properties?.withoutNotifying, true);
});

test("an edited comment keeps the mentions it had as they were, and names only who is new", () => {
  const former = draft({ id: "bob", label: "@Bob", properties: { pickedIn: "", mentionId: "m1" } }, " and ", { id: "ada", label: "@Ada" });
  const sent = sentComment(draft({ id: "ada", label: "@Ada" }, ", ", { id: "z", label: "@Bob", properties: { pickedIn: "", mentionId: "m1" } }, " and ", { id: "dan", label: "@Dan", properties: here("m2") }), "file", new Map([["m2", "dan"]]), former, newId);
  assert.deepEqual(named(sent.body), [["ada", undefined, "@Ada"], ["bob", "", "@Bob"], ["dan", "file", "@Dan"]]);
  assert.deepEqual(sent.names, ["dan"]);
});

test("an Undo takes a person's mentions out of the comment with the space after each, and leaves the name where nothing else is said", () => {
  const body = draft("Ask ", { id: "bob", label: "@Bob", properties: here("m1") }, " or ", { id: "ada", label: "@Ada", properties: here("m2") }, " today");
  const left = withoutCommentMention(body, "bob");
  assert.equal(left.dataStream, "Ask or @Ada today\r\n");
  assert.deepEqual(named(left), [["ada", "file", "@Ada"]]);
  const alone = withoutCommentMention(draft({ id: "bob", label: "@Bob", properties: here("m1") }, " "), "bob");
  assert.deepEqual([alone.dataStream, alone.customRanges], ["@Bob \r\n", []]);
});

test("a mention is made only once its comment is kept: one that fails is sent again with the same people", async () => {
  const picked = new Map([["m1", "bob"]]);
  const heard: string[][] = [], kept: IThreadComment[] = [];
  let fails = true;
  const source = { async addComment(comment: IThreadComment) { if (fails) throw new Error("Away."); kept.push(comment); return comment; }, async updateComment() { return !fails; } } as unknown as IThreadCommentDataSource;
  const settling = settlingMentions(source, { unit: "file", picked, newId, former: () => undefined, sent: (names) => heard.push(names) });
  const comment = () => ({ id: "c1", text: draft({ id: "bob", label: "@Bob", properties: here("m1") }) }) as IThreadComment;
  await assert.rejects(settling.addComment(comment()), /Away/);
  assert.equal(await settling.updateComment(comment()), false);
  assert.deepEqual([heard, picked.size], [[], 1]);
  fails = false;
  await settling.addComment(comment());
  assert.deepEqual([heard, picked.size, named(kept[0].text)], [[["bob"]], 0, [["bob", "file", "@Bob"]]]);
});
