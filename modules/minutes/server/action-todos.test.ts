import assert from "node:assert/strict";
import { test } from "node:test";
import type { SummaryItem, TranscriptSegment } from "@open-workspace/core/call-artifacts";
import type { DirectoryEntry } from "@open-workspace/core/people";
import { anchorActions, indexAgendaActions, retainOwners, suggestedOwner } from "./action-todos.ts";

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

test("only a title unique in both the agenda and minutes can carry an owner, acceptance or deadline", () => {
  const proposal = (owner: string, text: string) => ({ id: owner, owner, text, dueDate: "2026-12-20",
    recordedAt: 1, recordedBy: "host", confirmed: true, acceptedInMeeting: true });
  const review = proposal("ada", "Review");
  const deploy = proposal("bob", "Deploy");
  const item = (text: string): SummaryItem => ({ kind: "action", text, evidence: [] });
  const agenda = [review, deploy, proposal("cho", " REVIEW ")];
  assert.deepEqual([...indexAgendaActions(agenda, [item("review"), item("Deploy")]).values()], [deploy]);
  assert.deepEqual([...indexAgendaActions([review, deploy], [item("Deploy"), item(" deploy "), item("Review")]).values()], [review]);
});

test("long reordered drafts keep distinct slots for repeated labels across unrelated passages", () => {
  const actions = (index: number): SummaryItem[] => ["Review", "Review", "Ship"].map(text => ({
    kind: "action", text, evidence: [{ segmentId: "mic:" + index, transcriptRevision: 1, startMs: 10, endMs: 90 }],
  }));
  const first = Array.from({ length: 600 }, (_, i) => actions(i)).flat();
  const history = anchorActions(first);
  const next = Array.from({ length: 600 }, (_, i) => actions(i)).flat().reverse();
  assert.deepEqual(anchorActions(next, { structuredResult: first, actionHistory: history }), history);
  next.forEach((item, i) => assert.equal(item.actionSlot, [2, 0, 1][i % 3]));
});

test("carried actions keep their slots when a manual edit gives two siblings the same title", () => {
  const first: SummaryItem[] = ["Budget", "Timeline"].map(text => ({
    kind: "action", text, evidence: [{ segmentId: "shared", transcriptRevision: 1, startMs: 0, endMs: 1 }],
  }));
  const history = anchorActions(first);
  first[0].text = "Timeline";
  first[0].assigneeId = "ada";
  first[1].assigneeId = "bob";
  const carried = first.map(point => ({ ...point }));
  anchorActions(carried, { structuredResult: first, actionHistory: history });
  assert.deepEqual(carried.map(p => [p.assigneeId, p.actionSlot]), [["ada", 0], ["bob", 1]]);
});

test("proofreading another passage preserves explicit owners and removals only for unchanged action evidence", () => {
  const before: TranscriptSegment[] = ["one", "two", "three"].map(segmentId => ({
    segmentId, sourceTrack: "mic", startMs: 0, endMs: 1, language: "en", speaker: {}, text: segmentId,
  }));
  const after = before.map(s => s.segmentId === "three" ? { ...s, text: "Changed" } : s);
  const next: SummaryItem[] = before.map(s => ({ kind: "action", text: s.text,
    evidence: [{ segmentId: s.segmentId, transcriptRevision: 8, startMs: 0, endMs: 1 }] }));
  const old = next.map((p, i) => ({ ...p, ...(i === 1 ? { ownerCleared: true } : { assigneeId: "ada" }) }));
  retainOwners(next, old, before, after);
  assert.equal(next[0].assigneeId, "ada");
  assert.equal(next[1].ownerCleared, true);
  assert.equal(next[2].assigneeId, undefined);
});
