/** Track cadence without decoding SRTP. Keep the last arrival across sample boundaries. */
export function feedbackClock() {
  let lastFeedback: number | undefined, lastMedia: number | undefined;
  let gaps: number[] = [], maxMediaGap: number | undefined, packets = 0, reports = 0;
  return {
    receive(packet: Uint8Array, now: number) {
      // Only the leading SRTCP header is visible. RTPFB FMT=15 is transport-wide feedback.
      if (packet.length < 20 || packet[0] !== 0x8f || packet[1] !== 205) return;
      if (lastFeedback !== undefined) gaps.push(now - lastFeedback);
      lastFeedback = now;
      reports++;
    },
    send(packet: Uint8Array, now: number) {
      if (packet.length < 12 || packet[0] >>> 6 !== 2 || (packet[1] >= 192 && packet[1] <= 223)) return;
      if (lastMedia !== undefined) maxMediaGap = Math.max(maxMediaGap ?? 0, now - lastMedia);
      lastMedia = now;
      packets++;
    },
    sample(now: number) {
      gaps.sort((a, b) => a - b);
      const result = {
        reports, packets, gapP95Ms: gaps.length ? Math.round(gaps[Math.ceil(0.95 * gaps.length) - 1]) : null,
        maxGapMs: gaps.length ? Math.round(gaps.at(-1)!) : null,
        maxMediaGapMs: maxMediaGap === undefined ? null : Math.round(maxMediaGap),
        sinceFeedbackMs: lastFeedback === undefined ? null : Math.round(now - lastFeedback),
      };
      gaps = [];
      packets = reports = 0;
      maxMediaGap = undefined;
      return result;
    },
  };
}
