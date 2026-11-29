import assert from "node:assert/strict";
import { test } from "node:test";
import type { Transcript } from "@open-workspace/core/call-artifacts";
import { matchingPassages } from "./passage-search.ts";

test("passage search uses each speech language and returns the original overlapping cues", () => {
  const segments = [["fr", "Résumé"], ["zh", "季度销售报告"], ["tr", "ISPARTA"]].map(([language, text], index) => ({
    segmentId: "mic:" + index, sourceTrack: "mic", speaker: { endpointId: "room" }, startMs: 10, endMs: 90, language, text,
  }));
  const source: Transcript = { id: "transcript", recordingRef: { workspace: "alpha", type: "recording.recording", id: "recording" },
    state: "ready", revision: 4, sourceRevision: 3, language: "mul", segments };
  const find = (query: string) => matchingPassages(source, { transcript: source.id, revision: source.revision, query }).segments;
  assert.deepEqual(find("resume"), [segments[0]]);
  assert.deepEqual(find("销售"), [segments[1]]);
  assert.deepEqual(find("ısparta"), [segments[2]]);
  assert.deepEqual(find("isparta"), []);
});

