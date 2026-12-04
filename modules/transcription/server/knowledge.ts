import type { RecordingView, Transcript, TranscriptMatches, TranscriptSegment } from "@open-workspace/core/call-artifacts";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { NativeKnowledgeSource } from "@open-workspace/server-core/knowledge";
import { productPage, productPassages, productRead } from "@open-workspace/server-core/knowledge-query";
import type { TranscriptRepository } from "./repository.ts";

const type = "transcription.transcript";
export function transcriptKnowledge(registry: CapabilityRegistry, repository: TranscriptRepository, authorization?: Authorization): NativeKnowledgeSource {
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
    const people = segment.speaker.confirmedUserId ? [segment.speaker.confirmedUserId] : [];
    const startedAt = recording ? recording.timeline.startedAt : live!.startedAt;
    const places = recording
      ? [{ type: "rtc.call", id: recording.callId }, { type: "recording.recording", id: recording.id }]
      : [{ type: "rtc.call", id: live!.call }];
    return productPassages({ context, type, id: transcript.id, revision: String(transcript.revision), at: startedAt + segment.startMs,
      href: "#/meet/transcript/" + encodeURIComponent(transcript.id) + "/" + transcript.revision + "?" + new URLSearchParams({ segment: segment.segmentId }),
      places, people, prefix: segment.segmentId,
      fields: [["speech", segment.text]], language: segment.language });
  }
  return {
    module: "transcription", placeTypes: ["rtc.call", "recording.recording"],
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
}
