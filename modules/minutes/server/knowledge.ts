import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import type { SourcePassage } from "@open-workspace/core/knowledge";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { ArtifactPermissions, MeetingTranscriptSource } from "@open-workspace/server-core/call-permissions";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ExtractionPoint, IndexedSource } from "@open-workspace/server-core/knowledge";
import { needsProductGrant } from "@open-workspace/server-core/knowledge-query";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Tasks } from "@open-workspace/server-core/tasks";
import type { MeetingSummaryRecord, MeetingSummaryRepository } from "./repository.ts";

const type = "minutes.summary";
const ref = (workspace: string, id: string): ResourceRef => ({ workspace, type, id });

/** Both indexing and reading respect the recording and transcript underlying the current summary. */
export function minutesPassages(store: MeetingSummaryRepository, reader: MeetingTranscriptSource, permissions: ArtifactPermissions,
  members: Memberships, tasks: Tasks, enabled: (workspace: string) => Promise<boolean>, registry: CapabilityRegistry,
  expertise: (workspace: string) => Promise<boolean | undefined>, followThrough: IndexedSource["followThrough"]): IndexedSource {
  async function current(row: MeetingSummaryRecord, context: ExecutionContext, mode?: "candidate") {
    if (row.state !== "ready" || !await enabled(context.workspace)) return;
    try {
      await permissions.artifact(context, ref(row.workspace, row.id), "minutes.read");
      const { transcript } = await reader.read(context, row.transcriptRef.id);
      if (transcript.state === "ready" && transcript.revision === row.sourceRevision &&
        (!needsProductGrant(context) || await registry.admitRead("minutes.summary.get", { summary: row.id }, context, mode))) return transcript;
    } catch (error) {
      if (!isWorkspaceError(error) || !["not_found", "forbidden", "conflict", "not_enabled", "unauthorized"].includes(error.code)) throw error;
    }
  }
  const revision = (row: MeetingSummaryRecord) => String(row.revision);
  return {
    module: "minutes", projectionVersion: "graph-1",
    followThrough,
    events: ["minutes.summary.ready", "minutes.summary.edited", "transcription.transcript.ready", "transcription.transcript.corrected", "recording.recording.deleted"],
    async affected(event) {
      if (event.type.startsWith("minutes.summary.")) return event.subject ? [ref(event.workspace, event.subject)] : [];
      const data = event.data as { transcript?: string; call?: string };
      if (!data.transcript && !data.call) return [];
      const result: ResourceRef[] = [];
      let after: string | undefined;
      do {
        const ids = await store.listForIndex(event.workspace, after, 100, data.transcript, data.call);
        result.push(...ids.map(id => ref(event.workspace, id)));
        after = ids.length === 100 ? ids.at(-1) : undefined;
      } while (after);
      return result;
    },
    async existing(workspace, after, limit) {
      const ids = await store.listForIndex(workspace, after, limit + 1);
      return { resources: ids.slice(0, limit).map(id => ref(workspace, id)), ...(ids.length > limit && { nextCursor: ids[limit - 1] }) };
    },
    async read(resource) {
      if (resource.type !== type || resource.source) return;
      const row = await store.get(resource.workspace, resource.id);
      if (!row || row.state !== "ready") return;
      const member = (await members.of(row.owner)).find(item => item.id === resource.workspace);
      if (!member) return;
      const context: ExecutionContext = { workspace: resource.workspace, role: member.role, actor: { kind: "person", id: row.owner, name: row.owner },
        scopes: ["read"], channel: "automation", requestId: "knowledge.index:" + row.id };
      const transcript = await current(row, context);
      if (!transcript) return;
      const meeting = { workspace: row.workspace, type: "rtc.call", id: row.call };
      const points = new Map<string, ExtractionPoint>();
      const passages: SourcePassage[] = [];
      const confirmed = new Map((await expertise(row.workspace) ? transcript.segments : []).filter(segment => segment.speaker.confirmedUserId).map(segment => [segment.segmentId, segment]));
      const confirmedSpeech = [];
      const task = await tasks.get(row.task);
      let updatedAt = task?.endedAt ?? task?.createdAt ?? 0;
      for (const [item, point] of row.structuredResult.entries()) {
        const citation = point.evidence[0];
        if (!citation || !point.text.trim()) continue;
        const key = String(item), owner = point.assigneeId ?? point.suggestedOwner?.user;
        const href = "#/meet/minutes/" + encodeURIComponent(row.id) + "/" + item + "/" + row.revision;
        const anchor = (evidence: typeof citation, index = 0) => ({ kind: "minutes" as const, item, revision: row.revision,
          segmentId: evidence.segmentId, startMs: evidence.startMs, endMs: evidence.endMs, href: index ? href + "/" + index : href });
        for (const [index, evidence] of point.evidence.entries()) {
          const segment = confirmed.get(evidence.segmentId);
          if (!segment?.speaker.confirmedUserId || !segment.text.trim()) continue;
          confirmed.delete(segment.segmentId);
          confirmedSpeech.push({ passageKey: key, segmentId: segment.segmentId, speaker: segment.speaker.confirmedUserId, text: segment.text, anchor: anchor(evidence, index) });
        }
        if (point.kind === "decision") points.set(key, { kind: "Decision" });
        if (point.kind === "action") {
          const ownerSegment = point.assigneeId ? undefined : point.suggestedOwner?.segmentId;
          const selected = ownerSegment ? point.evidence.findIndex(e => e.segmentId === ownerSegment) : -1;
          const assignee = owner && !point.ownerCleared ? { id: owner, anchor: selected > 0 ? anchor(point.evidence[selected], selected) : undefined } : undefined;
          points.set(key, { kind: "ActionItem", assignee });
        }
        if (point.edited) updatedAt = Math.max(updatedAt, point.edited.at);
        passages.push({ key, text: point.text, language: transcript.language || "und", anchor: anchor(citation) });
      }
      return { resource, places: [meeting], passages, confirmedSpeech, updatedAt, revision: revision(row),
        links: [{ subject: "Document", relation: "followsFrom", target: { type: "Meeting", resource: meeting } }],
        extraction: { subject: { type: "Meeting", resource: meeting }, points } };
    },
    async readableRevisions(context, resources, mode) {
      const readable = new Map<string, string | undefined>();
      for (const resource of resources) {
        if (resource.type !== type || resource.workspace !== context.workspace || resource.source || readable.has(resource.id)) continue;
        const row = await store.get(context.workspace, resource.id);
        readable.set(resource.id, row && await current(row, context, mode) ? revision(row) : undefined);
      }
      return resources.map(resource => resource.type === type && resource.workspace === context.workspace && !resource.source ? readable.get(resource.id) : undefined);
    },
  };
}
