import assert from "node:assert/strict";
import { test } from "node:test";
import { isPinnedAnchor, passageAnchorHref } from "@open-workspace/core/anchors";
import type { MeetingSummary, Transcript } from "@open-workspace/core/call-artifacts";
import {
  buildMinutesItemEvidenceTarget,
  buildTranscriptSegmentEvidenceTarget,
} from "./evidence-anchor.ts";

test("buildTranscriptSegmentEvidenceTarget builds canonical transcriptSegment PinnedAnchor with quote context", () => {
  const segments: Transcript["segments"] = [
    {
      segmentId: "seg-0",
      sourceTrack: "mic-1",
      startMs: 1000,
      endMs: 4000,
      text: "Opening review of Q1 enterprise renewals.",
      language: "en",
      speaker: { endpointId: "ep-1" },
    },
    {
      segmentId: "seg-1",
      sourceTrack: "mic-1",
      startMs: 4500,
      endMs: 9200,
      text: "We can accept 12% if prepayment lands before March 31.",
      language: "en",
      speaker: { endpointId: "ep-2" },
    },
    {
      segmentId: "seg-2",
      sourceTrack: "mic-1",
      startMs: 9500,
      endMs: 12000,
      text: "Legal will circulate the final redline today.",
      language: "en",
      speaker: { endpointId: "ep-3" },
    },
  ];

  const target = buildTranscriptSegmentEvidenceTarget({
    workspace: "default",
    transcript: { id: "tr-77", revision: 3, segments },
    callId: "call-q1-review",
    segment: segments[1],
    title: "Transcript",
  });

  assert.equal(isPinnedAnchor(target.anchor), true);
  assert.equal(target.anchor.resource.type, "transcription.transcript");
  assert.equal(target.anchor.resource.id, "tr-77");
  assert.equal(target.anchor.revision, "3");
  assert.equal(target.anchor.anchor.kind, "transcriptSegment");
  if (target.anchor.anchor.kind !== "transcriptSegment") throw new Error("Expected transcriptSegment anchor");
  assert.equal(target.anchor.anchor.callId, "call-q1-review");
  assert.equal(target.anchor.anchor.transcriptRevision, "3");
  assert.equal(target.anchor.anchor.segmentId, "seg-1");
  assert.equal(target.anchor.anchor.startMs, 4500);
  assert.equal(target.anchor.anchor.endMs, 9200);
  assert.equal(target.anchor.anchor.quote?.exact, "We can accept 12% if prepayment lands before March 31.");
  assert.ok(target.anchor.anchor.quote?.prefix?.includes("enterprise renewals"));
  assert.ok(target.anchor.anchor.quote?.suffix?.includes("Legal will circulate"));
  assert.match(passageAnchorHref(target.anchor.resource, target.anchor.anchor) ?? "", /^#\/meet\/transcript\/tr-77\/3\?/);
});

test("buildMinutesItemEvidenceTarget builds canonical minutes PinnedAnchor with item quote and href", () => {
  const item: MeetingSummary["structuredResult"][number] = {
    kind: "decision",
    text: "Hold Acme renewal at 12% discount with annual prepayment.",
    evidence: [
      {
        transcriptRevision: 3,
        segmentId: "seg-1",
        startMs: 4500,
        endMs: 9200,
      },
    ],
  };

  const target = buildMinutesItemEvidenceTarget({
    workspace: "default",
    summary: { id: "sum-88", revision: 2 },
    index: 1,
    item,
    title: "Meeting minutes · Decision",
  });

  assert.equal(isPinnedAnchor(target.anchor), true);
  assert.equal(target.anchor.resource.type, "minutes.summary");
  assert.equal(target.anchor.resource.id, "sum-88");
  assert.equal(target.anchor.revision, "2");
  assert.equal(target.anchor.anchor.kind, "minutes");
  if (target.anchor.anchor.kind !== "minutes") throw new Error("Expected minutes anchor");
  assert.equal(target.anchor.anchor.item, 1);
  assert.equal(target.anchor.anchor.revision, 2);
  assert.equal(target.anchor.anchor.segmentId, "seg-1");
  assert.equal(target.anchor.anchor.startMs, 4500);
  assert.equal(target.anchor.anchor.endMs, 9200);
  assert.equal(target.anchor.anchor.href, "#/meet/minutes/sum-88/1/2");
  assert.equal(target.anchor.anchor.quote?.exact, "Hold Acme renewal at 12% discount with annual prepayment.");
  assert.equal(passageAnchorHref(target.anchor.resource, target.anchor.anchor), "#/meet/minutes/sum-88/1/2");
});
