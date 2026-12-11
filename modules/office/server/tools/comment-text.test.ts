import assert from "node:assert/strict";
import { test } from "node:test";
import { commentMentions } from "../comment-mentions.ts";
import { readComment, writeComment } from "./comment-text.ts";

test("a program's comment puts each mention where it says, keeps its lines, and reads back with the names of now", () => {
  const body = writeComment("file", "Ask Bob about Bob's plan\nThanks", [{ person: "bob", name: "Robert", replace: "Bob" }, { person: "ada", name: "Ada" }]);
  assert.equal(body.dataStream, "Ask @Robert about Bob's plan\rThanks @Ada\r\n");
  assert.deepEqual(body.paragraphs!.map((paragraph) => paragraph.startIndex), [28, 40]);
  assert.deepEqual(body.customRanges!.map((range) => [range.rangeId, body.dataStream.slice(range.startIndex, range.endIndex + 1)]), [["bob", "@Robert"], ["ada", "@Ada"]]);
  assert.equal(commentMentions("file", JSON.stringify(body)).get("bob")!.tells, true);
  assert.equal(readComment(body, new Map([["bob", "Bob Ross"]])), "Ask @Bob Ross about Bob's plan\nThanks @Ada");
  assert.throws(() => writeComment("file", "Hello", [{ person: "bob", name: "Bob", replace: "Robert" }]), /does not say "Robert"/);
  assert.throws(() => writeComment("file", "  \n", []), /text/);
  assert.equal(writeComment("file", "", [{ person: "bob", name: "Bob" }]).dataStream, "@Bob\r\n");
});
