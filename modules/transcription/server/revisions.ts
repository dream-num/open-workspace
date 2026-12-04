import type { Transcript, TranscriptSegment } from "@open-workspace/core/call-artifacts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ArtifactPermissions } from "@open-workspace/server-core/call-permissions";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { TranscriptRepository, TranscriptStore } from "./repository.ts";

interface Change { text?: string; confirmedUserId?: string | null }
function corrected(segment: TranscriptSegment, text: string, confirmedUserId?: string) {
  const speaker = { ...segment.speaker };
  if (confirmedUserId) speaker.confirmedUserId = confirmedUserId;
  else delete speaker.confirmedUserId;
  return { ...segment, text, speaker };
}

/** Only completed revisions are public. Limit the journal to the same latest row the caller actually read. */
export async function revisionOf(current: Transcript, requested: number | undefined, storage: TranscriptStore, workspace: string): Promise<Transcript> {
  if (current.state !== "ready") {
    if (requested !== undefined) throw new WorkspaceError("not_found", "This completed transcript revision is unavailable.");
    return current;
  }
  const latestRevision = current.revision, originalRevision = current.originalRevision ?? latestRevision;
  const revision = requested ?? latestRevision;
  if (!Number.isSafeInteger(revision) || revision < originalRevision || revision > latestRevision) throw new WorkspaceError("not_found", "This completed transcript revision is unavailable.");
  const result = { ...current, revision, latestRevision, originalRevision };
  if (revision === latestRevision) return result;
  const changes = await storage.changesAfter(workspace, current.id, revision, latestRevision);
  const segments = current.segments.slice(), indices = new Map(segments.map((s, i) => [s.segmentId, i]));
  if (changes.length !== latestRevision - revision) throw new WorkspaceError("unavailable", "The transcript history is incomplete.");
  for (const [index, { revision: changedAt, previous }] of changes.entries()) {
    const at = indices.get(previous.segmentId);
    if (changedAt !== latestRevision - index || at === undefined) throw new WorkspaceError("unavailable", "The transcript history is incomplete.");
    segments[at] = corrected(segments[at], previous.text, previous.confirmedUserId);
    result.edited = previous.edited;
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
