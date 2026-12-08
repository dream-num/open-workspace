import assert from "node:assert/strict";
import { test } from "node:test";
import type { Transcript, TranscriptSegment } from "@open-workspace/core/call-artifacts";
import {
  locateTranscriptSegmentByQuote,
  parseRecordingFileAnchorQuery,
  parseTranscriptSegmentRoute,
  resolveTranscriptSegmentInTranscript,
  transcriptSegmentHref,
  type TranscriptSegmentAnchor,
} from "./knowledge-navigation.ts";

const seg = (id: string, startMs: number, endMs: number, text: string): TranscriptSegment => ({
  segmentId: id,
  sourceTrack: "mic-1",
  startMs,
  endMs,
  speaker: { endpointId: "room-mic" },
  text,
  language: "en",
});

test("transcriptSegmentHref and parseTranscriptSegmentRoute round-trip both transcript and call-anchor routes", () => {
  const anchor: TranscriptSegmentAnchor = {
    kind: "transcriptSegment",
    callId: "call-99",
    transcriptRevision: "2",
    segmentId: "mic-1:1",
    startMs: 5_250,
    endMs: 9_100,
    quote: {
      exact: "Approved 85% for Q4 renewal.",
      prefix: "Let us finalize pricing now.",
      suffix: "Finance will verify prepayment.",
    },
  };

  const withTranscript = transcriptSegmentHref(anchor, { transcriptId: "tr-7", passageId: "source.abc" });
  assert.match(withTranscript, /^#\/meet\/transcript\/tr-7\/2\?/);
  const parsedWithTranscript = parseTranscriptSegmentRoute(withTranscript.slice(1));
  assert.deepEqual(parsedWithTranscript, {
    transcriptId: "tr-7",
    callId: "call-99",
    revision: 2,
    segmentId: "mic-1:1",
    startMs: 5_250,
    endMs: 9_100,
    quote: anchor.quote,
    passageId: "source.abc",
  });

  const byCall = transcriptSegmentHref(anchor);
  assert.match(byCall, /^#\/meet\/transcript-anchor\/call-99\/2\/mic-1%3A1\?/);
  const parsedByCall = parseTranscriptSegmentRoute(byCall.slice(1));
  assert.deepEqual(parsedByCall, {
    callId: "call-99",
    revision: 2,
    segmentId: "mic-1:1",
    startMs: 5_250,
    endMs: 9_100,
    quote: anchor.quote,
  });

  const fileQuery = parseRecordingFileAnchorQuery("#/file/rec-1?segment=mic-1%3A1&startMs=5250&transcriptRevision=2&quote=Approved");
  assert.deepEqual(fileQuery, {
    segmentId: "mic-1:1",
    startMs: 5_250,
    revision: 2,
    quote: { exact: "Approved" },
  });
});

test("resolveTranscriptSegmentInTranscript matches exact revision and falls back via quote with prefix/suffix when revision changed", () => {
  const segments = [
    seg("mic-1:0", 1_000, 2_000, "First context before approval."),
    seg("mic-1:1", 2_500, 4_000, "We agree to the terms."),
    seg("mic-1:2", 5_000, 6_500, "Second context before approval."),
    seg("mic-1:3", 7_000, 9_000, "We agree to the terms."),
    seg("mic-1:4", 9_500, 11_000, "Annual prepayment required."),
  ];
  const transcript: Transcript = {
    id: "tr-7",
    source: "recording",
    recordingRef: { workspace: "default", type: "recording.recording", id: "rec-7" },
    sourceRevision: 1,
    state: "ready",
    language: "en",
    revision: 3,
    segments,
  };

  // Exact match on same revision
  const exact = resolveTranscriptSegmentInTranscript(transcript, {
    revision: 3,
    segmentId: "mic-1:3",
    startMs: 7_000,
    quote: { exact: "We agree to the terms.", prefix: "Second context before approval." },
  });
  assert.equal(exact?.status, "exact");
  assert.equal(exact?.segment.segmentId, "mic-1:3");
  assert.equal(exact?.startMs, 7_000);

  // Revision changed from 2 -> 3 and segment moved: quote disambiguates the second occurrence via prefix + suffix.
  const moved = resolveTranscriptSegmentInTranscript(transcript, {
    revision: 2,
    segmentId: "mic-1:99",
    startMs: 1_200,
    quote: {
      exact: "We agree to the terms.",
      prefix: "Second context before approval.",
      suffix: "Annual prepayment required.",
    },
  });
  assert.equal(moved?.status, "moved");
  assert.equal(moved?.segment.segmentId, "mic-1:3");
  assert.equal(moved?.startMs, 7_000);

  // Direct quote locator returns undefined if quote no longer exists in current revision.
  assert.equal(locateTranscriptSegmentByQuote(segments, { exact: "Deleted phrase" }), undefined);
});
