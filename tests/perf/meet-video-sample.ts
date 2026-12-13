import { feedbackInterval, type Feedback } from "../../modules/meet/client/call/camera-feedback.ts";

export { feedbackInterval };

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

interface PairSample { packets: number; camera: VideoCounters }

/** Distinguish missing audio, no new video RTP and packets arriving without decoded frames. */
export function interruptedPair(previous: PairSample, current: PairSample) {
  const video = videoDelta(previous.camera, current.camera);
  const audioPackets = current.packets - previous.packets;
  if (audioPackets > 0 && (video.frames ?? 0) > 0 && video.sampleMs > 0) return;
  return { audioPackets, videoPackets: video.packets, decodedFrames: video.frames,
    continuous: video.continuous, elapsedMs: Math.round(video.sampleMs) };
}

interface SenderSample {
  id?: string;
  sampledAt: number;
  frames: number;
  captured?: number;
  sent?: number;
  reason?: string;
  limited?: boolean;
}

/** Only claim a stopped HD sender when consecutive reports cover the same encoding and capture progressed. */
export function senderInterval(first: SenderSample, last: SenderSample) {
  const ms = last.sampledAt - first.sampledAt;
  if (!last.id || first.id !== last.id || !(ms > 0) || !isCounter(first.frames) || !isCounter(last.frames) ||
      last.frames < first.frames) return { fps: null, pausedByBandwidth: false };
  const fps = 1000 * (last.frames - first.frames) / ms;
  const pausedByBandwidth = !first.limited && !last.limited && fps === 0 && last.reason === "bandwidth" &&
    isCounter(first.captured) && isCounter(last.captured) && last.captured > first.captured &&
    isCounter(first.sent) && first.sent === last.sent;
  return { fps, pausedByBandwidth };
}

/** A freeze can occur between two observations even if both report new decoded frames. */
export function addFreezes(total: number | null, continuous: boolean, previous?: number, current?: number) {
  if (total === null || !continuous || !isCounter(previous) || !isCounter(current) || current < previous) return null;
  return total + current - previous;
}

/** Nearest-rank P05 is per seat. A fast receiver must never compensate for a frozen one. */
export function galleryFailure(expected: number, counters: {
  interruptions: number;
  thumbnailStalls: number;
  freezes: number | null;
  thumbnailFreezes: number | null;
  limited: number;
  slowByReceiver: readonly number[];
}) {
  if (counters.interruptions) return "primary_interruption";
  if (counters.thumbnailStalls) return "thumbnail_interruption";
  if (counters.freezes === null || counters.thumbnailFreezes === null) return "missing_freeze_counter";
  if (counters.freezes) return "browser_freeze";
  if (counters.thumbnailFreezes) return "thumbnail_freeze";
  if (counters.limited) return "camera_backoff";
  // A sample is slow when either dimension misses its target. Count overlap only once.
  if (counters.slowByReceiver.some(count => count >= Math.ceil(expected * 0.05))) return "receiver_below_target";
}

interface PublisherStats extends SenderSample {
  height: number;
  availableKbps?: number;
  roundTripMs?: number;
  feedback: Feedback[];
}

function percentile(values: (number | undefined)[], fraction: number) {
  const sorted = values.filter((v): v is number => v !== undefined && Number.isFinite(v)).sort((a, b) => a - b);
  return sorted.length ? Number(sorted[Math.ceil(sorted.length * fraction) - 1].toFixed(2)) : null;
}

export function publisherWindow(first: PublisherStats[], last: PublisherStats[]) {
  const rtt = last.map((row, i) => feedbackInterval(first[i].feedback, row.feedback));
  const rates = last.map((row, i) => senderInterval(first[i], row));
  const captured = last.map((row, i) => {
    const prev = first[i], ms = row.sampledAt - prev.sampledAt;
    if (ms > 0 && row.id && row.id === prev.id && isCounter(row.captured) && isCounter(prev.captured) && row.captured >= prev.captured)
      return (row.captured - prev.captured) * 1000 / ms;
  });
  return {
    captureP05Fps: percentile(captured, 0.05), captureReports: captured.filter(v => v !== undefined).length,
    rtcpSenders: rtt.filter(v => v !== undefined).length, rtcpP95Ms: percentile(rtt, 0.95),
    iceP95Ms: percentile(last.map(row => row.roundTripMs), 0.95),
    uplinkMedianKbps: percentile(last.map(row => row.availableKbps), 0.5),
    encodingHd: last.filter((row, i) => row.height >= 720 && (rates[i].fps ?? 0) >= 25).length,
    pausedByBandwidth: rates.filter(row => row.pausedByBandwidth).length,
  };
}

interface ReceiverSample extends VideoCounters {
  nacks?: number;
  plis?: number;
  retransmitted?: number;
  received?: number;
  dropped?: number;
  decodeSeconds?: number;
  bufferSeconds?: number;
  emitted?: number;
  presented?: number;
}

/** Frame assembly, decoder output and presentation have separate queues and clocks. */
export function receiverInterval(first: ReceiverSample, last: ReceiverSample) {
  const delta = videoDelta(first, last);
  if (!delta.continuous || !(delta.sampleMs > 0)) return;
  function count(a?: number, b?: number) {
    if (isCounter(a) && isCounter(b) && b >= a) return b - a;
  }
  function average(a?: number, b?: number, frames?: number | null) {
    if (frames && a !== undefined && b !== undefined && b >= a && Number.isFinite(b)) return (b - a) * 1000 / frames;
  }
  const assembled = count(first.received, last.received);
  const presented = count(first.presented, last.presented);
  return {
    nacks: count(first.nacks, last.nacks), plis: count(first.plis, last.plis),
    retransmitted: count(first.retransmitted, last.retransmitted),
    assembled, presented, dropped: count(first.dropped, last.dropped),
    decodeMs: average(first.decodeSeconds, last.decodeSeconds, delta.frames),
    bufferMs: average(first.bufferSeconds, last.bufferSeconds, count(first.emitted, last.emitted)),
    noPackets: delta.packets === 0,
    noAssembly: !!delta.packets && assembled === 0,
    noDecode: !!assembled && delta.frames === 0,
    noPresentation: !!delta.frames && presented === 0,
  };
}

export function receiverWindow(first: ReceiverSample[], last: ReceiverSample[]) {
  const rows = last.map((row, i) => receiverInterval(first[i], row)).filter(row => row !== undefined);
  function sum(key: "dropped" | "nacks" | "plis" | "retransmitted") {
    if (!rows.length || rows.length !== last.length || rows.some(row => row[key] === undefined)) return null;
    return rows.reduce((total, row) => total + row[key]!, 0);
  }
  return {
    comparable: rows.length, assembledReports: rows.filter(row => row.assembled !== undefined).length,
    presentedReports: rows.filter(row => row.presented !== undefined).length,
    decodeP95Ms: percentile(rows.map(row => row.decodeMs), 0.95),
    bufferP95Ms: percentile(rows.map(row => row.bufferMs), 0.95),
    noPackets: rows.filter(row => row.noPackets).length, noAssembly: rows.filter(row => row.noAssembly).length,
    noDecode: rows.filter(row => row.noDecode).length, noPresentation: rows.filter(row => row.noPresentation).length,
    dropped: sum("dropped"), nacks: sum("nacks"), plis: sum("plis"), retransmitted: sum("retransmitted"),
  };
}

/** Identify the first measured shortfall for a slow main tile. Layer selection is
 * a snapshot, so these buckets locate evidence and cannot assign causation. */
export function slowStage(encodedFps: number | null, encodedHeight: number, selected: number | undefined,
  first: ReceiverSample, last: ReceiverSample & { height: number }) {
  if (encodedFps === null) return "unknown";
  if (encodedFps < 25 || encodedHeight < 720) return "sender";
  if (selected === 0) return "thumbnail";
  if (selected !== 1 || last.height < 720) return "unknown";
  const interval = receiverInterval(first, last);
  if (interval?.assembled === undefined) return "unknown";
  return interval.assembled * 1000 < 25 * (last.sampledAt - first.sampledAt) ? "arrival" : "decode";
}
