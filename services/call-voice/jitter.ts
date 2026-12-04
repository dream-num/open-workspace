/*
 * A track's reordering buffer (docs/design/agent-host.md, section 4): packets leave in the order they were sent. One
 * that arrives ahead of an earlier one waits for it, for as long as the buffer holds (`CALL_VOICE_RPC.jitterMs`, two
 * packets of 20 ms); after that the earlier one counts as lost and the stream goes on without it. A packet that
 * comes after its place was given up, or a second time, is dropped. Nothing is decoded and nothing is concealed
 * here: the frames' timestamps show a gap to whoever reads them.
 *
 * It has no clock of its own: the caller says when a packet came and asks what is due, so that a test is exact.
 */

export function reorderBuffer<Packet>(holdMs: number, capacity = 64) {
  /** The extended sequence number of the packet that leaves next. */
  let next: number | undefined;
  const waiting = new Map<number, { packet: Packet; at: number }>();

  function drain(out: Packet[]) {
    for (let held = waiting.get(next!); held; held = waiting.get(next!)) {
      out.push(held.packet);
      waiting.delete(next!);
      next!++;
    }
  }
  /** Gives up the places before the earliest packet that waits, where that one waited long enough or the buffer is full. */
  function release(at: number, out: Packet[]) {
    while (waiting.size) {
      let earliest = Infinity;
      for (const sequence of waiting.keys()) if (sequence < earliest) earliest = sequence;
      if (waiting.size <= capacity && at - waiting.get(earliest)!.at < holdMs) break;
      next = earliest;
      drain(out);
    }
  }

  return {
    /** Takes a packet by its extended sequence number and answers what may leave now, in order. */
    push(sequence: number, packet: Packet, at: number): Packet[] {
      const out: Packet[] = [];
      if (next === undefined) next = sequence;
      if (sequence < next || waiting.has(sequence)) return out;
      waiting.set(sequence, { packet, at });
      drain(out);
      release(at, out);
      return out;
    },
    /** What has waited long enough by `at`. */
    due(at: number): Packet[] {
      const out: Packet[] = [];
      release(at, out);
      return out;
    },
    /** When the earliest waiting packet is due, or `undefined` when none waits. */
    nextDue(): number | undefined {
      let earliest: number | undefined;
      for (const held of waiting.values()) if (earliest === undefined || held.at < earliest) earliest = held.at;
      return earliest === undefined ? undefined : earliest + holdMs;
    },
    get waiting() { return waiting.size; },
  };
}
