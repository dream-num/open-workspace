import { randomUUID } from "node:crypto";
import type { ProcessingState, TranscriptSegment } from "@open-workspace/core/call-artifacts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ArtifactPermissions, RecordedMeeting, RecordedMicrophone, RecordingSpeechSource } from "@open-workspace/server-core/call-permissions";
import type { Events } from "@open-workspace/server-core/events";
import type { ModelService, TranscriptResult } from "@open-workspace/server-core/models";
import type { RegionPolicyService } from "@open-workspace/server-core/region";
import type { TaskRun, Tasks } from "@open-workspace/server-core/tasks";
import { mergeWindowPassages } from "./window-passages.ts";
import { revisionOf } from "./revisions.ts";
import type { TranscriptRecord, TranscriptRepository } from "./repository.ts";

export const speechUse = "transcription.speech";
export const followKind = "transcription.recording.follow";
export const followId = (workspace: string, recording: string) => `recording-follow:${encodeURIComponent(workspace)}:${recording}`;
export const processKind = "transcription.transcript.process";
const transcriptResource = (workspace: string, id: string) => ({ workspace, id, type: "transcription.transcript" });
const recordingResource = (workspace: string, id: string) => ({ workspace, id, type: "recording.recording" });
const unavailable = () => new WorkspaceError("not_found", "This transcript is not available.");
const changed = () => new WorkspaceError("conflict", "The recording or its transcript changed during processing.");

const checkpointOf = (part: RecordedMicrophone) => {
  if (part.window !== undefined) return JSON.stringify([part.track, "window", part.window]);
  return part.segment === undefined ? part.track : JSON.stringify([part.track, part.segment]);
};

/** Keep a partially committed track on its original plan across worker restarts or code updates. */
export function pendingMicrophones(meeting: RecordedMeeting, checkpoints: string[]) {
  const completed = new Set(checkpoints);
  const plans = new Map<string, RecordedMicrophone[]>();
  for (const mic of meeting.joinedMicrophones ?? []) plans.set(mic.track, [mic]);
  for (const window of meeting.speechWindows ?? []) {
    const plan = plans.get(window.track);
    if (plan) plan.push(window);
    else plans.set(window.track, [window]);
  }
  for (const part of meeting.microphones) if (completed.has(checkpointOf(part))) plans.delete(part.track);
  const pending: RecordedMicrophone[] = [];
  const usedPlans = new Set<string>();
  for (const part of meeting.microphones) {
    if (completed.has(part.track) || usedPlans.has(part.track)) continue;
    const plan = plans.get(part.track);
    if (plan) usedPlans.add(part.track);
    for (const selected of plan ?? [part]) {
      const key = checkpointOf(selected);
      if (!completed.has(key)) {
        pending.push(selected);
        completed.add(key);
      }
    }
  }
  return pending;
}

export function anchoredSpeech(track: RecordedMicrophone, result: TranscriptResult): TranscriptSegment[] {
  const language = result.language?.trim() || "und";
  const segments = (result.segments ?? []).filter(segment => segment.text.trim() || segment.evidence?.marks?.includes("inaudible"));
  if (!segments.length && result.text.trim()) throw new WorkspaceError("unsupported", "The speech model returned text without recording timestamps.");
  return segments.map((segment, index) => {
    if (!Number.isFinite(segment.start) || !Number.isFinite(segment.end) || segment.start < 0 || segment.end <= segment.start ||
        Math.round(segment.end * 1000) > track.durationMs || Math.round(segment.start * 1000) >= Math.round(segment.end * 1000)) {
      throw new WorkspaceError("unsupported", "The speech model returned a timestamp outside the recorded track.");
    }
    const part = track.segment;
    const segmentId = track.window !== undefined ? `${track.track}:window:${track.window}:${index}` : part === undefined ? `${track.track}:${index}` : `${track.track}:${part}:${index}`;
    // A recognizer's anonymous speaker numbers belong to the submitted object.
    const label = segment.speaker === undefined ? undefined : track.window !== undefined ? `w${track.window + 1}.${segment.speaker}` : part === undefined ? String(segment.speaker) : `${part + 1}.${segment.speaker}`;
    return { segmentId, sourceTrack: track.track, ...(part !== undefined && { sourceSegment: part }), speaker: { endpointId: track.endpoint, ...(label && { label }) },
      startMs: track.offsetMs + Math.round(segment.start * 1000), endMs: track.offsetMs + Math.round(segment.end * 1000), text: segment.text, language: segment.language ?? language,
      ...(segment.evidence && { evidence: segment.evidence }) };
  });
}

export function meetingTranscripts(repository: TranscriptRepository, source: RecordingSpeechSource, permissions: ArtifactPermissions,
  models: ModelService, tasks: Tasks, events: Events, region?: RegionPolicyService) {
  let ready: ((context: ExecutionContext, transcript: string, revision: number) => Promise<void>) | undefined;
  const automaticSource = {
    onReady(listener: NonNullable<typeof ready>) { ready = listener; },
    async eligible(context: ExecutionContext, transcript: string, revision: number) {
      const row = await repository.get(context.workspace, transcript);
      return !!row && row.owner === context.actor.id && row.state === "ready" && row.revision === revision &&
        await source.automatic?.revision(context, row.recordingRef.id) === row.sourceRevision;
    },
  };
  const publish = (context: ExecutionContext, row: TranscriptRecord) => events.publish(context,
    row.state === "ready" ? "transcription.transcript.ready" : "transcription.transcript.changed",
    { transcript: row.id, state: row.state, revision: row.revision }, { subject: row.id });

  permissions.register("transcription.transcript", { async get(workspace, id) {
    const row = await repository.get(workspace, id);
    if (row) return { resource: transcriptResource(workspace, id), owner: row.owner, callId: row.call, revision: row.revision, source: row.recordingRef };
  } });
  permissions.registerJobs("speech", {
    async grant(workspace, taskId) {
      const row = await repository.get(workspace, taskId);
      if (row?.task !== taskId || row.state === "ready") return;
      return { taskId, service: "speech", action: "transcript.create", resource: row.recordingRef, revision: row.sourceRevision, onBehalfOf: row.owner, model: speechUse };
    },
    async regionAllows(context, grant) {
      // The Models service separately checks the selected provider's actual destination, including a fallback.
      if (region) await region.check(context, "process", { service: "transcription", resources: [grant.resource] });
      return true;
    },
  });

  async function stateOf(row: TranscriptRecord): Promise<ProcessingState> {
    if (row.state === "ready") return "ready";
    const task = await tasks.get(row.task);
    if (task?.state === "cancelled") return "cancelled";
    if (!task || task.state === "failed") return row.completedTracks.length ? "partial" : "failed";
    return row.state;
  }
  async function read(context: ExecutionContext, id: string, revision?: number) {
    await permissions.artifact(context, transcriptResource(context.workspace, id), "transcript.read");
    const row = await repository.get(context.workspace, id);
    if (!row) throw unavailable();
    await permissions.artifact(context, row.recordingRef, "recording.read");
    const transcript = await revisionOf({ id, state: await stateOf(row), revision: row.revision, language: row.language, segments: row.segments,
      recordingRef: row.recordingRef, sourceRevision: row.sourceRevision, originalRevision: row.originalRevision, edited: row.edited }, revision, repository, context.workspace);
    return { transcript, call: row.call, ...(row.clock && { clock: row.clock }) };
  }
  async function find(context: ExecutionContext, recording: string, sourceRevision: number) {
    await permissions.artifact(context, recordingResource(context.workspace, recording), "recording.read");
    const row = await repository.forSource(context.workspace, context.actor.id, recording, sourceRevision);
    return row ? { transcript: row.id } : {};
  }
  async function create(context: ExecutionContext, recording: string) {
    const automatic = context.taskId === followId(context.workspace, recording);
    if (automatic && context.taskId) {
      const follow = await tasks.ownedTask(context.taskId, context, "write");
      if (follow?.kind !== followKind || follow.state !== "running") throw new WorkspaceError("forbidden", "The request that started automatic transcription is no longer authorized.");
    }
    const meeting = await source.describe(context, recording);
    if (automatic && await source.automatic?.revision(context, recording) !== meeting.revision) throw changed();
    const owner = context.actor.id, workspace = context.workspace, id = randomUUID();
    const row: TranscriptRecord = { workspace, id, call: meeting.call, owner, task: id, recordingRef: recordingResource(workspace, recording),
      ...(meeting.clock && { clock: meeting.clock }), sourceRevision: meeting.revision, revision: 1, language: "und", state: "queued", segments: [], completedTracks: [] };
    return repository.atomically(async (store) => {
      if (!await store.add(row)) {
        const found = await store.forSource(workspace, owner, recording, meeting.revision);
        if (!found) throw changed();
        return { transcript: found.id };
      }
      await tasks.enqueue(processKind, { transcript: id, ...(automatic && { automatic: true }) }, context, { id, priority: "batch" });
      await publish(context, row);
      return { transcript: id };
    });
  }
  async function process(id: string, run: TaskRun, automatic = false) {
    const { context, signal, task } = run;
    let row = await repository.get(context.workspace, id);
    if (!row || task.kind !== processKind || row.task !== task.id || row.owner !== context.actor.id) throw unavailable();
    if (row.state === "ready") return { transcript: id };
    const { recordingRef, sourceRevision } = row;
    const serviceContext: ExecutionContext = { ...context, actor: { kind: "system", id: "service:speech", name: "Speech" } };
    async function checkTask() {
      signal.throwIfAborted();
      const owned = await tasks.ownedTask(task.id, context, "write");
      if (owned?.state !== "running" || owned.kind !== processKind) throw new WorkspaceError("forbidden", "The speech task no longer has access to this recording.");
      if (automatic && await source.automatic?.revision(context, recordingRef.id) !== sourceRevision) throw changed();
    }
    async function authorize() {
      await checkTask();
      await source.authorize(serviceContext, recordingRef.id, sourceRevision);
    }
    let meeting = await source.describe(context, recordingRef.id);
    if (meeting.revision !== sourceRevision) throw changed();
    if (meeting.needsPreparation) {
      await authorize();
      if (!source.prepare) throw new WorkspaceError("not_configured", "Configure the private recorder to prepare this historical microphone.");
      await source.prepare(serviceContext, recordingRef.id, sourceRevision, signal, checkTask);
      meeting = await source.describe(context, recordingRef.id);
      if (meeting.revision !== sourceRevision || meeting.needsPreparation) throw changed();
    }
    async function commit(current: TranscriptRecord, next: TranscriptRecord) {
      await authorize();
      return repository.atomically(async store => {
        signal.throwIfAborted();
        if (!await store.put(next, current.revision)) throw changed();
        await publish(context, next);
        return next;
      });
    }
    for (const track of pendingMicrophones(meeting, row.completedTracks)) {
      const checkpoint = checkpointOf(track);
      await authorize();
      const bytes = await source.read(serviceContext, recordingRef.id, sourceRevision, track.track, signal, track.window === undefined ? track.segment : { window: track.window });
      const result = await models.transcribe({ use: speechUse, audio: { bytes, mediaType: track.window === undefined ? "audio/ogg" : "audio/flac", durationMs: track.durationMs, authorize }, priority: "batch", signal }, context);
      const heard = anchoredSpeech(track, result);
      const before = track.window === undefined || track.window === 0 ? undefined :
        meeting.speechWindows?.find(p => p.track === track.track && p.window === track.window! - 1);
      const combined = before ? mergeWindowPassages(row.segments, heard, track.track, track.offsetMs, before.offsetMs + before.durationMs) : [...row.segments, ...heard];
      const segments = combined.sort((a, b) => a.startMs - b.startMs || a.segmentId.localeCompare(b.segmentId));
      const languages = new Set(segments.map(segment => segment.language));
      row = await commit(row, { ...row, revision: row.revision + 1, state: "running", language: languages.size === 1 ? segments[0].language : languages.size ? "mul" : "und",
        completedTracks: [...row.completedTracks, checkpoint], segments });
    }
    await commit(row, { ...row, revision: row.revision + 1, state: "ready" });
    return { transcript: id };
  }
  async function notifyOrganizer(context: ExecutionContext, transcript: string) {
    if (!ready) return;
    const row = await repository.get(context.workspace, transcript);
    if (row && await automaticSource.eligible(context, transcript, row.revision)) await ready(context, transcript, row.revision);
  }
  return { create, find, read, notifyOrganizer, automatic: automaticSource, get: async (context: ExecutionContext, id: string, revision?: number) => (await read(context, id, revision)).transcript, process };
}
