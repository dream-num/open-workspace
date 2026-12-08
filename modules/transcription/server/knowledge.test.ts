import assert from "node:assert/strict";
import { test } from "node:test";
import type { Transcript, TranscriptSegment } from "@open-workspace/core/call-artifacts";
import { isPassageAnchor, isPassageAnchorQuote, QUOTE_CONTEXT_MAX_CHARS } from "@open-workspace/core/knowledge";
import { toWebAnnotationTarget, W3C_MEDIA_FRAGS_CONFORMS_TO } from "@open-workspace/core/anchors";
import { buildTranscriptSegmentAnchor, quoteForTranscriptSegment } from "./knowledge.ts";

const seg = (id: string, startMs: number, endMs: number, text: string): TranscriptSegment => ({
  segmentId: id,
  sourceTrack: "mic-1",
  startMs,
  endMs,
  speaker: { endpointId: "room-mic" },
  text,
  language: "en",
});

test("buildTranscriptSegmentAnchor emits a valid transcriptSegment anchor with normalized <=32-char quote context (E.8, E.10)", () => {
  const prevText = "Opening remarks before the critical pricing decision was discussed in detail.";
  const targetText = "We approve an eighty-five percent discount for this order with annual prepayment.";
  const nextText = "Finance will verify the wire transfer receipt before activating the annual contract.";
  const segments = [
    seg("mic-1:0", 1_000, 4_500, prevText),
    seg("mic-1:1", 5_250, 9_750, targetText),
    seg("mic-1:2", 10_000, 14_000, nextText),
  ];
  const transcript: Transcript = {
    id: "tr-1",
    source: "recording",
    recordingRef: { workspace: "default", type: "recording.recording", id: "rec-1" },
    sourceRevision: 1,
    state: "ready",
    language: "en",
    revision: 3,
    segments,
  };

  const anchor = buildTranscriptSegmentAnchor(transcript, "call-42", segments[1]);
  assert.ok(anchor);
  assert.equal(anchor.kind, "transcriptSegment");
  assert.equal(anchor.callId, "call-42");
  assert.equal(anchor.transcriptRevision, "3");
  assert.equal(anchor.segmentId, "mic-1:1");
  assert.equal(anchor.startMs, 5_250);
  assert.equal(anchor.endMs, 9_750);
  assert.ok(anchor.quote);
  assert.equal(anchor.quote.exact, targetText);
  assert.ok(anchor.quote.prefix && [...anchor.quote.prefix].length <= QUOTE_CONTEXT_MAX_CHARS);
  assert.ok(anchor.quote.suffix && [...anchor.quote.suffix].length <= QUOTE_CONTEXT_MAX_CHARS);
  assert.equal(anchor.quote.prefix, prevText.slice(-QUOTE_CONTEXT_MAX_CHARS));
  assert.equal(anchor.quote.suffix, nextText.slice(0, QUOTE_CONTEXT_MAX_CHARS));
  assert.equal(isPassageAnchorQuote(anchor.quote), true);
  assert.equal(isPassageAnchor(anchor), true);

  const webTarget = toWebAnnotationTarget("urn:open-workspace:transcription.transcript:tr-1", anchor, "3");
  assert.equal(typeof webTarget, "object");
  if (typeof webTarget !== "string") {
    assert.equal(webTarget.type, "SpecificResource");
    assert.equal(webTarget.revision, "3");
    assert.ok(Array.isArray(webTarget.selector));
    const fragment = webTarget.selector.find(sel => sel.type === "FragmentSelector");
    const textQuote = webTarget.selector.find(sel => sel.type === "TextQuoteSelector");
    assert.deepEqual(fragment, {
      type: "FragmentSelector",
      value: "t=5.25,9.75",
      conformsTo: W3C_MEDIA_FRAGS_CONFORMS_TO,
    });
    assert.deepEqual(textQuote, {
      type: "TextQuoteSelector",
      exact: anchor.quote.exact,
      prefix: anchor.quote.prefix,
      suffix: anchor.quote.suffix,
    });
  }
});

test("quoteForTranscriptSegment preserves Unicode code points without splitting surrogate pairs", () => {
  const emoji = "🎯".repeat(40);
  const s0 = seg("mic-1:0", 0, 1000, emoji);
  const s1 = seg("mic-1:1", 1000, 2000, "Confirmed the launch milestone.");
  const s2 = seg("mic-1:2", 2000, 3000, "🚀".repeat(40));
  const quote = quoteForTranscriptSegment([s0, s1, s2], s1, s1.text, 0);
  assert.ok(quote);
  assert.equal([...quote.prefix!].length, QUOTE_CONTEXT_MAX_CHARS);
  assert.equal([...quote.suffix!].length, QUOTE_CONTEXT_MAX_CHARS);
  assert.equal(isPassageAnchorQuote(quote), true);
});
