import { createHash } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ArtifactPermissions, RecordedMicrophone, RecordingSpeechSource } from "@open-workspace/server-core/call-permissions";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { RecordingRecord, RecordingRepository } from "./repository.ts";
import { prepareHistoricalMicrophone, type HistoricalMicrophone, type HistoricalPreparation } from "./historical-speech.ts";
import { FILE_LIMIT, JOIN_LIMIT_MS, verifiedWindows } from "./speech-windows.ts";
import { interrupted } from "./continuity.ts";

const missing = () => new WorkspaceError("not_found", "This recording is not available.");
function microphoneSources(recording: RecordingRecord, allowPreparation = false) {
  const historical: HistoricalMicrophone[] = [];
  const partial = recording.state === "partial";
  if (!partial && recording.state !== "ready") throw new WorkspaceError("conflict", "Finish recording before transcribing its microphone tracks.");
  const microphones: RecordedMicrophone[] = [], joinedMicrophones: RecordedMicrophone[] = [], speechWindows: RecordedMicrophone[] = [];
  for (const track of recording.tracks) {
    if (track.source !== "microphone" || track.kind !== "audio") continue;
    if (!track.endpoint) {
      if (partial) continue;
      throw new WorkspaceError("unsupported", "The recording does not identify the microphone endpoint.");
    }
    const objects = new Map(recording.objects.filter(item => item.track === track.id).map(item => [item.name, item]));
    const parts: RecordedMicrophone[] = [];
    const seen = new Set<number>(), names = new Set<string>();
    let previousEnd = 0, missingObject = false, oversized = false;
    for (const segment of track.segments) {
      if (!Number.isSafeInteger(segment.index) || segment.index < 0 || seen.has(segment.index) ||
          !Number.isSafeInteger(segment.startMs) || segment.startMs < previousEnd ||
          !Number.isSafeInteger(segment.endMs) || segment.endMs < segment.startMs) {
        throw new WorkspaceError("unsupported", "The recording has ambiguous microphone segments.");
      }
      previousEnd = segment.endMs;
      seen.add(segment.index);
      if (segment.state !== "valid") {
        if (partial) continue;
        throw new WorkspaceError("unsupported", "A complete recording contains an interrupted microphone segment.");
      }
      if (!segment.object) continue;
      const object = objects.get(segment.object);
      if (!object) {
        if (!partial) throw new WorkspaceError("unsupported", "A stored microphone segment is missing.");
        missingObject = true;
        continue;
      }
      if (object.mediaType !== "audio/ogg" || !Number.isSafeInteger(object.size) || object.size <= 0 ||
          object.durationMs <= 0 || segment.endMs - segment.startMs !== object.durationMs || names.has(object.name)) {
        throw new WorkspaceError("unsupported", "A stored microphone segment has unusable timing or audio.");
      }
      names.add(object.name);
      if (object.size > FILE_LIMIT || object.durationMs > JOIN_LIMIT_MS) {
        oversized = true;
        continue;
      }
      parts.push({ track: track.id, endpoint: track.endpoint, segment: segment.index, object: object.name, offsetMs: segment.startMs, durationMs: object.durationMs });
    }
    const valid = track.segments.filter(segment => segment.state === "valid").length;
    const object = track.object && objects.get(track.object);
    // A legacy joined object can account for missing part bindings only when no capture gap was collapsed.
    const [first] = track.segments;
    const continuous = track.segments.every((segment, index, all) => segment.state === "valid" && segment.endMs > segment.startMs &&
      (index === 0 || segment.startMs === all[index - 1].endMs));
    // A ready recording with one original track can retain the muxer's measured codec padding.
    const singleOriginal = !partial && !parts.length && track.segments.length === 1;
    const safeSpan = first && continuous &&
      track.segments.every((part, index) => index === 0 || part.index === track.segments[index - 1].index + 1) &&
      !interrupted(recording, track, first.startMs, previousEnd);
    const joined = !missingObject && safeSpan && object && !names.has(object.name) && object.mediaType === "audio/ogg" && object.size > 0 && object.size <= FILE_LIMIT &&
        object.durationMs > 0 && object.durationMs <= JOIN_LIMIT_MS && Number.isSafeInteger(object.durationMs) &&
        (singleOriginal || object.durationMs === previousEnd - first.startMs)
      ? { track: track.id, endpoint: track.endpoint, object: object.name, offsetMs: first.startMs, durationMs: object.durationMs } : undefined;
    const completeBindings = names.size === valid && names.size > 0;
    const span = first ? previousEnd - first.startMs : 0;
    const onlyOriginal = track.state === "ended" && object && [...objects.values()].filter(item => !item.speech).length === 1 &&
      track.segments.every(segment => !segment.object || segment.object === object.name) &&
      Number.isSafeInteger(object.size) && object.size > 0 && Number.isSafeInteger(object.durationMs) && object.durationMs > 0 &&
      /^[0-9a-f]{64}$/.test(object.sha256) && Math.abs(object.durationMs - span) <= 120;
    const windows = !missingObject && safeSpan && object && object.mediaType === "audio/ogg" &&
        (completeBindings || singleOriginal || onlyOriginal) && (object.durationMs > JOIN_LIMIT_MS || object.size > FILE_LIMIT) &&
        Math.abs(object.durationMs - span) <= 120 * track.segments.length
      ? verifiedWindows(recording.objects, object, track.id, track.endpoint, first.startMs, span) : [];
    if (windows.length) {
      speechWindows.push(...windows);
      microphones.push(...(completeBindings && !oversized ? parts : windows));
    } else if (completeBindings && !oversized) {
      microphones.push(...parts);
      if (joined && parts.length > 1) joinedMicrophones.push(joined);
    } else if (joined) {
      microphones.push(joined);
    } else if (allowPreparation && onlyOriginal && safeSpan && !missingObject && object.mediaType === "audio/ogg" &&
        (object.size > FILE_LIMIT || object.durationMs > JOIN_LIMIT_MS) && ![...objects.values()].some(item => item.speech)) {
      historical.push({ object, endpoint: track.endpoint, offset: first.startMs, span });
    } else if (partial) {
      microphones.push(...parts);
    } else {
      throw new WorkspaceError("unsupported", "The complete microphone is missing verified audio or continuous timestamps.");
    }
  }
  if (!microphones.length && !historical.length) throw new WorkspaceError("unsupported", "This recording contains no complete microphone audio with usable timestamps.");
  return { historical, microphones, ...(joinedMicrophones.length ? { joinedMicrophones } : {}), ...(speechWindows.length ? { speechWindows } : {}) };
}

export function recordingSpeechSource(repository: RecordingRepository, permissions: Pick<ArtifactPermissions, "artifact" | "job">, blobs?: Pick<BlobStorage, "read">, preparation?: HistoricalPreparation): RecordingSpeechSource {
  const ref = (workspace: string, id: string) => ({ workspace, type: "recording.recording", id });
  async function load(context: ExecutionContext, id: string) {
    const record = await repository.get(context.workspace, id);
    if (!record || record.deletedAt !== undefined) throw missing();
    return record;
  }
  async function jobRecording(context: ExecutionContext, id: string, revision: number) {
    await permissions.job(context, ref(context.workspace, id), "transcript.create");
    if (!Number.isSafeInteger(revision) || revision < 1) throw new WorkspaceError("invalid_input", "A speech task requires a recording revision.");
    const record = await load(context, id);
    if (record.revision !== revision) throw new WorkspaceError("conflict", "The source recording changed. Request its current revision.");
    return record;
  }
  return {
    async describe(context, id) {
      await permissions.artifact(context, ref(context.workspace, id), "transcript.create");
      const record = await load(context, id);
      const clock = record.startedAt !== undefined && record.originTimeZone ? { startedAt: record.startedAt, timeZone: record.originTimeZone } : undefined;
      const { historical, ...sources } = microphoneSources(record, !!preparation);
      return { recording: id, call: record.call, revision: record.revision, ...sources, ...(historical.length > 0 && { needsPreparation: true }), ...(clock && { clock }) };
    },
    ...(preparation && { async prepare(context: ExecutionContext, id: string, revision: number, signal: AbortSignal, checkTask: () => Promise<void>) {
      const current = async () => { await checkTask(); return jobRecording(context, id, revision); };
      const record = await current();
      for (const mic of microphoneSources(record, true).historical) {
        await prepareHistoricalMicrophone(context, record, mic, preparation, repository, current, signal);
      }
    } }),
    async authorize(context, id, revision) { await jobRecording(context, id, revision); },
    async read(context, id, revision, track, signal, segment) {
      const record = await jobRecording(context, id, revision);
      const sources = microphoneSources(record);
      const microphone = typeof segment === "object" && segment !== null
        ? sources.speechWindows?.find(item => item.track === track && item.window === segment.window)
        : sources.microphones.find(item => item.track === track && item.window === undefined && item.segment === segment) ??
        (segment === undefined ? sources.joinedMicrophones?.find(item => item.track === track) : undefined);
      const object = microphone && record.objects.find(item => item.track === track && item.name === microphone.object);
      if (!object || !blobs) throw missing();
      signal.throwIfAborted();
      const storage = object.speech?.historical ? preparation?.windows : blobs;
      if (!storage) throw missing();
      const source = await storage.read(object.key);
      const cancel = () => { source.destroy(); };
      signal.addEventListener("abort", cancel, { once: true });
      const hash = createHash("sha256");
      const parts: Buffer[] = [];
      let length = 0;
      try {
        signal.throwIfAborted();
        for await (const part of source) {
          signal.throwIfAborted();
          const bytes = Buffer.isBuffer(part) ? part : Buffer.from(part);
          length += bytes.length;
          if (length > object.size) break;
          parts.push(bytes);
          hash.update(bytes);
        }
        signal.throwIfAborted();
      } finally {
        signal.removeEventListener("abort", cancel);
        source.destroy();
      }
      if (length !== object.size || hash.digest("hex") !== object.sha256) throw new WorkspaceError("conflict", "The stored recording no longer matches its verified audio.");
      return Buffer.concat(parts, length);
    },
  };
}
