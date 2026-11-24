import assert from "node:assert/strict";
import { test } from "node:test";
import { proposalFor } from "./tidy.ts";

test("V5-04: a tidied transcript replaces the words said and leaves what was typed around them; the words as said are kept to go back to", () => {
  const text = "Dear Ada, um the report is is late. Thanks.";
  const heard = { said: "um the report is is late.", start: 10, end: 35 };
  assert.deepEqual(proposalFor(text, heard, { text: "The report is late.", spoken: heard.said, changed: true }),
    { tidied: "Dear Ada, The report is late. Thanks.", spoken: text, said: heard.said });
  // Nothing changed, nothing came back, or the model's answer was not taken: there is nothing to propose.
  assert.equal(proposalFor(text, heard, { text: heard.said, spoken: heard.said, changed: false, kept: "The model's answer has words that were not said." }), undefined);
  assert.equal(proposalFor(text, heard, undefined), undefined);
  assert.equal(proposalFor(text, heard, { text: "  ", spoken: heard.said, changed: true }), undefined);
  // The person edited the composer while the model worked: their text stands.
  assert.equal(proposalFor("Dear Ada, the report is late. Thanks.", heard, { text: "The report is late.", spoken: heard.said, changed: true }), undefined);
});
