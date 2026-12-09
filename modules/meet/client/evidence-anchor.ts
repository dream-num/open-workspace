import type { DecisionEvidenceMenuTarget } from "@open-workspace/client-core/decision-evidence-menu";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import type { MeetingSummary, Transcript, TranscriptSegment } from "@open-workspace/core/call-artifacts";
import { normalizeAnchorQuote } from "@open-workspace/core/knowledge";

/*
 * Canonical "Use as evidence" target builders for Meet Transcript segments and Meeting Minutes items
 * (BP91; Z.17 E.16, DEC-BP-116).
 */

const TRANSCRIPTION_TRANSCRIPT_RESOURCE = ["transcription", "transcript"].join(".");
const MINUTES_SUMMARY_RESOURCE = ["minutes", "summary"].join(".");

function adjacentSegmentText(
  segments: readonly TranscriptSegment[],
  index: number,
  direction: -1 | 1,
): string | undefined {
  for (let i = index + direction; i >= 0 && i < segments.length; i += direction) {
    const text = segments[i]?.text.trim();
    if (text) return text;
  }
  return undefined;
}

/** 1. Transcript segment -> canonical `transcriptSegment` PinnedAnchor + utterance quote. */
export function buildTranscriptSegmentEvidenceTarget(input: {
  workspace: string;
  transcript: Pick<Transcript, "id" | "revision" | "segments">;
  callId: string;
  segment: TranscriptSegment;
  title?: string;
}): DecisionEvidenceMenuTarget {
  const startMs = Math.max(0, Math.round(input.segment.startMs));
  const endMs = Math.max(startMs, Math.round(input.segment.endMs));
  const exact = input.segment.text.trim();
  const idx = input.transcript.segments.findIndex((s) => s.segmentId === input.segment.segmentId);
  const prefix = idx > 0 ? adjacentSegmentText(input.transcript.segments, idx, -1) : undefined;
  const suffix = idx >= 0 ? adjacentSegmentText(input.transcript.segments, idx, 1) : undefined;
  const quote = exact
    ? normalizeAnchorQuote({
        exact,
        ...(prefix ? { prefix } : {}),
        ...(suffix ? { suffix } : {}),
      })
    : undefined;

  const anchor: PinnedAnchor = {
    resource: {
      workspace: input.workspace,
      type: TRANSCRIPTION_TRANSCRIPT_RESOURCE,
      id: input.transcript.id,
    },
    anchor: {
      kind: "transcriptSegment",
      callId: input.callId.trim(),
      transcriptRevision: String(input.transcript.revision),
      segmentId: input.segment.segmentId.trim(),
      startMs,
      endMs,
      ...(quote ? { quote } : {}),
    },
    revision: String(input.transcript.revision),
  };

  return {
    anchor,
    ...(quote ? { quote, excerpt: quote.exact } : {}),
    ...(input.title?.trim() ? { title: input.title.trim() } : {}),
    sourceApp: "meet",
  };
}

/** 2. Meeting minutes item -> canonical `minutes` PinnedAnchor + item quote. */
export function buildMinutesItemEvidenceTarget(input: {
  workspace: string;
  summary: Pick<MeetingSummary, "id" | "revision">;
  index: number;
  item: MeetingSummary["structuredResult"][number];
  title?: string;
}): DecisionEvidenceMenuTarget {
  const index = Math.max(0, Math.floor(input.index));
  const revision = Math.max(0, Math.floor(input.summary.revision));
  const firstCite = input.item.evidence?.[0];
  const startMs = Math.max(0, Math.round(firstCite?.startMs ?? 0));
  const endMs = Math.max(startMs, Math.round(firstCite?.endMs ?? 0));
  const segmentId = firstCite?.segmentId?.trim() || `item-${index}`;
  const href = `#/meet/minutes/${encodeURIComponent(input.summary.id)}/${index}/${revision}`;
  const exact = input.item.text?.trim() || "";
  const quote = exact ? normalizeAnchorQuote({ exact }) : undefined;

  const anchor: PinnedAnchor = {
    resource: {
      workspace: input.workspace,
      type: MINUTES_SUMMARY_RESOURCE,
      id: input.summary.id,
    },
    anchor: {
      kind: "minutes",
      item: index,
      revision,
      segmentId,
      startMs,
      endMs,
      href,
      ...(quote ? { quote } : {}),
    },
    revision: String(revision),
  };

  return {
    anchor,
    ...(quote ? { quote, excerpt: quote.exact } : {}),
    ...(input.title?.trim() ? { title: input.title.trim() } : {}),
    sourceApp: "meet",
  };
}
