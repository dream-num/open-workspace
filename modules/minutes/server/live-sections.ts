import { createHash } from "node:crypto";
import type { Transcript } from "@open-workspace/core/call-artifacts";
import type { MeetingSummaryRecord } from "./repository.ts";

/** Use ordered fields so the digest survives database JSON key reordering. */
export function livePrefix(transcript: Transcript, count = transcript.segments.length) {
  if (!transcript.liveSource || !Number.isSafeInteger(count) || count <= 0 || count > transcript.segments.length) return;
  const hash = createHash("sha256");
  hash.update(JSON.stringify([transcript.id, transcript.liveSource.delegation, transcript.liveSource.owner]));
  for (let i = 0; i < count; i++) {
    const s = transcript.segments[i];
    hash.update(JSON.stringify([s.segmentId, s.startMs, s.endMs, s.language, s.text,
      s.sourceTrack, s.speaker.endpointId, s.speaker.label, s.speaker.confirmedUserId]));
  }
  return { count, digest: hash.digest("hex") };
}

export function continuedSection(transcript: Transcript, previous?: MeetingSummaryRecord) {
  const prefix = previous?.livePrefix;
  if (!previous || !prefix || previous.state !== "ready" || prefix.count >= transcript.segments.length) return;
  if (previous.transcriptRef.id !== transcript.id || previous.owner !== transcript.liveSource?.owner
    || previous.sourceRevision >= transcript.revision) return;
  const current = livePrefix(transcript, prefix.count);
  if (!current || current.digest !== prefix.digest) return;
  // Reuse only this owner's previously grounded points. No private edits go back to the provider.
  return {
    segments: transcript.segments.slice(prefix.count),
    points: previous.structuredResult.map(point => ({
      ...point,
      evidence: point.evidence.map(cite => ({ ...cite, transcriptRevision: transcript.revision })),
    })),
  };
}
