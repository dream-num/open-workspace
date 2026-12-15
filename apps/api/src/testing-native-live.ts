// Qualification only. The parent keeps the hub, Redis reservations and the identity
// provider. The child owns the upgraded stream and never resolves a recipient.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { IncomingMessage, type IncomingHttpHeaders } from "node:http";
import { Socket } from "node:net";
import { createInterface } from "node:readline";
import type { AttachLive } from "./live.ts";
import { LIVE_LIMITS, LIVE_PING_SECONDS, LIVE_PROTOCOL, LIVE_ROUTE } from "@open-workspace/core/live";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

export async function nativeLive(executable: string, attach: AttachLive) {
  const child = spawn(executable, [LIVE_ROUTE, LIVE_PROTOCOL, String(LIVE_LIMITS.bytes), String(LIVE_PING_SECONDS)], {
    windowsHide: true, stdio: "pipe", env: { SystemRoot: process.env.SystemRoot },
  });
  const pipe = child.stdin;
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
      setImmediate(() => { scheduled = false; flush(); });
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
        transitMs: 10,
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
    const [kind, id, data] = JSON.parse(line);
    if (kind === "ready") ready.resolve("http://127.0.0.1:" + id);
    if (kind === "receipts") {
      for (const device of id) confirm(device, "written");
      for (const device of data) confirm(device, "expired");
    }
    if (kind === "open") open(id, data);
    if (kind === "text") void devices.get(id)?.connection.then(c => c?.receive(data));
    if (kind === "end") end(id);
  });
  child.stderr.resume();
  pipe.on("error", () => child.kill());
  function disconnected() {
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
