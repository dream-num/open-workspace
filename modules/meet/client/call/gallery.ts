import type { types } from "mediasoup-client";
import type { TrackSource } from "@open-workspace/core/call";

type Camera = Pick<types.Consumer, "track" | "closed" | "paused">;
type Health = "pressure" | "clear" | "uncertain" | "thumbnail";

// A slow screen feed can lose a whole update to a short scheduling hiccup.
// Keep the extra playout margin off speech, screen audio and cameras.
export function bufferScreen(consumer: Pick<types.Consumer, "rtpReceiver">) {
  const receiver = consumer.rtpReceiver;
  if (!receiver || !("jitterBufferTarget" in receiver)) return;
  try {
    if (receiver.jitterBufferTarget == null) receiver.jitterBufferTarget = 120;
  } catch { /* A browser may expose the hint but reject it for this receiver. */ }
}
interface Sample {
  id: string;
  timestamp: number;
  framesDecoded?: number;
  freezeCount?: number;
  packetsReceived?: number;
  packetsLost?: number;
  totalDecodeTime?: number;
  frameHeight?: number;
}

function health(before: Sample | undefined, after: Sample | undefined, hadHd: boolean, hadMotion: boolean): Health {
  if (!before || !after || before.id !== after.id) return "uncertain";
  const ms = after.timestamp - before.timestamp;
  const frames = Number(after.framesDecoded) - Number(before.framesDecoded);
  const packets = Number(after.packetsReceived) - Number(before.packetsReceived);
  if (!(ms >= 400 && ms <= 3000 && frames >= 0 && packets > 0)) return "uncertain";
  const lost = Math.max(0, Number(after.packetsLost) - Number(before.packetsLost));
  const freezes = Number(after.freezeCount) - Number(before.freezeCount);
  const decode = 1000 * (Number(after.totalDecodeTime) - Number(before.totalDecodeTime)) / frames;
  const fps = 1000 * frames / ms;
  // A low-rate source is normal. A camera can also start at 270p and later lose its cadence.
  // A healthy 360p/15 economy stream should not keep every thumbnail disabled.
  const economy = Number(after.frameHeight) >= 360 && Number(after.frameHeight) < 720;
  // A single remote camera may keep sending only its low RID. Once stable,
  // that source no longer justifies suppressing every other participant.
  const small = Number(after.frameHeight) > 0 && Number(after.frameHeight) < 360;
  const fell = (hadHd && small) || (hadMotion && fps < (economy ? 12 : 15));
  if (fell && small && fps >= 4 && freezes === 0 && lost === 0 && decode <= 25) return "thumbnail";
  if (!frames || fell || freezes > 0 || lost > (packets + lost) * 0.03 || decode > 35) return "pressure";
  if (fps >= (economy ? 12 : 20) && !(lost > (packets + lost) * 0.01) && !(decode > 25)) return "clear";
  return "uncertain";
}

/** One controller per receive transport. Only this controller's own holds are reversible. */
export function galleryPlayback(changed: () => void = () => {}) {
  const cameras = new Set<Camera>();
  const held = new Set<Camera>();
  let previous: Sample | undefined, hadHd = false, hadMotion = false;
  let level = 0, pressure = 0, clear = 0, unknown = 0, stableLow = 0;
  function apply(next: number) {
    level = next;
    const keep = level === 0 ? cameras.size : level === 1 ? Math.ceil(cameras.size / 2) : 1;
    let index = 0, notify = false;
    for (const camera of cameras) {
      if (camera.closed) continue;
      if (index++ < keep) {
        if (!held.delete(camera)) continue;
        if (!camera.paused) camera.track.enabled = true;
      } else {
        if (camera.paused || held.has(camera) || !camera.track.enabled) continue;
        // Consumer.pause renegotiates every transceiver on this connection.
        // Keep RTP and feedback flowing while the UI replaces this tile.
        camera.track.enabled = false;
        held.add(camera);
      }
      notify = true;
    }
    if (notify) changed();
  }
  function add(camera: Camera, source: TrackSource) {
    if (source !== "camera" || camera.closed) return;
    cameras.add(camera);
    apply(level);
    return () => {
      const primary = cameras.values().next().value === camera;
      cameras.delete(camera);
      held.delete(camera);
      if (primary || cameras.size < 2) {
        previous = undefined;
        hadHd = hadMotion = false;
        pressure = clear = unknown = stableLow = 0;
      }
      apply(cameras.size < 2 ? 0 : level);
    };
  }
  function update(report?: RTCStatsReport) {
    if (cameras.size < 2) return;
    const primary = cameras.values().next().value!;
    const current = report && [...report.values()].find(row => row.type === "inbound-rtp" &&
      row.kind === "video" && row.trackIdentifier === primary.track.id);
    if (current?.id !== previous?.id) {
      hadHd = hadMotion = false;
      pressure = clear = stableLow = 0;
    }
    let state = health(previous, current, hadHd, hadMotion);
    // A stable thumbnail can release other tiles but cannot establish a new motion baseline.
    if (state === "clear") {
      hadMotion = true;
      if (current?.frameHeight >= 720) hadHd = true;
    }
    stableLow = state === "thumbnail" ? stableLow + 1 : 0;
    if (state === "thumbnail") state = stableLow >= 8 ? "clear" : "pressure";
    previous = current;
    pressure = state === "pressure" ? pressure + 1 : 0;
    clear = state === "clear" ? clear + 1 : 0;
    unknown = state === "uncertain" ? unknown + 1 : 0;
    // Two bad intervals per step suppress transient losses. Recover in batches
    // and fail open if the primary disappears or the browser stops reporting.
    if (pressure >= 2 && level < (cameras.size === 2 ? 1 : 2)) {
      pressure = 0;
      apply(level + 1);
    } else if (level && (clear >= 2 || unknown >= 5)) {
      // Retain one clean sample across a successful half-grid restore.
      // A new loss resets the streak before the last cameras can resume.
      clear = level === 2 && clear >= 2 ? 1 : 0;
      unknown = 0;
      apply(level - 1);
    }
  }
  return { add, update, held: (camera: Camera) => held.has(camera), get size() { return cameras.size; },
    get level() { return level; }, get paused() { return held.size; } };
}

export function watchGallery(transport: types.Transport, changed?: () => void, random = Math.random) {
  const gallery = galleryPlayback(changed);
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function check() {
    if (transport.closed || gallery.size < 2) { timer = undefined; return; }
    const report = await transport.getStats().catch(() => undefined);
    if (transport.closed) return;
    gallery.update(report);
    timer = setTimeout(check, 900);
  }
  transport.observer.once("close", () => clearTimeout(timer));
  return (consumer: types.Consumer, source: TrackSource) => {
    const remove = gallery.add(consumer, source);
    if (!remove) return;
    consumer.observer.once("close", () => { if (!transport.closed) remove(); });
    if (gallery.size >= 2) timer ??= setTimeout(check, 500 + Math.floor(random() * 500));
    return () => gallery.held(consumer);
  };
}
