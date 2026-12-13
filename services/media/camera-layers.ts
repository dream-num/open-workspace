import type { types } from "mediasoup";

type Stream = Pick<types.ProducerStat, "ssrc" | "packetCount" | "rid">;

/** A missing report is not a stalled stream. Keep the native preference if evidence disappears. */
export function primaryLayer(lowRid: string, highRid: string) {
  let low: Stream | undefined, high: Stream | undefined;
  let missing = 0, progressing = 0, busy = 0, unknown = 0;
  let preferred = 1;
  return (reports: readonly Stream[]) => {
    const beforeLow = low, beforeHigh = high;
    low = reports.find(row => row.rid === lowRid);
    high = reports.find(row => row.rid === highRid);
    if (!low || !high || low.ssrc !== beforeLow?.ssrc || high.ssrc !== beforeHigh?.ssrc ||
        low.packetCount < beforeLow.packetCount || high.packetCount < beforeHigh.packetCount) {
      missing = progressing = busy = 0;
      if (++unknown >= 3) preferred = 1;
      return preferred;
    }
    unknown = 0;
    const packets = high.packetCount - beforeHigh.packetCount;
    const live = packets > 0;
    missing = !live && low.packetCount > beforeLow.packetCount ? missing + 1 : 0;
    progressing = live ? progressing + 1 : 0;
    // At 25 fps a 200 ms window normally carries at least five packets. Allow one
    // boundary frame to slip, but never promote on a single burst or a stray repair.
    busy = packets >= 4 ? busy + 1 : 0;
    if (missing >= 2) preferred = 0;
    if (busy >= 2 || progressing >= 3) preferred = 1;
    return preferred;
  };
}

/** Share one check per published camera. Only the primary consumers may change layers. */
export function watchPrimary(producer: types.Producer, low: string, high: string) {
  const consumers = new Set<types.Consumer>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let choose = primaryLayer(low, high);
  async function check() {
    try {
      if (producer.closed || !consumers.size) return;
      const reports = producer.paused ? [] : await producer.getStats().catch(() => []);
      const spatialLayer = choose(reports);
      for (const consumer of consumers) {
        if (consumer.closed || consumer.paused || consumer.preferredLayers?.spatialLayer === spatialLayer) continue;
        // The router still decides whether there is enough bandwidth and requests a key frame.
        await consumer.setPreferredLayers({ spatialLayer }).catch(() => undefined);
      }
    } finally {
      timer = consumers.size && !producer.closed ? setTimeout(check, 200) : undefined;
    }
  }
  return (consumer: types.Consumer) => {
    if (consumer.closed || producer.closed) return;
    consumers.add(consumer);
    consumer.observer.once("close", () => {
      consumers.delete(consumer);
      if (!consumers.size) choose = primaryLayer(low, high);
    });
    timer ??= setTimeout(check, 200);
  };
}
