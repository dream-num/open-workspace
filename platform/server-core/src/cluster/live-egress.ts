import type { Duplex } from "node:stream";

// A dense Live publication makes thousands of otherwise independent TCP
// streams writable together. Spread the first flushes to the same next hop
// across turns. Keep pipe's ordering, backpressure and shutdown semantics.
// Leave room for acknowledgements and HTTP on the shared link. The
// deadline must span an entire fan-out, or all remaining peers flush at once.
const BURST = 32;
const WRITES_PER_MS = 8;
export const MAX_LIVE_EGRESS_MS = 1500;

export function liveEgress(now = () => performance.now()) {
  const destinations = new Map<string, ReturnType<typeof destination>>();

  function destination() {
    const pending = new Map<Duplex, number>();
    let credit = BURST;
    let last = now();
    let timer: NodeJS.Timeout | undefined;

    function replenish() {
      const at = now();
      credit = Math.min(BURST, credit + (at - last) * WRITES_PER_MS);
      last = at;
    }

    function drain() {
      timer = undefined;
      replenish();
      for (const [socket, since] of pending) {
        // A delayed timer must not prolong the hold under sustained load.
        if (credit < 1 && last - since < MAX_LIVE_EGRESS_MS) break;
        pending.delete(socket);
        credit = Math.max(0, credit - 1);
        socket.uncork();
      }
      if (pending.size) schedule();
    }

    function schedule() {
      timer ??= setTimeout(drain, 2);
    }

    function flush(socket: Duplex) {
      if (pending.delete(socket) && !socket.destroyed) socket.uncork();
      if (!pending.size) {
        clearTimeout(timer);
        timer = undefined;
      }
    }

    return {
      connections: 0,
      flush,
      beforeWrite(socket: Duplex, bytes: number) {
        // A short control reply can release an earlier write, never pass it.
        if (bytes <= 128) return flush(socket);
        if (pending.has(socket) || socket.destroyed) return;
        replenish();
        if (!pending.size && credit >= 1) {
          credit--;
          return;
        }
        socket.cork();
        pending.set(socket, last);
        schedule();
      },
    };
  }

  return (address: string, upstream: Duplex, socket: Duplex) => {
    const group = destinations.get(address) ?? destination();
    destinations.set(address, group);
    group.connections++;
    let replyUntil = 0;
    function request(data: Buffer) {
      // A peer can probe during fan-out. TCP can combine its response
      // with a publication, so response length alone is insufficient.
      if (group.connections < 512 || data.length <= 6 || data.length > 128) return;
      replyUntil = now() + 250;
      group.flush(socket);
    }
    function prepare(data: Buffer) {
      if (group.connections < 512) return;
      if (replyUntil > now()) {
        replyUntil = 0;
        return group.flush(socket);
      }
      group.beforeWrite(socket, data.length);
    }
    // Install before pipe. A stream can occupy at most one place in the
    // queue and its own high water mark still pauses its upstream.
    socket.on("data", request);
    upstream.on("data", prepare);
    const finish = () => group.flush(socket);
    upstream.once("end", finish);
    socket.once("close", () => {
      socket.off("data", request);
      upstream.off("data", prepare);
      upstream.off("end", finish);
      finish();
      if (!--group.connections) destinations.delete(address);
    });
  };
}
