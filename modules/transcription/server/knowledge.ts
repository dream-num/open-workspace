import type { RecordingView, Transcript, TranscriptMatches, TranscriptSegment } from "@open-workspace/core/call-artifacts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { normalizeAnchorQuote, type PassageAnchor, type PassageAnchorQuote } from "@open-workspace/core/knowledge";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { MeetingTranscriptSource } from "@open-workspace/server-core/call-permissions";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { IndexedSource, NativeKnowledgeSource } from "@open-workspace/server-core/knowledge";
import { needsProductGrant, productPage, productPassages, productRead, productResources, productRevisions, productSnapshot } from "@open-workspace/server-core/knowledge-query";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { TranscriptRepository } from "./repository.ts";

const type = "transcription.transcript";

export type TranscriptSegmentAnchor = Extract<PassageAnchor, { kind: "transcriptSegment" }>;

/**
 * Builds a normalized `PassageAnchorQuote` (exact excerpt plus up to 32 code points of prefix/suffix context)
 * for one fragment of a transcript segment using surrounding text within the segment or neighboring segments.
 */
export function quoteForTranscriptSegment(
  segments: readonly TranscriptSegment[],
  segment: TranscriptSegment,
  fragmentText: string,
  fragmentStart = 0,
): PassageAnchorQuote | undefined {
  const full = segment.text.trim();
  const exact = fragmentText.trim();
  if (!exact) return undefined;
  const index = segments.findIndex(item => item.segmentId === segment.segmentId);

  let prefix: string | undefined;
  if (fragmentStart > 0) {
    prefix = full.slice(0, fragmentStart);
  } else if (index > 0) {
    for (let i = index - 1; i >= 0; i--) {
      const text = segments[i].text.trim();
      if (text) {
        prefix = text;
        break;
      }
    }
  }

  let suffix: string | undefined;
  if (fragmentStart + fragmentText.length < full.length) {
    suffix = full.slice(fragmentStart + fragmentText.length);
  } else if (index >= 0) {
    for (let i = index + 1; i < segments.length; i++) {
      const text = segments[i].text.trim();
      if (text) {
        suffix = text;
        break;
      }
    }
  }

  return normalizeAnchorQuote({
    exact: fragmentText,
    ...(prefix ? { prefix } : {}),
    ...(suffix ? { suffix } : {}),
  });
}

/** Constructs a canonical `transcriptSegment` `PassageAnchor` independent of meeting minutes (Z.17 E.8, E.9). */
export function buildTranscriptSegmentAnchor(
  transcript: Transcript,
  callId: string,
  segment: TranscriptSegment,
  fragmentText = segment.text,
  fragmentStart = 0,
): TranscriptSegmentAnchor | undefined {
  const trimmedCall = callId.trim();
  const trimmedSegment = segment.segmentId.trim();
  if (!trimmedCall || !trimmedSegment) return undefined;
  const startMs = Math.max(0, Math.round(segment.startMs));
  const endMs = Math.max(startMs, Math.round(segment.endMs));
  const quote = quoteForTranscriptSegment(transcript.segments, segment, fragmentText, fragmentStart);
  return {
    kind: "transcriptSegment",
    callId: trimmedCall,
    transcriptRevision: String(transcript.revision),
    segmentId: trimmedSegment,
    startMs,
    endMs,
    ...(quote ? { quote } : {}),
  };
}

export function transcriptKnowledge(registry: CapabilityRegistry, repository: TranscriptRepository, reader: MeetingTranscriptSource,
  enabled: (workspace: string) => Promise<boolean>, members?: Memberships, authorization?: Authorization): IndexedSource {
  async function open(context: ExecutionContext, id: string) {
    const transcript = await productRead<Transcript>(registry, context, "transcription.transcript.get", { transcript: id });
    if (transcript?.state !== "ready") return;
    if (transcript.recordingRef) {
      const recording = await productRead<RecordingView>(registry, context, "recording.recording.get", { recording: transcript.recordingRef.id });
      if (!recording) return;
      if (recording.drive && (await authorization?.protectedPlaces?.(context.workspace,
        { workspace: context.workspace, type: "drive.file", id: recording.drive.file }))?.length) return;
      return { transcript, recording };
    }
    if (!transcript.liveSource) return;
    return { transcript, live: transcript.liveSource };
  }
  function passages(context: ExecutionContext, source: { transcript: Transcript; recording?: RecordingView; live?: NonNullable<Transcript["liveSource"]> }, segment: TranscriptSegment) {
    const { transcript, recording, live } = source;
    const callId = recording ? recording.callId : live!.call;
    if (!callId.trim()) return [];
    const people = segment.speaker.confirmedUserId ? [segment.speaker.confirmedUserId] : [];
    const startedAt = recording ? recording.timeline.startedAt : live!.startedAt;
    const places = recording
      ? [{ type: "rtc.call", id: recording.callId }, { type: "recording.recording", id: recording.id }]
      : [{ type: "rtc.call", id: live!.call }];
    const baseHits = productPassages({ context, type, id: transcript.id, revision: String(transcript.revision), at: startedAt + segment.startMs,
      href: "#/meet/transcript/" + encodeURIComponent(transcript.id) + "/" + transcript.revision + "?" + new URLSearchParams({ segment: segment.segmentId }),
      places, people, prefix: segment.segmentId,
      fields: [["speech", segment.text]], language: segment.language });
    return baseHits.flatMap(hit => {
      let start = 0;
      try {
        const parsed: unknown = JSON.parse(hit.key);
        if (Array.isArray(parsed) && typeof parsed[2] === "number" && parsed[2] >= 0) start = parsed[2];
      } catch { /* Keep start=0 for single-fragment segments. */ }
      const anchor = buildTranscriptSegmentAnchor(transcript, callId, segment, hit.text, start);
      return anchor ? [{ ...hit, anchor }] : [];
    });
  }
  const original: NativeKnowledgeSource = {
    module: "transcription", placeTypes: ["rtc.call", "recording.recording"],
    // The index dates a whole transcript. A time range within one transcription search needs each segment's start.
    route: input => (input.module === "transcription" || input.type === type) &&
      (input.from !== undefined || input.to !== undefined) ? "native" : "index",
    async search(context, input) {
      if (input.place && (input.place.workspace !== context.workspace || !["rtc.call", "recording.recording"].includes(input.place.type))) return { hits: [] };
      const ids = new Set(await repository.ownedIds(context.workspace, context.actor.id));
      for (const shared of await authorization?.sharedWith(context, type) ?? []) ids.add(shared);
      const pageOut = productPage(context, type, input);
      for (const id of ids) {
        const source = await open(context, id);
        if (!source) continue;
        if (input.place) {
          const match = input.place.type === "rtc.call"
            ? input.place.id === (source.recording?.callId ?? source.live?.call)
            : source.recording !== undefined && input.place.id === source.recording.id;
          if (!match) continue;
        }
        const { transcript } = source;
        let cursor: string | undefined;
        do {
          const page = await productRead<TranscriptMatches>(registry, context, "transcription.transcript.search", {
            transcript: id, revision: transcript.revision, query: input.query.slice(0, 500), limit: 50, ...(cursor && { cursor }),
          });
          if (!page) break;
          for (const segment of page.segments) pageOut.add(passages(context, source, segment));
          cursor = page.nextCursor;
        } while (cursor);
      }
      return pageOut.finish();
    },
    async get(context, resource, key) {
      if (resource.workspace !== context.workspace || resource.type !== type) return;
      let parts: unknown;
      try { parts = JSON.parse(key); } catch { return; }
      if (!Array.isArray(parts) || typeof parts[0] !== "string") return;
      const source = await open(context, resource.id);
      const segment = source?.transcript.segments.find(item => item.segmentId === parts[0]);
      return segment && source && passages(context, source, segment).find(hit => hit.key === key);
    },
  };
  return {
    module: "transcription", original,
    events: ["transcription.transcript.ready", "transcription.transcript.corrected", "transcription.transcript.filed", "recording.recording.deleted"],
    existing: productResources(type, repository.listForIndex),
    async affected(event) {
      const { transcript } = event.data as { transcript?: string };
      return transcript ? [{ workspace: event.workspace, type, id: transcript }] : [];
    },
    affectedPlaces(event) {
      const { recording } = event.data as { recording?: string };
      return recording ? [{ workspace: event.workspace, type: "recording.recording", id: recording }] : [];
    },
    async read(resource) {
      if (resource.type !== type || resource.source) return;
      const row = await repository.get(resource.workspace, resource.id);
      if (!row || row.state !== "ready") return;
      const member = (await members?.of(row.owner))?.find(item => item.id === resource.workspace);
      if (members && !member) return;
      const context: ExecutionContext = { workspace: resource.workspace, role: member?.role, actor: { kind: "person", id: row.owner, name: row.owner },
        scopes: ["read"], channel: "automation", requestId: "knowledge.index:" + row.id };
      const source = await open(context, row.id);
      if (!source) return;
      const snapshot = productSnapshot(resource, source.transcript.segments.flatMap(segment => passages(context, source, segment)));
      if (snapshot && source.recording?.drive) snapshot.places.push({ workspace: row.workspace, type: "drive.file", id: source.recording.drive.file });
      return snapshot;
    },
    readableRevisions: productRevisions(type, enabled, async (context, resource, mode) => {
      if (resource.source) return;
      const { transcript } = await reader.read(context, resource.id);
      if (transcript.state !== "ready") return;
      const recording = transcript.recordingRef?.id;
      if (recording && (await authorization?.protectedPlaces?.(resource.workspace, { workspace: resource.workspace, type: "drive.file", id: recording }))?.length) return;
      if (needsProductGrant(context)) {
        if (!await registry.admitRead("transcription.transcript.get", { transcript: resource.id }, context, mode)) return;
        if (recording && !await registry.admitRead("recording.recording.get", { recording }, context, mode)) return;
      }
      return String(transcript.revision);
    }),
  };
}
