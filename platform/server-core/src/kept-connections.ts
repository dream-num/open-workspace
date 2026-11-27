import type { ClusterRepository } from "./cluster/repository.ts";
import { token } from "./module.ts";
import { backoff as taskBackoff } from "./tasks/queue.ts";

/*
 * Connections the workers keep open (BRG-061, decision 0071): where a platform delivers only over a connection the
 * receiver opens, such as Discord's Gateway, one worker process of the deployment holds each such connection and
 * keeps it open, and another takes it over when that one stops. Which process holds one is a lease of the cluster's
 * (cluster_leases, in the database's time): it is taken and renewed every round, given back on a clean stop, and lapses
 * when its holder dies, after which the next round of another process takes it. Nothing here knows a platform: a
 * module adds a source, which names the connections it wants now and holds one when asked. A connection that ends is
 * opened again after a backoff for as long as its lease is held; how it resumes is the source's.
 *
 * Two processes never hold one lease together, but one that was paused past its lease may still be connected for a
 * moment after another took over. What a connection hands on is therefore taken once by the receiver, by its own
 * delivery ids, and a source writes what it keeps of a connection only while it is that connection's holder.
 */

/** What a held connection says of itself while it is open. */
export type KeptConnectionStatus = { state: "connected" } | { state: "reconnecting"; reason: string };

/** Why a held connection ended, and how long to wait at least before it is opened again. */
export interface KeptConnectionEnd {
  reason: string;
  afterMs?: number;
}

export interface KeptConnectionSource {
  /** Unique among sources; the start of the names of its leases. */
  name: string;
  /** The keys of the connections wanted now, read every round. A key that changes is another connection. */
  wanted(): Promise<string[]>;
  /**
   * Holds one connection until it ends or `signal` aborts, telling `report` when it is connected. Asked again after
   * it ends, for as long as this process holds its lease. Throwing is an end with the reason `unreachable`.
   */
  hold(key: string, signal: AbortSignal, report: (status: KeptConnectionStatus) => Promise<void>): Promise<KeptConnectionEnd>;
  /** Told when a connection held here ended and waits to be opened again. */
  report?(key: string, status: KeptConnectionStatus): Promise<void>;
}

export interface KeptConnections {
  /** This process, as its leases name it. */
  readonly holder: string;
  add(source: KeptConnectionSource): void;
  /** Which process holds a connection's lease, and until when, or nothing when none holds it now. */
  leaseOf(source: string, key: string): Promise<{ holder: string; until: number } | undefined>;
  /** The keys this process holds now, by source: for tests and measures. */
  held(source: string): string[];
  /** Starts the rounds, the first at once. */
  start(): void;
  /** One round, as the timer runs it: leases taken and renewed, connections opened and closed. */
  round(): Promise<void>;
  /** Closes every connection held here and gives back their leases, so that another process takes them at once. */
  stop(): Promise<void>;
}

export const KEPT_CONNECTIONS = token<KeptConnections>("workspace.kept-connections", "connections the workers keep open, one holder each by a lease");

/**
 * A WebSocket to an outside address, as a kept connection opens one. Text frames only: what the platforms that need a
 * kept connection speak.
 */
export interface OutsideSocket {
  send(text: string): void;
  /** Closes with a code of RFC 6455 (1000, or 3000 to 4999). */
  close(code: number, reason?: string): void;
}
export interface OutsideSocketEvents {
  open(): void;
  message(text: string): void;
  /** Once, however it ended; 1006 when the connection was lost without a closing handshake. */
  close(code: number, reason: string): void;
}
export type OpenOutsideSocket = (url: string, on: OutsideSocketEvents) => OutsideSocket;

/** How the server opens an outside WebSocket: `openPublicSocket`, or a stand-in in tests. */
export const OUTSIDE_SOCKET = token<OpenOutsideSocket>("workspace.outside-socket", "WebSockets to outside wss addresses");

/**
 * Node's WebSocket, to `wss:` addresses only. Which hosts a platform's connection may reach is its connector's to
 * check: unlike the guarded HTTPS transport, Node's client takes no lookup of its own, so the address is not checked
 * against private networks here (connectors/discord accepts Discord's own hosts alone).
 */
export const openPublicSocket: OpenOutsideSocket = (url, on) => {
  if (URL.parse(url)?.protocol !== "wss:") throw new Error("An outside WebSocket must use wss.");
  const socket = new WebSocket(url);
  let closed = false;
  const end = (code: number, reason: string) => { if (!closed) { closed = true; on.close(code, reason); } };
  socket.addEventListener("open", () => on.open());
  socket.addEventListener("message", (event) => { if (typeof event.data === "string") on.message(event.data); });
  socket.addEventListener("close", (event) => end(event.code || 1006, event.reason));
  socket.addEventListener("error", () => end(1006, ""));
  return {
    send: (text) => { if (socket.readyState === WebSocket.OPEN) socket.send(text); },
    close: (code, reason) => { try { socket.close(code, reason); } catch { socket.close(); } },
  };
};

interface Held {
  source: KeptConnectionSource;
  key: string;
  controller: AbortController;
  done: Promise<void>;
}

const leaseName = (source: string, key: string) => `kept:${source}:${key}`;
const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) return resolve();
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
  signal.addEventListener("abort", done, { once: true });
});

export function keptConnections(options: {
  leases: Pick<ClusterRepository, "takeLease" | "releaseLease" | "lease" | "now">;
  /** This process, as its leases name it. Two processes never share it, even on one machine. */
  holder: string;
  /** How long a lease lasts unless renewed. A holder that stops without giving it back is replaced after this. */
  leaseMs?: number;
  /** How often leases are renewed and wanted connections looked for; well under `leaseMs`. */
  intervalMs?: number;
  backoff?(attempt: number): number;
  onError?(error: unknown): void;
}): KeptConnections {
  const { leases, holder } = options;
  const leaseMs = options.leaseMs ?? 30_000;
  const intervalMs = options.intervalMs ?? 10_000;
  const backoff = options.backoff ?? taskBackoff;
  const sources = new Map<string, KeptConnectionSource>();
  const held = new Map<string, Held>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> = Promise.resolve();
  let stopped = false;
  const fail = (error: unknown) => options.onError?.(error);

  async function keep(source: KeptConnectionSource, key: string, signal: AbortSignal) {
    let attempt = 0;
    while (!signal.aborted) {
      let connected = false;
      let end: KeptConnectionEnd;
      try {
        end = await source.hold(key, signal, async (status) => {
          if (status.state === "connected") connected = true;
          await source.report?.(key, status);
        });
      } catch (error) {
        fail(error);
        end = { reason: "unreachable" };
      }
      if (signal.aborted) return;
      // A connection that was open starts its backoff over: the platform dropped it, it did not refuse it.
      attempt = connected ? 1 : attempt + 1;
      try { await source.report?.(key, { state: "reconnecting", reason: end.reason }); } catch (error) { fail(error); }
      await pause(Math.max(end.afterMs ?? 0, backoff(attempt)), signal);
    }
  }

  function open(source: KeptConnectionSource, key: string) {
    const controller = new AbortController();
    const entry: Held = { source, key, controller, done: Promise.resolve() };
    entry.done = keep(source, key, controller.signal).catch(fail);
    held.set(leaseName(source.name, key), entry);
  }

  async function close(name: string, release: boolean) {
    const entry = held.get(name);
    if (!entry) return;
    held.delete(name);
    entry.controller.abort();
    await entry.done;
    // Given back only once the connection has closed and said where it stands, so that the next holder resumes from there.
    if (release) await leases.releaseLease(name, holder).catch(fail);
  }

  async function round() {
    if (stopped) return;
    for (const source of sources.values()) {
      let wanted: Set<string>;
      try { wanted = new Set(await source.wanted()); } catch (error) { fail(error); continue; }
      for (const entry of [...held.values()]) {
        if (entry.source === source && !wanted.has(entry.key)) await close(leaseName(source.name, entry.key), true);
      }
      for (const key of wanted) {
        if (stopped) return;
        const name = leaseName(source.name, key);
        try {
          const at = await leases.now();
          const lease = await leases.takeLease(name, holder, at, at + leaseMs);
          if (lease.holder === holder) {
            if (!held.has(name)) open(source, key);
          } else if (held.has(name)) {
            // Another process holds it: this one was cut off past its lease. It lets go without touching the lease.
            await close(name, false);
          }
        } catch (error) { fail(error); }
      }
    }
  }

  return {
    holder,
    add(source) {
      if (sources.has(source.name)) throw new Error(`The kept connections of ${source.name} are already added.`);
      sources.set(source.name, source);
    },
    async leaseOf(source, key) {
      const [lease, at] = await Promise.all([leases.lease(leaseName(source, key)), leases.now()]);
      return lease && lease.expiresAt > at ? { holder: lease.holder, until: lease.expiresAt } : undefined;
    },
    held: (source) => [...held.values()].filter((entry) => entry.source.name === source).map((entry) => entry.key),
    start() {
      if (timer || stopped) return;
      timer = setInterval(() => { running = running.then(round).catch(fail); }, intervalMs);
      timer.unref();
      running = running.then(round).catch(fail);
    },
    round: () => (running = running.then(round)),
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running.catch(() => undefined);
      await Promise.all([...held.keys()].map((name) => close(name, true)));
    },
  };
}
