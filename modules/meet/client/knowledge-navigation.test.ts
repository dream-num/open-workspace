import assert from "node:assert/strict";
import { test } from "node:test";
import type { RecordingView, Transcript, TranscriptSegment } from "@open-workspace/core/call-artifacts";
import type { KnowledgePassage } from "@open-workspace/core/knowledge";
import {
  loadTranscriptSegmentAnchor,
  locateTranscriptSegmentByQuote,
  parseRecordingFileAnchorQuery,
  parseTranscriptSegmentRoute,
  resolveTranscriptSegmentInTranscript,
  transcriptSegmentHref,
  URL_QUOTE_EXACT_MAX_CHARS,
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

test("parseTranscriptSegmentRoute handles malformed percent-encoding safely and bounds serialized quote length", () => {
  assert.equal(parseTranscriptSegmentRoute("/meet/transcript/%ZZ/1"), undefined);
  assert.equal(parseTranscriptSegmentRoute("/meet/transcript-anchor/%ZZ/1/mic-1%3A0"), undefined);
  assert.equal(parseTranscriptSegmentRoute("/meet/transcript-anchor/call-1/1/%ZZ"), undefined);

  const longQuote = "🎉".repeat(URL_QUOTE_EXACT_MAX_CHARS + 40);
  const href = transcriptSegmentHref(
    {
      kind: "transcriptSegment",
      callId: "call-long",
      transcriptRevision: "1",
      segmentId: "mic-1:0",
      startMs: 1_000,
      endMs: 2_000,
      quote: { exact: longQuote },
    },
    { transcriptId: "tr-long" },
  );
  const parsed = parseTranscriptSegmentRoute(href.slice(1));
  assert.ok(parsed?.quote);
  assert.equal([...parsed.quote.exact].length, URL_QUOTE_EXACT_MAX_CHARS);
  assert.equal(parsed.quote.exact, "🎉".repeat(URL_QUOTE_EXACT_MAX_CHARS));

  const longFileQuery = parseRecordingFileAnchorQuery(`#/file/rec-1?segment=mic-1%3A0&quote=${encodeURIComponent(longQuote)}`);
  assert.ok(longFileQuery?.quote);
  assert.equal([...longFileQuery.quote.exact].length, URL_QUOTE_EXACT_MAX_CHARS);
});

test("loadTranscriptSegmentAnchor falls back to Step 3 changed_readonly and preserves pinned revision/quote when passageId is present", async (t) => {
  const originalText = "Approved eighty-five percent discount with annual prepayment.";
  const editedText = "Revised discount terms pending legal sign-off.";
  const recording: RecordingView = {
    id: "rec-9",
    workspace: "default",
    callId: "call-9",
    origin: { type: "meet.meeting", id: "meeting-9" },
    startedBy: { id: "ada", name: "Ada" },
    requestedAt: 1_700_000_000_000,
    mode: "audio",
    state: "ready",
    encryption: "transport",
    revision: 1,
    timeline: { startedAt: 1_700_000_000_000, durationMs: 10_000, gaps: [] },
    tracks: [],
    marks: [],
    objects: [],
    you: { role: "owner", read: true, export: true, share: true, delete: true },
  };
  const rev1: Transcript = {
    id: "tr-9",
    source: "recording",
    recordingRef: { workspace: "default", type: "recording.recording", id: "rec-9" },
    sourceRevision: 1,
    state: "ready",
    language: "en",
    revision: 1,
    segments: [seg("mic-1:1", 4_000, 7_500, originalText)],
  };
  const rev2: Transcript = {
    ...rev1,
    revision: 2,
    segments: [seg("mic-1:1", 4_000, 7_500, editedText)],
  };
  const latestPassage: KnowledgePassage = {
    id: "source.tr9",
    resource: { workspace: "default", type: "transcription.transcript", id: "tr-9" },
    revision: "2",
    anchor: {
      kind: "transcriptSegment",
      callId: "call-9",
      transcriptRevision: "2",
      segmentId: "mic-1:1",
      startMs: 4_000,
      endMs: 7_500,
      quote: { exact: editedText },
    },
    text: editedText,
    language: "en",
    updatedAt: 1_700_000_004_000,
  };

  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
    if (url.endsWith("/capabilities/knowledge.passage.get")) {
      return new Response(JSON.stringify(latestPassage), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/capabilities/transcription.transcript.get")) {
      const requested = body.revision === 1 ? rev1 : rev2;
      return new Response(JSON.stringify(requested), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/capabilities/recording.recording.get")) {
      return new Response(JSON.stringify(recording), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ code: "not_found", message: "Not found" }), { status: 404, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  // Without passageId: Step 3 returns retained revision 1 read-only.
  const direct = await loadTranscriptSegmentAnchor({
    transcriptId: "tr-9",
    callId: "call-9",
    revision: 1,
    segmentId: "mic-1:1",
    startMs: 4_000,
    endMs: 7_500,
    quote: { exact: originalText },
  });
  assert.equal(direct.status, "changed_readonly");
  if (direct.status === "changed_readonly") {
    assert.equal(direct.transcript.revision, 1);
    assert.equal(direct.segment.segmentId, "mic-1:1");
    assert.equal(direct.segment.text, originalText);
    assert.equal(direct.startMs, 4_000);
  }

  // With passageId AND pinned revision/quote in URL: preserves pinned revision/quote instead of masking as "exact".
  const withPassage = await loadTranscriptSegmentAnchor({
    transcriptId: "tr-9",
    callId: "call-9",
    revision: 1,
    segmentId: "mic-1:1",
    startMs: 4_000,
    endMs: 7_500,
    quote: { exact: originalText },
    passageId: "source.tr9",
  });
  assert.equal(withPassage.status, "changed_readonly");
  if (withPassage.status === "changed_readonly") {
    assert.equal(withPassage.transcript.revision, 1);
    assert.equal(withPassage.segment.text, originalText);
  }
});
