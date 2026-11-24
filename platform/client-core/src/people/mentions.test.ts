import assert from "node:assert/strict";
import { test } from "node:test";
import { editDraft, insideMention, mentionQueryAt, mentionRefs, mentionRuns, pickMention, type MentionDraft } from "./mentions.ts";

const empty: MentionDraft = { text: "", picked: [] };
const resource = { workspace: "default", type: "chat.conversation", id: "c1" };

test("typing @ opens the picker at the start of a word, with what follows as the question (PEO-003)", () => {
  assert.deepEqual(mentionQueryAt("@", 1), { start: 0, query: "" });
  assert.deepEqual(mentionQueryAt("Ask @gr", 7), { start: 4, query: "gr" });
  assert.deepEqual(mentionQueryAt("Ask @Grace Ho", 13), { start: 4, query: "Grace Ho" });
  assert.deepEqual(mentionQueryAt("(、@wang", 7), { start: 2, query: "wang" });
  assert.equal(mentionQueryAt("mail ada@example.com", 20), undefined, "an address is no mention");
  assert.equal(mentionQueryAt("@ gr", 4), undefined);
  assert.equal(mentionQueryAt("@one two three four", 19), undefined, "a sentence is no name");
  assert.equal(mentionQueryAt("@gr\nnext", 8), undefined);
  assert.equal(mentionQueryAt("no at here", 5), undefined);
});

test("picking replaces the question with the name, a space after it, and a mention of the id", () => {
  const typed = editDraft(empty, "Ask @gr please");
  const { draft, caret } = pickMention(typed, 4, 7, { kind: "person", id: "grace", name: "Grace Hopper" });
  assert.equal(draft.text, "Ask @Grace Hopper please");
  assert.deepEqual(draft.picked, [{ kind: "person", id: "grace", start: 4, length: 13 }]);
  assert.equal(caret, 17);
  const end = pickMention(editDraft(empty, "@bo"), 0, 3, { kind: "person", id: "bob", name: "Bob" });
  assert.equal(end.draft.text, "@Bob ");
  assert.equal(end.caret, 5);
  assert.deepEqual(mentionRefs(end.draft, resource, { kind: "message", id: "m1" }), [{ kind: "person", id: "bob", resource, anchor: { kind: "message", id: "m1" } }]);
});

test("PAT-06: \"@Bob\" typed or pasted without picking is no mention", () => {
  const pasted = editDraft(empty, "Thanks @Bob for this");
  assert.deepEqual(pasted.picked, []);
  assert.deepEqual(mentionRefs(pasted, resource), []);
});

test("editing elsewhere moves mentions along; editing inside a name undoes its mention", () => {
  let draft = pickMention(editDraft(empty, "@gr and @bo"), 0, 3, { kind: "person", id: "grace", name: "Grace" }).draft;
  assert.equal(draft.text, "@Grace and @bo");
  draft = pickMention(draft, 11, 14, { kind: "group", id: "g1", name: "Growth" }).draft;
  assert.equal(draft.text, "@Grace and @Growth ");
  assert.deepEqual(draft.picked.map(({ id, start }) => [id, start]), [["grace", 0], ["g1", 11]]);
  const earlier = editDraft(draft, "Hi @Grace and @Growth ");
  assert.deepEqual(earlier.picked.map(({ id, start }) => [id, start]), [["grace", 3], ["g1", 14]]);
  assert.equal(insideMention(earlier, 5), true);
  assert.equal(insideMention(earlier, 3), false);
  const broken = editDraft(earlier, "Hi @Graxce and @Growth ");
  assert.deepEqual(broken.picked.map(({ id, start }) => [id, start]), [["g1", 15]]);
  const after = editDraft(broken, "Hi @Graxce and @Growth team");
  assert.deepEqual(after.picked.map(({ id }) => id), ["g1"]);
  assert.deepEqual(mentionRuns(after).map((run) => "text" in run ? run.text : `<${run.mention.id}>`), ["Hi @Graxce and ", "<g1>", " team"]);
  const twice = pickMention(after, after.text.length, after.text.length, { kind: "group", id: "g1", name: "Growth" }).draft;
  assert.equal(mentionRefs(twice, resource).length, 1, "the same one named twice is one mention");
});
