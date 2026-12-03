import type { RecordedMicrophone } from "@open-workspace/server-core/call-permissions";
import type { StoredObject } from "./repository.ts";

// The whole-file transcription endpoint accepts at most 25 MB. Larger inputs require chunking before admission.
export const FILE_LIMIT = 25_000_000;

// The optional installed speech service bounds a decoded request to thirty minutes.
export const JOIN_LIMIT_MS = 30 * 60_000;

export function verifiedWindows(objects: StoredObject[], original: StoredObject, track: string, endpoint: string, offset: number, span: number) {
  const candidates = objects.filter(object => object.track === original.track && object.speech?.original === original.sha256)
    .sort((a, b) => a.speech!.index - b.speech!.index);
  const windows: RecordedMicrophone[] = [];
  const names = new Set<string>();
  const duration = candidates[0]?.speech?.sourceDurationMs;
  // A single terminal Opus packet may include codec padding absent from the decoded sample clock.
  if (duration === undefined || !Number.isSafeInteger(duration) || duration <= 0 ||
      duration > span || duration > original.durationMs || original.durationMs - duration > 120) return [];
  let endMs = 0, previousStart = -1;
  for (const [index, object] of candidates.entries()) {
    const meta = object.speech!;
    const end = meta.startMs + object.durationMs;
    if (meta.index !== index || meta.count !== candidates.length || meta.sourceDurationMs !== duration || names.has(object.name) ||
        object.name === original.name || object.mediaType !== "audio/flac" || !Number.isSafeInteger(object.size) || object.size <= 0 || object.size > FILE_LIMIT ||
        !Number.isSafeInteger(object.durationMs) || object.durationMs <= 0 || object.durationMs > JOIN_LIMIT_MS || !Number.isSafeInteger(meta.startMs) ||
        (index === 0 ? meta.startMs !== 0 : meta.startMs <= previousStart || meta.startMs >= endMs) || end <= endMs || end > duration) return [];
    names.add(object.name);
    windows.push({ track, endpoint, object: object.name, window: index, offsetMs: offset + meta.startMs, durationMs: object.durationMs });
    previousStart = meta.startMs;
    endMs = end;
  }
  return endMs === duration ? windows : [];
}
