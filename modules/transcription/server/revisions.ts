import type { Transcript, TranscriptSegment } from "@open-workspace/core/call-artifacts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ArtifactPermissions } from "@open-workspace/server-core/call-permissions";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { LiveSection, TranscriptRepository, TranscriptStore } from "./repository.ts";

interface Change { text?: string; confirmedUserId?: string | null }
function corrected(segment: TranscriptSegment, text: string, confirmedUserId?: string) {
  const speaker = { ...segment.speaker };
  if (confirmedUserId) speaker.confirmedUserId = confirmedUserId;
  else delete speaker.confirmedUserId;
  return { ...segment, text, speaker };
}

/** Only completed revisions are public. Appends have no edit journal entries.
 * Walk the human revisions of each completed section to undo corrections. */
export async function revisionOf(current: Transcript, requested: number | undefined, storage: Pick<TranscriptStore, "changesAfter">,
  workspace: string, sections: LiveSection[] = []): Promise<Transcript> {
  if (current.state !== "ready" && requested === undefined) return current;
  const latestRevision = current.revision;
  const revision = requested ?? latestRevision;
  const prior = current.liveSource && sections.find(s => revision >= s.first && revision <= s.last);
  const originalRevision = prior?.first ?? current.originalRevision ?? latestRevision;
  if (!Number.isSafeInteger(revision) || revision < originalRevision || revision > latestRevision || (!prior && current.state !== "ready")) {
    throw new WorkspaceError("not_found", "This completed transcript revision is unavailable.");
  }
  const result = { ...current, revision, latestRevision, originalRevision };
  if (revision === latestRevision) return result;
  const changes = await storage.changesAfter(workspace, current.id, revision, latestRevision);
  const segments = current.segments.slice(), indices = new Map(segments.map((s, i) => [s.segmentId, i]));
  const incomplete = () => new WorkspaceError("unavailable", "The transcript history is incomplete.");
  const ranges = sections.map(({ first, last }) => ({ first, last }));
  if (current.state === "ready") ranges.push({ first: current.originalRevision ?? latestRevision, last: latestRevision });
  let index = 0;
  for (const { first, last } of ranges.reverse()) {
    for (let at = last; at > Math.max(first, revision); at--) {
      const change = changes[index++];
      if (!change || change.revision !== at) throw incomplete();
      const { previous } = change;
      const position = indices.get(previous.segmentId);
      if (position === undefined) throw incomplete();
      segments[position] = corrected(segments[position], previous.text, previous.confirmedUserId);
      result.edited = previous.edited;
    }
  }
  if (index !== changes.length) throw incomplete();
  if (prior && current.liveSource) {
    if (prior.count > segments.length) throw incomplete();
    segments.length = prior.count;
    result.state = "ready";
    result.language = prior.language;
    result.liveSource = { ...current.liveSource, endedAt: prior.endedAt };
  }
  return { ...result, segments };
}

export async function editPassage(repository: TranscriptRepository, permissions: ArtifactPermissions, events: Events, memberships: Memberships | undefined,
  context: ExecutionContext, id: string, expectedRevision: number, segmentId: string, change: Change) {
  const text = change.text?.trim();
  if (text === "" || (text === undefined && change.confirmedUserId === undefined)) throw new WorkspaceError("invalid_input", "Enter corrected words or choose a speaker.");
  const workspace = context.workspace;
  return repository.editAtomically(async store => {
    await permissions.artifact(context, { workspace, type: "transcription.transcript", id }, "transcript.edit");
    const row = await store.get(workspace, id);
    if (!row) throw new WorkspaceError("not_found", "This transcript is unavailable.");
    if (row.recordingRef) await permissions.artifact(context, row.recordingRef, "recording.read");
    const conflict = () => new WorkspaceError("conflict", "Reopen the latest transcript before correcting a passage.");
    if (row.state !== "ready" || expectedRevision !== row.revision) throw conflict();
    const index = row.segments.findIndex(s => s.segmentId === segmentId);
    if (index < 0) throw new WorkspaceError("invalid_input", "This passage does not exist in the transcript.");
    const previous = row.segments[index];
    if (change.confirmedUserId) {
      const members = await memberships?.roles?.(workspace, [change.confirmedUserId]);
      if (!members?.has(change.confirmedUserId)) throw new WorkspaceError("invalid_input", "Choose a current member of this organization.");
    }
    const chosen = change.confirmedUserId === undefined ? previous.speaker.confirmedUserId : change.confirmedUserId ?? undefined;
    const words = text ?? previous.text;
    if (words === previous.text && chosen === previous.speaker.confirmedUserId) return { transcript: id, revision: row.revision };
    const revision = row.revision + 1, segments = row.segments.slice();
    segments[index] = corrected(previous, words, chosen);
    if (!await store.put({ ...row, segments, revision, originalRevision: row.originalRevision ?? row.revision, edited: { by: context.actor.id, at: Date.now() } }, expectedRevision)) throw conflict();
    await store.remember(workspace, id, revision, { segmentId, text: previous.text, confirmedUserId: previous.speaker.confirmedUserId, edited: row.edited });
    await events.publish(context, "transcription.transcript.corrected", { transcript: id, revision }, { subject: id });
    return { transcript: id, revision };
  });
}
