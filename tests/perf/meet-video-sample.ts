interface VideoCounters {
  sampledAt: number;
  series: number | null;
  frames?: number;
  packets?: number;
  bytes?: number;
}

const isCounter = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function hasVideoCounters(sample: VideoCounters): sample is Required<VideoCounters> {
  return sample.series !== null && isCounter(sample.frames) && isCounter(sample.packets) && isCounter(sample.bytes);
}

/** A browser's first RTP report may already include earlier frames. Only subtract two points on the same stream. */
export function videoDelta(opening: VideoCounters, closing: VideoCounters) {
  const sampleMs = closing.sampledAt - opening.sampledAt;
  const openingReported = hasVideoCounters(opening), closingReported = hasVideoCounters(closing);
  const continuous = openingReported && closingReported && opening.series === closing.series &&
    closing.frames >= opening.frames && closing.packets >= opening.packets && closing.bytes >= opening.bytes;
  return {
    openingReported, closingReported, continuous, sampleMs,
    frames: continuous ? closing.frames - opening.frames : null,
    packets: continuous ? closing.packets - opening.packets : null,
    bytes: continuous ? closing.bytes - opening.bytes : null,
  };
}
