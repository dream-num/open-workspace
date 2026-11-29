import { createHash } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ArtifactPermissions, RecordedMicrophone, RecordingSpeechSource } from "@open-workspace/server-core/call-permissions";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { RecordingRecord, RecordingRepository, TrackRecord } from "./repository.ts";

const missing = () => new WorkspaceError("not_found", "This recording is not available.");
// The whole-file transcription endpoint accepts at most 25 MB. Larger inputs require chunking before admission.
const FILE_LIMIT = 25_000_000;

// The optional installed speech service bounds a decoded request to thirty minutes.
const JOIN_LIMIT_MS = 30 * 60_000;

function interrupted(record: RecordingRecord, track: TrackRecord, start: number, end: number) {
  const intersects = (gap: { startMs: number; endMs: number }) => gap.startMs < end && gap.endMs > start;
  if (track.gaps.some(intersects) || record.gaps.some(intersects) || track.paused) return true;
  const relevant = record.marks.filter(mark => !mark.track || mark.track === track.id);
  const initialMute = relevant.filter(mark => mark.atMs <= start && (mark.kind === "muted" || mark.kind === "unmuted")).at(-1);
  return initialMute?.kind === "muted" || relevant.some(mark => mark.atMs > start && mark.atMs < end &&
    ["muted", "unmuted", "interrupted", "epoch", "left", "joined"].includes(mark.kind));
}

function microphoneSources(recording: RecordingRecord) {
  const partial = recording.state === "partial";
  if (!partial && recording.state !== "ready") throw new WorkspaceError("conflict", "Finish recording before transcribing its microphone tracks.");
  const microphones: RecordedMicrophone[] = [], joinedMicrophones: RecordedMicrophone[] = [];
  for (const track of recording.tracks) {
    if (track.source !== "microphone" || track.kind !== "audio") continue;
    if (!track.endpoint) {
      if (partial) continue;
      throw new WorkspaceError("unsupported", "The recording does not identify the microphone endpoint.");
    }
    const objects = new Map(recording.objects.filter(item => item.track === track.id).map(item => [item.name, item]));
    const parts: RecordedMicrophone[] = [];
    const seen = new Set<number>(), names = new Set<string>();
    let previousEnd = 0, missingObject = false;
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
      if (object.mediaType !== "audio/ogg" || object.size <= 0 || object.size > FILE_LIMIT ||
          object.durationMs <= 0 || segment.endMs - segment.startMs !== object.durationMs || names.has(object.name)) {
        throw new WorkspaceError("unsupported", "A stored microphone segment has unusable timing or audio.");
      }
      names.add(object.name);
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
    if (parts.length && parts.length === valid) {
      microphones.push(...parts);
      if (joined && parts.length > 1) joinedMicrophones.push(joined);
    } else if (joined) {
      microphones.push(joined);
    } else if (partial) {
      microphones.push(...parts);
    } else {
      throw new WorkspaceError("unsupported", "The complete microphone is missing verified audio or continuous timestamps.");
    }
  }
  if (!microphones.length) throw new WorkspaceError("unsupported", "This recording contains no complete microphone audio with usable timestamps.");
  return { microphones, ...(joinedMicrophones.length ? { joinedMicrophones } : {}) };
}

export function recordingSpeechSource(repository: RecordingRepository, permissions: Pick<ArtifactPermissions, "artifact" | "job">, blobs?: Pick<BlobStorage, "read">): RecordingSpeechSource {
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
      return { recording: id, call: record.call, revision: record.revision, ...microphoneSources(record), ...(clock && { clock }) };
    },
    async authorize(context, id, revision) { await jobRecording(context, id, revision); },
    async read(context, id, revision, track, signal, segment) {
      const record = await jobRecording(context, id, revision);
      const sources = microphoneSources(record);
      const microphone = sources.microphones.find(item => item.track === track && item.segment === segment) ??
        (segment === undefined ? sources.joinedMicrophones?.find(item => item.track === track) : undefined);
      const object = microphone && record.objects.find(item => item.track === track && item.name === microphone.object);
      if (!object || !blobs) throw missing();
      signal.throwIfAborted();
      const source = await blobs.read(object.key);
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
