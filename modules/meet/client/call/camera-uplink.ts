import type { types } from "mediasoup-client";
import { feedbackInterval, type Feedback } from "./camera-feedback.ts";

interface Layer {
  id: string;
  timestamp: number;
  packetsSent?: number;
  totalPacketSendDelay?: number;
  framesEncoded?: number;
  qualityLimitationReason?: string;
}
interface Sample { thumbnail: Layer; main?: Layer; captured?: number; available?: number; roundTripMs?: number }

// The counters are cumulative. A missing counter, replacement SSRC or suspended tab proves nothing about a queue.
function sent(first: Layer, last: Layer) {
  const elapsed = last.timestamp - first.timestamp;
  if (first.id !== last.id || !(elapsed > 0 && elapsed < 3000)) return;
  const packets = Number(last.packetsSent) - Number(first.packetsSent);
  const delay = Number(last.totalPacketSendDelay) - Number(first.totalPacketSendDelay);
  if (!(packets >= 0 && delay >= 0)) return;
  return { packets, queueMs: packets ? 1000 * delay / packets : 0 };
}

/** Only change the high encoding. The browser still owns bandwidth estimation and the user owns capture. */
export function cameraUplink(recoverySamples: number) {
  let previous: Sample | undefined;
  let pressure = 0, dormant = 0, clear = 0, progressing = 0;
  let probed = false, retryAt: number | undefined;
  let requiredClear = recoverySamples;
  return (current: Sample | undefined, limited: boolean) => {
    const first = previous;
    previous = current;
    const low = first && current && sent(first.thumbnail, current.thumbnail);
    const high = first?.main && current?.main && sent(first.main, current.main);
    if (!first || !current || !low || (!limited && !high) || !(Number(current.captured) > Number(first.captured))) {
      pressure = dormant = clear = progressing = 0;
      return;
    }
    const queued = Math.max(low.queueMs, high?.queueMs ?? 0);
    const prompt = current.roundTripMs === undefined || current.roundTripMs < 100;
    if (limited) {
      // A trickle of low-layer traffic can hold down the bandwidth estimate indefinitely.
      // Use actual departures to decide when to give the browser its high layer back.
      clear = low.packets && queued < 40 && prompt ? clear + 1 : 0;
      if (clear >= requiredClear) {
        clear = 0;
        return 1;
      }
      return;
    }
    if (!high || !current.main || !first.main) return;
    const idle = !high.packets && current.main.framesEncoded !== undefined &&
      current.main.framesEncoded === first.main.framesEncoded && current.main.qualityLimitationReason === "bandwidth";
    pressure = queued >= 100 ? pressure + 1 : 0;
    dormant = idle && low.packets && queued < 40 && prompt ? dormant + 1 : 0;
    progressing = high.packets && queued < 40 && Number(current.main.framesEncoded) > Number(first.main.framesEncoded) ? progressing + 1 : 0;
    if (progressing >= 5) {
      probed = false;
      retryAt = undefined;
    }
    // A queue needs sustained relief. A browser-idled RID already had clear departures
    // before the probe, so only wait for one more clean interval after switching it off.
    if (pressure >= 2) {
      requiredClear = recoverySamples;
      retryAt = undefined;
    } else if (!probed && dormant >= 5) {
      requiredClear = 1;
      retryAt = current.available && current.available > 0 ? current.available * 1.5 : undefined;
    } else if (retryAt !== undefined && dormant >= 20 && Number(current.available) >= retryAt) {
      requiredClear = 1;
      retryAt = undefined;
    } else {
      return;
    }
    pressure = dormant = progressing = 0;
    probed = true;
    return 0;
  };
}

// A 350 kbit/s cap can keep a sender's estimate below the normal release threshold.
// Space out retries after a failed probe. A sender that stays capped may never
// reach the normal release threshold, even after the send queue drains.
export function economyRecovery(required: number) {
  let previous: Sample | undefined;
  let ready = 0, recovered = 0, cooldown = 0, backoff = 30;
  return (level: number, current?: Sample) => {
    const before = previous;
    previous = current;
    const rate = Number(current?.available);
    const high = before?.main && current?.main && sent(before.main, current.main);
    const low = before && current && sent(before.thumbnail, current.thumbnail);
    const flowing = high?.packets && low?.packets && Math.max(high.queueMs, low.queueMs) < 40 &&
      Number(current?.roundTripMs) < 40 && current?.main?.qualityLimitationReason === "none" &&
      Number(current.captured) > Number(before?.captured) &&
      Number(current.main.framesEncoded) > Number(before?.main?.framesEncoded);
    recovered = flowing && level < 2 && rate >= 900_000 ? recovered + 1 : 0;
    if (recovered >= 5) {
      cooldown = 0;
      backoff = 30;
    }
    if (cooldown > 0) cooldown--;
    ready = !cooldown && flowing && level === 2 && rate >= 450_000 && rate < 900_000 ? ready + 1 : 0;
    if (ready < required) return false;
    ready = 0;
    cooldown = backoff;
    backoff = Math.min(120, backoff * 2);
    return true;
  };
}

/** Keep margin for speech, screen content and the low RID. Use distinct entry and
 * exit thresholds so an estimate near one boundary cannot alternate every poll. */
export function cameraBudget() {
  let pressure = 0, relief = 0;
  return (level: number, available?: number, reason?: string, feedbackMs?: number) => {
    const rate = Number(available);
    // A transient RTCP backlog can depress the estimate for several polls.
    // Shed load at the original resolution before paying for a resize.
    const delayed = Number(feedbackMs) >= 100;
    const constrained = reason === "cpu" || (level === 0 && delayed) ||
      (rate > 0 && rate < (level === 0 ? 1_500_000 : 550_000));
    const clear = Number.isFinite(rate) && rate >= (level === 2 ? 900_000 : 1_900_000) && reason !== "cpu";
    // A trial starts a new observation period. Economy samples cannot reverse it on the first poll.
    pressure = level < 2 && constrained ? pressure + 1 : 0;
    relief = level > 0 && clear && !delayed ? relief + 1 : 0;
    const dwell = level === 1 && reason !== "cpu" && rate >= 350_000 ? 4 : 2;
    if (pressure >= dwell && level < 2) {
      pressure = 0;
      return level + 1;
    }
    if (relief >= 2 && level > 0) {
      relief = 0;
      return level - 1;
    }
    return level;
  };
}

export function watchCameraUplink(camera: types.Producer, random = Math.random) {
  const encodings = camera.rtpParameters.encodings;
  const low = encodings?.[0]?.rid, high = encodings?.[1]?.rid;
  if (!low || !high || encodings?.length !== 2) return;
  // Spread recovery across senders so that simultaneous key frames do not refill the queue.
  const decide = cameraUplink(2 + Math.floor(random() * 3));
  let limited = false, holds = 0, releaseAt = 0;
  const budget = cameraBudget();
  const recover = economyRecovery(12 + Math.floor(random() * 12));
  let trials = 0;
  let feedback: Feedback[] = [];
  let level = 0;
  let original: Pick<RTCRtpEncodingParameters, "maxBitrate" | "maxFramerate" | "scaleResolutionDownBy"> | undefined;
  async function adjust(next: number) {
    const sender = camera.rtpSender;
    if (!sender || level === next) return;
    const parameters = sender.getParameters();
    const main = parameters.encodings.find(row => row.rid === high);
    if (!main?.active || parameters.encodings.length !== 2 || !parameters.encodings.some(row => row.rid === low)) return;
    original ??= { maxBitrate: main.maxBitrate, maxFramerate: main.maxFramerate, scaleResolutionDownBy: main.scaleResolutionDownBy };
    Object.assign(main, original);
    if (next > 0) {
      main.maxBitrate = Math.min(original.maxBitrate ?? Infinity, next === 1 ? 780_000 : 350_000);
      main.maxFramerate = Math.min(original.maxFramerate ?? Infinity, next === 1 ? 22 : 15);
      if (next === 2) main.scaleResolutionDownBy = Math.max(original.scaleResolutionDownBy ?? 1, 2);
    }
    await sender.setParameters(parameters);
    level = next;
  }
  function reset() {
    feedback = [];
    recover(level);
    budget(level);
    decide(undefined, limited);
  }
  async function change(enable: boolean) {
    // Chrome's mediasoup handler renegotiates SDP for each spatial-layer change.
    // A temporary local hold only needs the negotiated sender's active flag.
    const sender = camera.rtpSender;
    if (sender) {
      const parameters = sender.getParameters();
      const main = parameters.encodings.find(row => row.rid === high);
      if (!main || parameters.encodings.length !== 2 || !parameters.encodings.some(row => row.rid === low)) return;
      if (!enable && main.active === false) return;
      main.active = enable;
      await sender.setParameters(parameters);
    } else {
      await camera.setMaxSpatialLayer(enable ? 1 : 0);
    }
    limited = !enable;
    if (limited) {
      holds++;
      releaseAt = performance.now() + 10_000;
    }
  }
  let timer: ReturnType<typeof setTimeout>;
  async function check() {
    try {
      if (camera.closed || camera.paused || camera.track?.muted) return reset();
      // A disabled RID can disappear from getStats. Bound each hold even if reports stop.
      if (limited && performance.now() >= releaseAt) {
        await change(true);
        reset();
        return;
      }
      const stats = await camera.getStats();
      if (camera.closed || camera.paused || camera.track?.muted) return reset();
      const layers = [...stats.values()].filter(row => row.type === "outbound-rtp" && row.kind === "video");
      const main = layers.find(row => row.rid === high), thumbnail = layers.find(row => row.rid === low);
      const source = main?.mediaSourceId ?? thumbnail?.mediaSourceId;
      const pairId = thumbnail?.transportId && stats.get(thumbnail.transportId)?.selectedCandidatePairId;
      const pair = pairId && stats.get(pairId);
      const reports = layers.flatMap(layer => {
        const row = layer.remoteId && stats.get(layer.remoteId);
        return row ? [{ id: row.id, count: row.roundTripTimeMeasurements, totalSeconds: row.totalRoundTripTime }] : [];
      });
      const rtcp = feedbackInterval(feedback, reports);
      feedback = reports;
      const ice = pair?.currentRoundTripTime;
      const sample = thumbnail ? {
        main, thumbnail, captured: source && stats.get(source)?.frames, available: pair?.availableOutgoingBitrate,
        roundTripMs: ice === undefined ? rtcp : Math.max(ice * 1000, rtcp ?? 0),
      } : undefined;
      const next = decide(sample, limited);
      if (next !== undefined || limited || !main || !thumbnail) {
        budget(level);
        recover(level);
        if (next !== undefined) await change(next === 1);
      } else {
        const target = budget(level, pair?.availableOutgoingBitrate, main.qualityLimitationReason, rtcp);
        if (recover(level, sample)) {
          await adjust(1);
          if (level === 1) trials++;
        } else {
          await adjust(target);
        }
      }
    } catch {
      // A replaced sender or a failed negotiation must not interrupt the microphone.
      reset();
    } finally {
      if (!camera.closed) timer = setTimeout(check, 1000);
    }
  }
  timer = setTimeout(check, 1000 + Math.floor(random() * 1000));
  camera.observer.once("close", () => clearTimeout(timer));
  return { get trials() { return trials; }, get level() { return level; }, get limited() { return limited; }, get holds() { return holds; } };
}
