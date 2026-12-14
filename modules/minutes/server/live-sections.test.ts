import assert from "node:assert/strict";
import { test } from "node:test";
import type { Transcript } from "@open-workspace/core/call-artifacts";
import { continuedSection, livePrefix } from "./live-sections.ts";
import type { MeetingSummaryRecord } from "./repository.ts";

function fixture() {
  const transcript: Transcript = {
    id: "t", source: "live", revision: 5, sourceRevision: 1, state: "ready", language: "en",
    liveSource: { call: "c", origin: { type: "meet.meeting", id: "m" }, delegation: "d", owner: "host", startedAt: 10 },
    segments: ["Check dates", "Set a date", "Publish"].map((text, index) => ({
      segmentId: String(index), sourceTrack: "mic", startMs: index * 100, endMs: index * 100 + 90,
      speaker: { endpointId: "guest" }, text, language: "en",
    })),
  };
  const previous: MeetingSummaryRecord = {
    id: "prior", task: "task", workspace: "ws", owner: "host", call: "c", revision: 2, sourceRevision: 3, state: "ready",
    transcriptRef: { workspace: "ws", type: "transcription.transcript", id: "t" }, livePrefix: livePrefix(transcript, 2),
    structuredResult: [{ kind: "action", text: "Check dates",
      evidence: [{ segmentId: "0", transcriptRevision: 3, startMs: 0, endMs: 90 }] }],
  };
  return { transcript, previous };
}

test("AGH-114: only an unchanged live prefix can advance its citations to an extended transcript", () => {
  const { transcript, previous } = fixture();
  const section = continuedSection(transcript, previous)!;
  assert.deepEqual(section.segments, transcript.segments.slice(2));
  assert.equal(section.points[0].evidence[0].transcriptRevision, 5);
  assert.equal(previous.structuredResult[0].evidence[0].transcriptRevision, 3);
  assert.equal(continuedSection(transcript, { ...previous, livePrefix: undefined }), undefined);
  assert.equal(continuedSection(transcript, { ...previous, owner: "other" }), undefined);
  assert.equal(continuedSection(transcript, { ...previous, livePrefix: { ...previous.livePrefix!, count: -1 } }), undefined);
  assert.equal(continuedSection(transcript, { ...previous, state: "failed" }), undefined);
  assert.equal(continuedSection({ ...transcript, liveSource: undefined }, previous), undefined);
  assert.equal(continuedSection({ ...transcript, segments: transcript.segments.slice(0, 2) }, previous), undefined);
  assert.equal(continuedSection({ ...transcript, liveSource: { ...transcript.liveSource!, delegation: "other" } }, previous), undefined);
});

test("AGH-114: even an uncited correction or changed attribution invalidates the checkpoint", () => {
  for (const patch of [{ text: "No date" }, { speaker: { endpointId: "host" } }, { startMs: 5 }, { language: "fr" }]) {
    const { transcript, previous } = fixture();
    Object.assign(transcript.segments[1], patch);
    assert.equal(continuedSection(transcript, previous), undefined);
  }
});
