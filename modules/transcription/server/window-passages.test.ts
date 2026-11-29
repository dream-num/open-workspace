import assert from "node:assert/strict";
import { test } from "node:test";
import type { TranscriptSegment } from "@open-workspace/core/call-artifacts";
import { mergeWindowPassages } from "./window-passages.ts";

const cue = (segmentId: string, text: string, startMs: number, endMs: number): TranscriptSegment =>
  ({ segmentId, text, startMs, endMs, sourceTrack: "mic", speaker: { endpointId: "room" }, language: "en" });

test("the splice keeps both real repeats, one occurrence of the overlap, original evidence and other microphones", () => {
  const outside = { ...cue("other", "Yes.", 25, 55), sourceTrack: "other" };
  const early = cue("1", "Yes.", 5, 20), late = cue("2", "Yes.", 50, 60);
  const heard = { ...cue("3", "Overlapping words.", 78, 112), evidence: { model: "speech", marks: ["overlap" as const] } };
  const answer = mergeWindowPassages([outside, early, late, cue("cut", "Over", 79, 100)],
    [cue("copy", "Yes.", 52, 62), heard], "mic", 50, 100);
  assert.deepEqual(answer, [outside, early, late, heard]);
  assert.deepEqual(mergeWindowPassages([early], [heard], "mic", 50, 100), [early, heard]);
});

test("continuous competing hypotheses require a timed hand-off without inventing word boundaries", () => {
  const left = [cue("1", "Before", 0, 60), cue("2", "Agreed", 60, 80), cue("3", "Af", 80, 100)];
  const right = [cue("4", "fore", 50, 61), cue("5", "Agreed", 61, 80), cue("6", "After", 80, 120)];
  assert.deepEqual(mergeWindowPassages(left, right, "mic", 50, 100), [left[0], left[1], right[2]]);
  assert.throws(() => mergeWindowPassages([cue("1", "a phrase", 0, 100)], [cue("2", "different", 50, 120)], "mic", 50, 100),
    { code: "unsupported" });
});

test("overlapping repeats cannot use the same opposite cue as an anchor in either direction", () => {
  const left = [cue("lead", "Lead", 0, 55), cue("a", "Again", 55, 70), cue("b", "Again", 70, 85), cue("tail", "Tail", 85, 105)];
  const right = [cue("edge", "Cut", 50, 55), cue("ab", "Again", 55, 85), cue("after", "After", 85, 120)];
  assert.throws(() => mergeWindowPassages(left, right, "mic", 50, 100), { code: "unsupported" });
  assert.throws(() => mergeWindowPassages(right, left, "mic", 50, 100), { code: "unsupported" });
});
