import assert from "node:assert/strict";
import { test } from "node:test";
import { discussionKind } from "./project-digest.ts";

test("discussion extracts distinguish progress, conditions and unresolved risks from routine conversation", () => {
  assert.equal(discussionKind("The migration was completed."), "progress");
  assert.equal(discussionKind("Deploy only if the guide is ready."), "difference");
  assert.equal(discussionKind("The guide is not ready."), "risk");
  assert.equal(discussionKind("No known risks."), undefined);
  assert.equal(discussionKind("The issue has been resolved."), undefined);
  assert.equal(discussionKind("Thanks!"), undefined);
  assert.equal(discussionKind("\u8865\u9f50\u6307\u5357\u540e\u518d\u53d1\u5e03"), "difference");
  assert.equal(discussionKind("\u98ce\u9669\u5df2\u89e3\u9664"), undefined);
});
