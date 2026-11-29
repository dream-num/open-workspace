import { createHash } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ArtifactPermissions, RecordedMicrophone, RecordingSpeechSource } from "@open-workspace/server-core/call-permissions";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { RecordingRecord, RecordingRepository } from "./repository.ts";

const missing = () => new WorkspaceError("not_found", "This recording is not available.");
// The whole-file transcription endpoint accepts at most 25 MB. Larger inputs require chunking before admission.
const FILE_LIMIT = 25_000_000;

function microphones(recording: RecordingRecord): RecordedMicrophone[] {
  const partial = recording.state === "partial";
  if (!partial && recording.state !== "ready") throw new WorkspaceError("conflict", "Finish recording before transcribing its microphone tracks.");
  const microphones: RecordedMicrophone[] = [];
  for (const track of recording.tracks) {
    if (track.source !== "microphone" || track.kind !== "audio") continue;
    const object = recording.objects.find(item => item.name === track.object && item.track === track.id);
    // Silence before this track starts or after it stops is outside its object. A gap inside concatenated audio is not.
    const [first] = track.segments;
    const continuous = track.segments.every((segment, index, all) => segment.state === "valid" && segment.endMs > segment.startMs &&
      (index === 0 || segment.startMs === all[index - 1].endMs));
    if (!object || object.mediaType !== "audio/ogg" || !track.endpoint || !first || !continuous ||
        object.durationMs <= 0 || !Number.isSafeInteger(object.durationMs) || object.size <= 0 || object.size > FILE_LIMIT) {
      if (partial) continue;
      throw new WorkspaceError("unsupported", "This microphone needs a complete, continuous Ogg track of at most 25 MB to bind words to the recording timeline.");
    }
    // A partial capture can keep only its first surviving segment as the track's default object.
    if (partial && object.durationMs !== track.segments.at(-1)!.endMs - first.startMs) continue;
    microphones.push({ track: track.id, endpoint: track.endpoint, object: object.name, offsetMs: first.startMs, durationMs: object.durationMs });
  }
  if (!microphones.length) throw new WorkspaceError("unsupported", "This recording contains no complete microphone audio with usable timestamps.");
  return microphones;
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
      return { recording: id, call: record.call, revision: record.revision, microphones: microphones(record), ...(clock && { clock }) };
    },
    async authorize(context, id, revision) { await jobRecording(context, id, revision); },
    async read(context, id, revision, track, signal) {
      const record = await jobRecording(context, id, revision);
      const microphone = microphones(record).find(item => item.track === track);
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
