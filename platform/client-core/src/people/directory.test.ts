import assert from "node:assert/strict";
import { test } from "node:test";
import { mentionQueryAt } from "./directory.ts";

/* Where a mention is being typed (PEO-003): after an @ that starts the text or follows a space, up to the caret. */

test("an @ at the start or after a space opens a mention, with what follows it as the query", () => {
  assert.deepEqual(mentionQueryAt("@gr", 3), { start: 0, query: "gr" });
  assert.deepEqual(mentionQueryAt("Ask @Grace Ho", 13), { start: 4, query: "Grace Ho" });
  assert.deepEqual(mentionQueryAt("(@ada", 5), { start: 1, query: "ada" });
  assert.deepEqual(mentionQueryAt("Ask @", 5), { start: 4, query: "" });
  // Only what is before the caret counts.
  assert.deepEqual(mentionQueryAt("@grace and more", 6), { start: 0, query: "grace" });
});

test("an address, a third word, a new line or a space right after @ is no mention being typed", () => {
  assert.equal(mentionQueryAt("mail ada@example.com", 20), undefined);
  assert.equal(mentionQueryAt("@one two three", 14), undefined);
  assert.equal(mentionQueryAt("@grace\nnext", 11), undefined);
  assert.equal(mentionQueryAt("@ grace", 7), undefined);
  assert.equal(mentionQueryAt("no at sign", 10), undefined);
});
