import type { RecordingRecord, TrackRecord } from "./repository.ts";

export function interrupted(record: RecordingRecord, track: TrackRecord, start: number, end: number) {
  const intersects = (gap: { startMs: number; endMs: number }) => gap.startMs < end && gap.endMs > start;
  if (track.gaps.some(intersects) || record.gaps.some(intersects) || track.paused) return true;
  const relevant = record.marks.filter(mark => !mark.track || mark.track === track.id);
  const initialMute = relevant.filter(mark => mark.atMs <= start && (mark.kind === "muted" || mark.kind === "unmuted")).at(-1);
  return initialMute?.kind === "muted" || relevant.some(mark => mark.atMs > start && mark.atMs < end &&
    ["muted", "unmuted", "interrupted", "epoch", "left", "joined"].includes(mark.kind));
}
