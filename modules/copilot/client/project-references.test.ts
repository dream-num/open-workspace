import assert from "node:assert/strict";
import { test } from "node:test";
import { references, selections, serializePrompt, starterProjects } from "./project-references.ts";

test("a project pick binds its id, including duplicate names and repeated mentions", () => {
  const a = { id: "a", title: "Client A", linkedSince: 123 };
  const b = { id: "b", title: a.title };
  const { text, tokens } = starterProjects([a, b, a], "compare");
  const draft = serializePrompt(text, tokens);
  const selected = selections(draft.refs, draft.text);
  assert.equal(selected.length, 2);
  assert.equal(selected[0].linkedSince, 123);
  assert.deepEqual(references(selected).map(r => r.projectId), ["a", "b", "a"]);
  assert.deepEqual(serializePrompt("@Client A", []).refs, []);
});

test("skill and project chips count UTF-16 offsets after insertion, boundary repair and trimming", () => {
  const text = "  \u{1f5c2}@Plan and@Plan now";
  const result = serializePrompt(text, [
    { kind: "skill", start: 4, end: 10 },
    { kind: "project", projectId: "project", start: 13, end: 19 },
  ]);
  assert.equal(result.text, "  \u{1f5c2} @Plan and @Plan now");
  const [ref] = references(selections(result.refs, result.text));
  assert.equal(ref.start, result.text.trim().lastIndexOf("@"));
  assert.equal(result.text.trim().slice(ref.start, ref.end), "@Plan");
});
