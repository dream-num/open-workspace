import type { RecordingObject, RecordingTrack, RecordingView, TranscriptSegment } from "@open-workspace/core/call-artifacts";

interface Span { startMs: number; endMs: number; fileStart: number }
export interface TrackClock { track: RecordingTrack; part?: number; spans: Span[] }
export type ReplayClocks = Map<string, TrackClock>;
export interface ReplayTarget { object: string; seconds: number }

export function recordingTimeLabel(locale: string, seconds: number) {
  const minutes = Math.floor(seconds / 60).toLocaleString(locale);
  const remainder = Math.floor(seconds % 60).toLocaleString(locale, { minimumIntegerDigits: 2, useGrouping: false });
  return minutes + ":" + remainder;
}

function spansOf(track: RecordingTrack, object: RecordingObject): { part?: number; spans: Span[] } {
  const parts = track.segments;
  const named = parts.filter(part => part.object === object.name);
  if (named.length) {
    const [part] = named;
    if (named.length !== 1 || part.state !== "valid" || !Number.isSafeInteger(part.startMs) || !Number.isSafeInteger(part.endMs) ||
        part.startMs < 0 || part.endMs <= part.startMs) return { spans: [] };
    return { part: part.index, spans: [{ startMs: part.startMs, endMs: Math.min(part.endMs, part.startMs + object.durationMs), fileStart: 0 }] };
  }
  if (object.name !== track.object) return { spans: [] };
  const spans: Span[] = [];
  let offset = 0;
  for (const [i, part] of parts.entries()) {
    const previous = parts[i - 1];
    if (!Number.isSafeInteger(part.startMs) || !Number.isSafeInteger(part.endMs) || part.startMs < 0 || part.endMs < part.startMs ||
        (previous && (part.index !== previous.index + 1 || part.startMs < previous.endMs))) return { spans: [] };
    // FFmpeg concatenates the playable parts. A cut with retained bytes consumes file time, but is not verified speech.
    if (part.state === "invalid") continue;
    if (part.state === "valid" && offset < object.durationMs) {
      spans.push({ startMs: part.startMs, endMs: Math.min(part.endMs, part.startMs + object.durationMs - offset), fileStart: offset });
    }
    offset += part.endMs - part.startMs;
  }
  // Across multiple parts an inconsistent duration cannot tell us which interval went into the joined file.
  // One codec packet of padding is allowed per part, as in the recording speech source.
  if (parts.length > 1 && Math.abs(object.durationMs - offset) > 120 * parts.length) return { spans: [] };
  return { spans };
}

/** Only delivered objects have a clock. Keep media time in the original file separate from elapsed meeting time. */
export function replayClocks(recording: Pick<RecordingView, "tracks" | "objects" | "timeline">): ReplayClocks {
  const clocks: ReplayClocks = new Map();
  for (const object of recording.objects) {
    const owners = recording.tracks.filter(track => (object.track === undefined || object.track === track.id) &&
      (track.object === object.name || track.segments.some(part => part.object === object.name)));
    if (owners.length !== 1 || !Number.isFinite(object.durationMs) || object.durationMs <= 0) continue;
    const [track] = owners;
    const clock = spansOf(track, object);
    let spans = clock.spans;
    for (const gap of [...recording.timeline.gaps, ...track.gaps]) {
      if (gap.endMs <= gap.startMs) continue;
      spans = spans.flatMap(span => {
        if (gap.endMs <= span.startMs || gap.startMs >= span.endMs) return [span];
        const kept: Span[] = [];
        if (span.startMs < gap.startMs) kept.push({ ...span, endMs: gap.startMs });
        if (gap.endMs < span.endMs) kept.push({ ...span, startMs: gap.endMs, fileStart: span.fileStart + gap.endMs - span.startMs });
        return kept;
      });
    }
    clocks.set(object.name, { ...clock, track, spans });
  }
  return clocks;
}

export function meetingTime(clock: TrackClock | undefined, seconds: number) {
  const ms = seconds * 1000;
  const span = clock?.spans.find(span => span.fileStart <= ms && ms < span.fileStart + span.endMs - span.startMs);
  return span && span.startMs + ms - span.fileStart;
}

function fileSeconds(clock: TrackClock | undefined, passage: TranscriptSegment) {
  if (!clock || passage.endMs <= passage.startMs) return;
  const start = clock.spans.findIndex(span => span.startMs <= passage.startMs && passage.startMs < span.endMs);
  if (start < 0) return;
  const first = clock.spans[start];
  let end = first.endMs;
  for (let i = start + 1; end < passage.endMs && i < clock.spans.length; i++) {
    const span = clock.spans[i];
    if (span.startMs !== end || span.fileStart !== first.fileStart + end - first.startMs) return;
    end = span.endMs;
  }
  if (end >= passage.endMs) return (first.fileStart + passage.startMs - first.startMs) / 1000;
}

export function passageTarget(clocks: ReplayClocks, passage: TranscriptSegment, selected?: string): ReplayTarget | undefined {
  if (selected) {
    const clock = clocks.get(selected);
    if (clock && (clock.track.kind === "video" || clock.track.source === "screen-audio" ||
        (clock.track.id === passage.sourceTrack && (clock.part === undefined || passage.sourceSegment === undefined || clock.part === passage.sourceSegment)))) {
      const seconds = fileSeconds(clock, passage);
      if (seconds !== undefined) return { object: selected, seconds };
    }
  }
  for (const [object, clock] of clocks) {
    if (clock.track.source !== "microphone" || clock.track.id !== passage.sourceTrack) continue;
    if (passage.sourceSegment === undefined ? object !== clock.track.object : clock.part !== passage.sourceSegment) continue;
    const seconds = fileSeconds(clock, passage);
    if (seconds !== undefined) return { object, seconds };
  }
}

export function currentPassages(clock: TrackClock | undefined, seconds: number, passages: TranscriptSegment[]) {
  const time = meetingTime(clock, seconds);
  if (time === undefined || !clock) return [];
  return passages.filter(passage => passage.startMs <= time && time < passage.endMs &&
    (clock.track.source !== "microphone" || (passage.sourceTrack === clock.track.id &&
      (clock.part === undefined || passage.sourceSegment === undefined || clock.part === passage.sourceSegment))));
}
