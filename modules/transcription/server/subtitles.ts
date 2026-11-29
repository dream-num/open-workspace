import type { TranscriptSegment } from "@open-workspace/core/call-artifacts";

function timestamp(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const clock = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  return clock.map(value => String(value).padStart(2, "0")).join(":") + "." + String(ms % 1000).padStart(3, "0");
}

function literal(value: string) {
  // An empty line ends a cue. Speech and microphone labels must remain content in a WebVTT player.
  return value.replace(/[\u0000-\u001f\u007f]+/gu, " ").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function subtitles(segments: TranscriptSegment[]): string {
  const cues = segments.map(segment => {
    const microphone = literal(segment.speaker.endpointId ?? segment.sourceTrack);
    // JSON preserves even isolated UTF-16 units before URI encoding the cue identifier.
    const id = encodeURIComponent(JSON.stringify(segment.segmentId).slice(1, -1));
    const words = !segment.text.trim() && segment.evidence?.marks?.includes("inaudible") ? "[inaudible]" : segment.text;
    return [id, `${timestamp(segment.startMs)} --> ${timestamp(segment.endMs)}`,
      `<v Microphone ${microphone}>${literal(words)}</v>`].join("\n");
  });
  return ["WEBVTT", ...cues, ""].join("\n\n");
}
