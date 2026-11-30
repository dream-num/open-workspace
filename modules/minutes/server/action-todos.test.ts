import assert from "node:assert/strict";
import { test } from "node:test";
import type { SummaryItem, TranscriptSegment } from "@open-workspace/core/call-artifacts";
import type { DirectoryEntry } from "@open-workspace/core/people";
import { anchorActions, suggestedOwner } from "./action-todos.ts";

test("only a unique employee matching the cited name can receive an action", async () => {
  const segment: TranscriptSegment = { segmentId: "mic:1", sourceTrack: "mic", speaker: {}, language: "zh-CN",
    text: "Bob\u5468\u4e94\u524d\u4ea4\u5468\u62a5", startMs: 10, endMs: 90 };
  const employee: DirectoryEntry = { id: "staff-1", name: "bob", kind: "person" };
  const resolve = (results: DirectoryEntry[], more = false) => suggestedOwner({ phrase: "Bob", segmentId: "mic:1" }, [segment], async () => ({ results, more }));
  assert.equal((await resolve([employee]))?.user, employee.id);
  assert.equal((await resolve([{ ...employee, name: "Bob Chen" }]))?.user, employee.id);
  assert.equal((await resolve([employee, { ...employee, id: "guest-2", name: "Bob Lake", guest: true }]))?.user, undefined);
  assert.equal((await resolve([{ ...employee, guest: true }]))?.user, undefined);
  assert.equal((await resolve([employee, { ...employee, id: "staff-2" }]))?.user, undefined);
  assert.equal((await resolve([employee], true))?.user, undefined);
  for (const phrase of ["Bo", "Alice"]) {
    assert.equal(await suggestedOwner({ phrase, segmentId: "mic:1" }, [segment], async () => assert.fail("an uncited name must not reach the directory")), undefined);
  }
});

test("two actions citing the same sentence keep their identities after reordering, correction and omission", () => {
  const actions = (...names: string[]): SummaryItem[] => names.map(text => ({ kind: "action", text, evidence: [{ segmentId: "mic:1", transcriptRevision: 1, startMs: 10, endMs: 90 }] }));
  const first = actions("Deliver the report", "Check the totals");
  const history = anchorActions(first);
  const reordered = actions("Check the totals", "Deliver the amended report");
  const after = anchorActions(reordered, { structuredResult: first, actionHistory: history });
  assert.deepEqual(reordered.map(point => point.actionSlot), [1, 0]);
  const single = actions("Check the totals");
  const kept = anchorActions(single, { structuredResult: reordered, actionHistory: after });
  const returned = actions("Deliver the report", "Check the totals", "Send the summary");
  anchorActions(returned, { structuredResult: single, actionHistory: kept });
  assert.deepEqual(returned.map(point => point.actionSlot), [0, 1, 2]);
});
