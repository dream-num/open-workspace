import assert from "node:assert/strict";
import { test } from "node:test";
import type { Transcript } from "@open-workspace/core/call-artifacts";
import { matchingPassages } from "./passage-search.ts";

test("passage search uses each speech language and returns the original overlapping cues", async () => {
  const segments = [["fr", "Résumé"], ["zh", "季度销售报告"], ["tr", "ISPARTA"]].map(([language, text], index) => ({
    segmentId: "mic:" + index, sourceTrack: "mic", speaker: { endpointId: "room" }, startMs: 10, endMs: 90, language, text,
  }));
  const source: Transcript = { id: "transcript", recordingRef: { workspace: "alpha", type: "recording.recording", id: "recording" },
    state: "ready", revision: 4, sourceRevision: 3, language: "mul", segments };
  const find = async (query: string) => (await matchingPassages(source, { transcript: source.id, revision: source.revision, query }, async () => {})).segments;
  assert.deepEqual(await find("resume"), [segments[0]]);
  assert.deepEqual(await find("销售"), [segments[1]]);
  assert.deepEqual(await find("ısparta"), [segments[2]]);
  assert.deepEqual(await find("isparta"), []);
});


test("a long search yields and refuses its results when access changed during the scan", async () => {
  const segments = Array.from({ length: 300 }, (_, i) => ({
    segmentId: String(i), sourceTrack: "main", speaker: {}, startMs: i, endMs: i + 1, language: "en", text: i === 299 ? "Confirmed answer" : "Earlier passage",
  }));
  const source: Transcript = { id: "long", recordingRef: { workspace: "alpha", type: "recording.recording", id: "recording" },
    state: "ready", revision: 4, sourceRevision: 3, language: "en", segments };
  let allowed = true;
  setImmediate(() => { allowed = false; });
  await assert.rejects(matchingPassages(source, { transcript: source.id, revision: 4, query: "answer" }, async () => {
    if (!allowed) throw new Error("Recording access was withdrawn.");
  }), /withdrawn/);
});
