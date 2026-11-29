interface VideoCounters {
  sampledAt: number;
  series: number | null;
  frames: number;
  packets: number;
  bytes: number;
}

/** A browser's first RTP report may already include earlier frames. Only subtract two points on the same stream. */
export function videoDelta(opening: VideoCounters, closing: VideoCounters) {
  const sampleMs = closing.sampledAt - opening.sampledAt;
  const continuous = opening.series !== null && opening.series === closing.series &&
    closing.frames >= opening.frames && closing.packets >= opening.packets && closing.bytes >= opening.bytes;
  return {
    openingReported: opening.series !== null, closingReported: closing.series !== null, continuous, sampleMs,
    frames: continuous ? closing.frames - opening.frames : null,
    packets: continuous ? closing.packets - opening.packets : null,
    bytes: continuous ? closing.bytes - opening.bytes : null,
  };
}
