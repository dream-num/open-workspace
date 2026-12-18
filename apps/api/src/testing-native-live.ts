// Qualification only. The parent keeps the hub, Redis reservations and the identity
// provider. The child owns the upgraded stream and never resolves a recipient.
import { spawn } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { IncomingMessage, type IncomingHttpHeaders } from "node:http";
import { Socket } from "node:net";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import type { AttachLive } from "./live.ts";
import { LIVE_LIMITS, LIVE_PING_SECONDS, LIVE_PROTOCOL, LIVE_ROUTE } from "@open-workspace/core/live";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

// One room of 10,000 [device, expiry] pairs occupies about 220 KiB. A single
// platform pipe write can report pressure at just 16 KiB, invalidating the
// in-flight reads of every other device. Bound admission to a room of work
// and serialize the actual writes. This queue never extends a frame's expiry.
export function nativeCommands(target: {
  write(chunk: Buffer, done: (error?: Error | null) => void): void;
  end(done: () => void): void;
}) {
  return new Writable({
    highWaterMark: 256 * 1024,
    write(chunk, _encoding, done) { target.write(chunk, done); },
    // Submit the commands that accumulated during the last OS write in one
    // turn. A callback per command otherwise consumes the approval window.
    writev(chunks, done) { target.write(Buffer.concat(chunks.map(entry => entry.chunk)), done); },
    final(done) { target.end(done); },
  });
}

export async function nativeLive(executable: string, attach: AttachLive) {
  const child = spawn(executable, [LIVE_ROUTE, LIVE_PROTOCOL, String(LIVE_LIMITS.bytes), String(LIVE_PING_SECONDS)], {
    windowsHide: true, stdio: "pipe", env: { SystemRoot: process.env.SystemRoot },
  });
  const pipe = nativeCommands(child.stdin);
  child.stdin.on("error", () => child.kill());
  const exited = once(child, "close");
  const ready = deferred<string>();
  type Device = { closed: AbortController; connection: ReturnType<AttachLive> };
  const devices = new Map<number, Device>();
  // The hub serializes a device's live and replay writes. Leave its head
  // pending until Rust either writes it or positively refuses it as stale.
  type Receipt = "written" | "expired" | "closed";
  const pending = new Map<number, (result: Receipt) => void>();
  let expired = 0;
  function confirm(id: number, status: Receipt) {
    const finish = pending.get(id);
    if (!finish) return;
    pending.delete(id);
    if (status === "expired") expired++;
    finish(status);
  }
  let batch: { op: "send"; text: string; to: [number, number][] } | undefined;
  let scheduled = false;
  let capacity: ReturnType<typeof deferred<void>> | undefined;
  let blockedAt = 0;
  let waits = 0;
  let longestWaitMs = 0;
  let peakPipeBytes = 0;
  let batches = 0;
  let targets = 0;
  function drain() {
    if (capacity) longestWaitMs = Math.max(longestWaitMs, performance.now() - blockedAt);
    capacity?.resolve();
    capacity = undefined;
  }
  pipe.on("drain", drain);
  function write(command: object) {
    if (pipe.destroyed || pipe.writableEnded) return;
    if (pipe.writableLength > 4 * 1024 * 1024) { child.kill(); return; }
    if (!pipe.write(JSON.stringify(command) + "\n") && !capacity) {
      waits++;
      blockedAt = performance.now();
      capacity = deferred<void>();
    }
    peakPipeBytes = Math.max(peakPipeBytes, pipe.writableLength);
  }
  function flush() {
    if (batch) {
      batches++;
      targets += batch.to.length;
      write(batch);
    }
    batch = undefined;
  }
  function send(id: number, text: string, until: number) {
    // Only adjacent equal encodings may coalesce. Every entry has its own
    // approval and expiry. Never move a device past an earlier control frame.
    if (batch && (batch.text !== text || batch.to.length >= 2048)) flush();
    (batch ??= { op: "send", text, to: [] }).to.push([id, until]);
    if (!scheduled) {
      scheduled = true;
      // Submit before the next I/O turn can run another round of authorization.
      queueMicrotask(() => { scheduled = false; flush(); });
    }
  }
  function open(id: number, headers: IncomingHttpHeaders) {
    const closed = new AbortController();
    // No forwarded address or TLS assertion crosses this loopback fixture.
    const request = new IncomingMessage(new Socket());
    request.headers = headers;
    request.method = "GET";
    request.url = LIVE_ROUTE;
    const connection = attach(request, {
      send: text => send(id, text, 0),
      buffered: () => 0, // Per-socket capacity belongs to the bounded Rust queue.
      queued: {
        // Leave time for the shared pipe and the socket even on a busy turn.
        transitMs: 250,
        writable: () => capacity?.promise,
        sendApproved(text, expires) {
          if (closed.signal.aborted || pipe.destroyed || pipe.writableEnded) return Promise.resolve("closed" as const);
          return new Promise<Receipt>(resolve => {
            pending.set(id, resolve);
            send(id, text, expires);
          });
        },
      },
      close(code, reason) { flush(); write({ op: "close", id, code, reason }); },
    }, () => write({ op: "accept", id }), closed.signal).catch(() => {
      write({ op: "close", id, code: 1011, reason: "Live unavailable" });
      return undefined;
    });
    devices.set(id, { connection, closed });
  }
  function end(id: number) {
    devices.get(id)?.closed.abort();
    confirm(id, "closed");
    devices.delete(id);
  }
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => {
    const [kind, id, data, detail] = JSON.parse(line);
    if (kind === "ready") {
      if (data === "pulse") {
        pulses = setInterval(pulse, 250);
        pulses.unref();
        pulse();
      }
      ready.resolve("http://127.0.0.1:" + id);
    }
    if (kind === "receipts") {
      for (const device of id) confirm(device, "written");
      for (const device of data) confirm(device, "expired");
    }
    if (kind === "open") open(id, data);
    if (kind === "probe") {
      const delivery = channel("open-workspace.live.delivery");
      if (delivery.hasSubscribers) void devices.get(id)?.connection.then(connection => {
        if (connection) delivery.publish({ step: "probe", connection: connection.id, value: data, nativeWriteMicros: detail });
      });
    }
    if (kind === "text") void devices.get(id)?.connection.then(connection => {
      if (!connection) return;
      connection.receive(data);
      // Acknowledge this exact input after its hub response has entered
      // the pipe. An older pong cannot confirm a newer subscription.
      const serial = detail;
      if (serial !== null && serial !== undefined) {
        flush();
        write({ op: "barrier", id, serial });
      }
    });
    if (kind === "end") {
      channel("open-workspace.live.native-end").publish({ id, reason: data });
      end(id);
    }
  });
  child.stderr.resume();
  pipe.on("error", () => child.kill());
  // A socket must not mask a stalled parent. A queued pulse expires at
  // its original deadline even when the command pipe has fallen behind.
  function pulse() {
    if (!capacity) write({ op: "pulse", until: Date.now() + 1_000 });
  }
  let pulses: NodeJS.Timeout | undefined;
  function disconnected() {
    clearInterval(pulses);
    pipe.destroy();
    for (const id of devices.keys()) end(id);
    drain();
    ready.reject(new Error("Live gateway failed before listening"));
  }
  void exited.then(disconnected, disconnected);
  return {
    address: await ready.promise, pid: child.pid,
    sample() {
      const result = { waits, longestWaitMs, peakPipeBytes, batches, targets, expired, pending: pending.size };
      waits = longestWaitMs = peakPipeBytes = batches = targets = expired = 0;
      return result;
    },
    async close() {
      clearInterval(pulses);
      flush();
      pipe.end();
      const timer = setTimeout(() => child.kill(), 5000);
      try {
        const [code] = await exited;
        if (code !== 0) throw new Error("Live gateway failed");
      } finally { clearTimeout(timer); }
    },
  };
}
