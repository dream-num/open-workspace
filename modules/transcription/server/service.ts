import { randomUUID } from "node:crypto";
import type { ProcessingState, TranscriptDriveFile, TranscriptSegment } from "@open-workspace/core/call-artifacts";
import type { LiveTranscriptSource } from "@open-workspace/core/call-agent";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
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

export function liveTranscriptWriter(repository: Pick<TranscriptRepository, "atomically" | "forCall">, publish: (row: TranscriptRecord) => Promise<unknown>) {
  // A burst of final captions must not spend the optimistic retry budget fighting
  // other speakers in the same process. Order the end-of-call barrier on this queue too.
  const liveWrites = new Map<string, Promise<void>>();
  function inCallOrder(workspace: string, call: string, operation: () => Promise<void>) {
    const key = JSON.stringify([workspace, call]);
    const before = liveWrites.get(key) ?? Promise.resolve();
    const next = before.then(operation, operation).finally(() => {
      if (liveWrites.get(key) === next) liveWrites.delete(key);
    });
    liveWrites.set(key, next);
    return next;
  }

  /** Appends one recognized passage to the host's kept live transcript for a call (MA2; AGH-114). */
  async function appendLive(workspace: string, liveSource: LiveTranscriptSource, segment: TranscriptSegment) {
    return inCallOrder(workspace, liveSource.call, () => savePassage(workspace, liveSource, segment));
  }
  async function savePassage(workspace: string, liveSource: LiveTranscriptSource, segment: TranscriptSegment) {
    // A different worker can still win the optimistic update.
    for (let attempt = 0; attempt < 8; attempt++) {
      const saved = await repository.atomically(async (store) => {
        const existing = await store.forLive(workspace, liveSource.call, liveSource.delegation);
        if (!existing) {
          const created: TranscriptRecord = {
            workspace, id: randomUUID(), call: liveSource.call, owner: liveSource.owner, task: "",
            source: "live", liveSource: { ...liveSource }, sourceRevision: 1, revision: 1,
            language: segment.language, state: "running", segments: [segment], completedTracks: [],
          };
          if (!await store.add(created)) return false;
          await publish(created);
          return true;
        }
        if (existing.segments.some((each) => each.segmentId === segment.segmentId)) return true;
        // Hearing can be turned off and on within one appointment. Keep the first
        // time origin so the next passage does not jump ahead of earlier speakers.
        const original = existing.liveSource!;
        // A final caption from a closed interval must not reopen it.
        const closed = original.endedAt ?? existing.sections?.at(-1)?.endedAt;
        if (closed !== undefined && liveSource.startedAt + segment.startMs <= closed) return true;
        const startedAt = original.startedAt;
        const offset = liveSource.startedAt - startedAt;
        const passage = offset > 0
          ? { ...segment, startMs: segment.startMs + offset, endMs: segment.endMs + offset }
          : segment;
        const segments = existing.segments.slice();
        let low = 0, high = segments.length;
        while (low < high) {
          const mid = (low + high) >>> 1;
          const other = segments[mid];
          if ((other.startMs - passage.startMs || other.segmentId.localeCompare(passage.segmentId)) <= 0) low = mid + 1;
          else high = mid;
        }
        segments.splice(low, 0, passage);
        const language = existing.language === passage.language ? passage.language : "mul";
        const nextSource: LiveTranscriptSource = { ...original, ...liveSource, startedAt };
        delete nextSource.endedAt;
        const next: TranscriptRecord = { ...existing, source: "live", liveSource: nextSource, revision: existing.revision + 1, state: "running", language, segments };
        if (original.endedAt !== undefined) {
          next.sections = [...existing.sections ?? [], {
            first: existing.originalRevision ?? existing.revision, last: existing.revision,
            count: existing.segments.length, endedAt: original.endedAt, language: existing.language,
          }];
          delete next.originalRevision;
        }
        if (!await store.put(next, existing.revision)) return false;
        await publish(next);
        return true;
      });
      if (saved) return;
      await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
    }
    throw new WorkspaceError("conflict", "Could not save the live passage after concurrent transcript updates.");
  }
  /** Marks running live transcripts of a call ready once note-taking stops or the call ends (AGH-114). */
  async function finalizeLive(workspace: string, call: string, endedAt = Date.now(), delegation?: string) {
    return inCallOrder(workspace, call, () => finishTranscripts(workspace, call, endedAt, delegation));
  }
  async function finishTranscripts(workspace: string, call: string, endedAt: number, delegation?: string) {
    const rows = await repository.forCall(workspace, call);
    for (const row of rows) {
      if (row.state === "ready" || (delegation && row.liveSource?.delegation !== delegation)) continue;
      for (let attempt = 0; attempt < 8; attempt++) {
        const saved = await repository.atomically(async (store) => {
          const current = await store.get(workspace, row.id);
          if (!current || current.state === "ready" || !current.liveSource) return true;
          // A replay of the previous stop can arrive after note-taking resumed.
          const last = current.segments.at(-1);
          if (last && current.liveSource.startedAt + last.startMs > endedAt) return true;
          const next: TranscriptRecord = {
            ...current, state: "ready", revision: current.revision + 1,
            liveSource: { ...current.liveSource, endedAt: Math.max(current.liveSource.startedAt, endedAt) },
          };
          if (!await store.put(next, current.revision)) return false;
          await publish(next);
          return true;
        });
        if (saved) break;
        if (attempt === 7) throw new WorkspaceError("conflict", "Could not finalize the live transcript after concurrent updates.");
        await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
      }
    }
  }

  return { appendLive, finalizeLive };
}

export function meetingTranscripts(repository: TranscriptRepository, source: RecordingSpeechSource, permissions: ArtifactPermissions,
  models: ModelService, tasks: Tasks, events: Events, region?: RegionPolicyService) {
  let ready: ((context: ExecutionContext, transcript: string, revision: number) => Promise<void>) | undefined;
  const automaticSource = {
    onReady(listener: NonNullable<typeof ready>) { ready = listener; },
    async eligible(context: ExecutionContext, transcript: string, revision: number) {
      const row = await repository.get(context.workspace, transcript);
      return !!row && !!row.recordingRef && row.owner === context.actor.id && row.state === "ready" && row.revision === revision &&
        await source.automatic?.revision(context, row.recordingRef.id) === row.sourceRevision;
    },
  };
  const systemContext = (workspace: string): ExecutionContext => ({ workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID() });
  const publish = (context: ExecutionContext, row: TranscriptRecord) => events.publish(context,
    row.state === "ready" ? "transcription.transcript.ready" : "transcription.transcript.changed",
    { transcript: row.id, state: row.state, revision: row.revision }, { subject: row.id });

  permissions.register("transcription.transcript", { async get(workspace, id) {
    const row = await repository.get(workspace, id);
    if (!row) return;
    const origin = row.recordingRef ?? { workspace, type: row.liveSource?.origin.type ?? "rtc.call", id: row.liveSource?.origin.id ?? row.call };
    return { resource: transcriptResource(workspace, id), owner: row.owner, callId: row.call, revision: row.revision, source: origin };
  } });
  permissions.registerJobs("speech", {
    async grant(workspace, taskId) {
      const row = await repository.get(workspace, taskId);
      if (!row?.recordingRef || row.task !== taskId || row.state === "ready") return;
      return { taskId, service: "speech", action: "transcript.create", resource: row.recordingRef, revision: row.sourceRevision, onBehalfOf: row.owner, model: speechUse };
    },
    async regionAllows(context, grant) {
      // The Models service separately checks the selected provider's actual destination, including a fallback.
      if (region) await region.check(context, "process", { service: "transcription", resources: [grant.resource] });
      return true;
    },
  });

  async function stateOf(row: TranscriptRecord): Promise<ProcessingState> {
    if (row.state === "ready" || row.source === "live" || row.liveSource) return row.state;
    const task = await tasks.get(row.task);
    if (task?.state === "cancelled") return "cancelled";
    if (!task || task.state === "failed") return row.completedTracks.length ? "partial" : "failed";
    return row.state;
  }
  async function read(context: ExecutionContext, id: string, revision?: number) {
    await permissions.artifact(context, transcriptResource(context.workspace, id), "transcript.read");
    const row = await repository.get(context.workspace, id);
    if (!row) throw unavailable();
    if (row.recordingRef) await permissions.artifact(context, row.recordingRef, "recording.read");
    const transcript = await revisionOf({ id, source: row.source ?? (row.liveSource ? "live" : "recording"),
      ...(row.recordingRef ? { recordingRef: row.recordingRef } : {}), ...(row.liveSource ? { liveSource: row.liveSource } : {}),
      ...(row.driveFile ? { driveFile: row.driveFile } : {}),
      state: await stateOf(row), revision: row.revision, language: row.language, segments: row.segments,
      sourceRevision: row.sourceRevision, originalRevision: row.originalRevision, edited: row.edited }, revision, repository, context.workspace, row.sections);
    return { transcript, call: row.call, ...(row.clock && { clock: row.clock }) };
  }
  async function find(context: ExecutionContext, input: { recording?: string; sourceRevision?: number; call?: string }) {
    if (input.call) {
      const rows = await repository.forCall(context.workspace, input.call);
      for (const row of rows) {
        try {
          await permissions.artifact(context, transcriptResource(context.workspace, row.id), "transcript.read");
          return { transcript: row.id };
        } catch (error) {
          if (isWorkspaceError(error) && (error.code === "forbidden" || error.code === "not_found")) continue;
          throw error;
        }
      }
      return {};
    }
    if (!input.recording || input.sourceRevision === undefined) throw new WorkspaceError("invalid_input", "Name a recording with its source revision, or a call.");
    await permissions.artifact(context, recordingResource(context.workspace, input.recording), "recording.read");
    const row = await repository.forSource(context.workspace, context.actor.id, input.recording, input.sourceRevision);
    return row ? { transcript: row.id } : {};
  }

  const { appendLive, finalizeLive } = liveTranscriptWriter(repository, row => publish(systemContext(row.workspace), row));

  async function create(context: ExecutionContext, recording: string) {
    const automatic = context.taskId === followId(context.workspace, recording);
    if (automatic && context.taskId) {
      const follow = await tasks.ownedTask(context.taskId, context, "write");
      if (follow?.kind !== followKind || follow.state !== "running") throw new WorkspaceError("forbidden", "The request that started automatic transcription is no longer authorized.");
    }
    const meeting = await source.describe(context, recording);
    if (automatic && await source.automatic?.revision(context, recording) !== meeting.revision) throw changed();
    const owner = context.actor.id, workspace = context.workspace, id = randomUUID();
    const row: TranscriptRecord = { workspace, id, call: meeting.call, owner, task: id, source: "recording", recordingRef: recordingResource(workspace, recording),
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
    if (!row || !row.recordingRef || task.kind !== processKind || row.task !== task.id || row.owner !== context.actor.id) throw unavailable();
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
  async function recordDriveFile(context: ExecutionContext, id: string, driveFile: TranscriptDriveFile) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const saved = await repository.atomically(async (store) => {
        const current = await store.get(context.workspace, id);
        if (!current) return undefined;
        if (current.driveFile?.file === driveFile.file && current.driveFile?.name === driveFile.name && current.driveFile?.folder === driveFile.folder) return current;
        // Keep revision unchanged so transcript correction history (transcription_corrections) stays contiguous.
        const next: TranscriptRecord = { ...current, driveFile };
        if (!await store.put(next, current.revision)) return false;
        await events.publish(context, "transcription.transcript.filed", { transcript: id, file: driveFile.file, revision: next.revision }, { subject: id });
        return next;
      });
      if (saved) return saved;
      if (saved === undefined) return undefined;
    }
    return undefined;
  }
  async function notifyOrganizer(context: ExecutionContext, transcript: string) {
    if (!ready) return;
    const row = await repository.get(context.workspace, transcript);
    if (row && await automaticSource.eligible(context, transcript, row.revision)) await ready(context, transcript, row.revision);
  }
  return { create, find, read, appendLive, finalizeLive, recordDriveFile, notifyOrganizer, automatic: automaticSource, get: async (context: ExecutionContext, id: string, revision?: number) => (await read(context, id, revision)).transcript, process };
}
