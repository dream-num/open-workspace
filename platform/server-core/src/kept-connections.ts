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
  /**
   * The source found a later holder's fence where it writes: this holding is over. The keeper closes it and gives its
   * lease back, so that the next process to take it, this one included, does so under a fresh fence.
   */
  stale?: boolean;
}

/** Why a held connection was aborted, as its signal's `reason`: no longer wanted, the process stopping, or its lease lost. */
export const keptConnectionAborts = { unwanted: "unwanted", stopping: "stopping", lost: "lost" } as const;

/** What a holder is given with each connection it holds. */
export interface KeptConnectionHold {
  /** Aborted with one of `keptConnectionAborts` as its reason. */
  signal: AbortSignal;
  /**
   * The fencing token: when this process took the connection's lease, in the database's time. A later holder's is
   * greater, so what a holder writes about the connection names it, and a write from one that was replaced matches
   * nothing.
   */
  fence: number;
  report(status: KeptConnectionStatus): Promise<void>;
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
  hold(key: string, held: KeptConnectionHold): Promise<KeptConnectionEnd>;
  /** Told when a connection held here ended and waits to be opened again. */
  report?(key: string, status: KeptConnectionStatus, fence: number): Promise<void>;
  /**
   * A lease of this source's own length: how long it lasts unless renewed, and how often it is renewed and the
   * source's wanted connections are looked for. Without it the keeper's lengths hold. A source whose holder must be
   * replaced within seconds names a short one, as a call's voice session does (AGH-305); every renewal is a write to
   * the database for each connection held, so a short lease is for sources with few connections that need it.
   */
  lease?: { leaseMs: number; intervalMs: number };
}

export interface KeptConnections {
  /** This process, as its leases name it. */
  readonly holder: string;
  add(source: KeptConnectionSource): void;
  /** Which process holds a connection's lease, and until when, or nothing when none holds it now. */
  leaseOf(source: string, key: string): Promise<{ holder: string; until: number; fence: number } | undefined>;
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
 * A WebSocket to an outside address, as a kept connection opens one. Binary protocols opt in to binary frames.
 */
export interface OutsideSocket {
  send(text: string): void;
  sendBinary?(data: Uint8Array): void;
  /** Closes with a code of RFC 6455 (1000, or 3000 to 4999). */
  close(code: number, reason?: string): void;
}
export interface OutsideSocketEvents {
  open(): void;
  message(text: string): void;
  binary?(data: Uint8Array): void;
  /** Once, however it ended; 1006 when the connection was lost without a closing handshake. */
  close(code: number, reason: string): void;
}
/**
 * Opens a WebSocket to `url`, which must be `wss:` and on one of `hosts`: a name there allows itself and its
 * subdomains (`discord.gg` allows `gateway.discord.gg`). A connector names its platform's own hosts, so that a
 * connection never goes where an answer it read points to unless it is the platform's.
 */
export type OpenOutsideSocket = (url: string, on: OutsideSocketEvents, hosts: readonly string[]) => OutsideSocket;

/** How the server opens an outside WebSocket: `openPublicSocket`, or a stand-in in tests, behind `guardOutsideSocket`. */
export const OUTSIDE_SOCKET = token<OpenOutsideSocket>("workspace.outside-socket", "WebSockets to the outside wss hosts a connector names");

/** Whether `url` is `wss:`, without credentials, on one of `hosts` or a subdomain of one. */
export function allowedSocketAddress(url: string, hosts: readonly string[]) {
  const address = URL.parse(url);
  if (address?.protocol !== "wss:" || address.username || address.password) return false;
  const name = address.hostname.toLowerCase();
  return hosts.some((host) => host.length > 0 && (name === host.toLowerCase() || name.endsWith("." + host.toLowerCase())));
}

/** Refuses an address that is not `wss:` on the hosts given, whatever opens the socket behind it. */
export function guardOutsideSocket(open: OpenOutsideSocket): OpenOutsideSocket {
  return (url, on, hosts) => {
    if (!allowedSocketAddress(url, hosts)) throw new Error("An outside WebSocket must use wss and one of the hosts its connector names.");
    return open(url, on, hosts);
  };
}

/**
 * Node's WebSocket. Node's client takes no lookup of its own, so the address is not checked against private networks
 * as the guarded HTTPS transport checks it: only the hosts a connector names are reached.
 */
export const openPublicSocket: OpenOutsideSocket = guardOutsideSocket((url, on) => {
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  let closed = false;
  const end = (code: number, reason: string) => { if (!closed) { closed = true; on.close(code, reason); } };
  socket.addEventListener("open", () => on.open());
  socket.addEventListener("message", (event) => {
    if (typeof event.data === "string") on.message(event.data);
    else if (event.data instanceof ArrayBuffer) on.binary?.(new Uint8Array(event.data));
  });
  socket.addEventListener("close", (event) => end(event.code || 1006, event.reason));
  socket.addEventListener("error", () => end(1006, ""));
  return {
    sendBinary: (data) => { if (socket.readyState === WebSocket.OPEN) socket.send(data); },
    send: (text) => { if (socket.readyState === WebSocket.OPEN) socket.send(text); },
    close: (code, reason) => { try { socket.close(code, reason); } catch { socket.close(); } },
  };
});

interface Held {
  source: KeptConnectionSource;
  key: string;
  fence: number;
  /** When the lease may have lapsed, by this process's monotonic clock: past it, the connection is closed. */
  deadline: number;
  cancelDeadline?: () => void;
  controller: AbortController;
  done: Promise<void>;
}

const connectionPrefix = "kept:";
/** Each process that keeps connections holds one of these while it runs, so that every process knows how many share the work. */
const processPrefix = "kept-process:";
const leaseName = (source: string, key: string) => `${connectionPrefix}${source}:${key}`;
const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) return resolve();
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
  signal.addEventListener("abort", done, { once: true });
});

export function keptConnections(options: {
  leases: Pick<ClusterRepository, "takeLease" | "releaseLease" | "lease" | "leases" | "forgetLeases" | "now">;
  /** This process, as its leases name it. Two processes never share it, even on one machine. */
  holder: string;
  /** How long a lease lasts unless renewed. A holder that stops without giving it back is replaced after this. */
  leaseMs?: number;
  /** How often leases are renewed and wanted connections looked for; well under `leaseMs`. */
  intervalMs?: number;
  backoff?(attempt: number): number;
  /** This process's monotonic clock in milliseconds, for the deadlines of its leases. */
  clock?(): number;
  /** Arm a deadline on that clock and return its cancellation. */
  deadlineTimer?(delay: number, expire: () => void): () => void;
  onError?(error: unknown): void;
}): KeptConnections {
  const { leases, holder } = options;
  const leaseMs = options.leaseMs ?? 30_000;
  const intervalMs = options.intervalMs ?? 10_000;
  /** A source's lease and rounds: its own where it names them, the keeper's otherwise. */
  const lengths = (source: KeptConnectionSource) => {
    const lease = source.lease?.leaseMs ?? leaseMs;
    // A lease is treated as lapsed this much before the database would let another process take it.
    return { leaseMs: lease, intervalMs: source.lease?.intervalMs ?? intervalMs, margin: Math.min(5_000, Math.floor(lease / 5)) };
  };
  const backoff = options.backoff ?? taskBackoff;
  const clock = options.clock ?? (() => performance.now());
  const deadlineTimer = options.deadlineTimer ?? ((delay, expire) => {
    const timer = setTimeout(expire, delay);
    timer.unref?.();
    return () => clearTimeout(timer);
  });
  const sources = new Map<string, KeptConnectionSource>();
  const held = new Map<string, Held>();
  // Each lease name's holding that is closing: none is opened again under that name until it has closed, so that one
  // process never holds a connection twice, and a closing holding's last words cannot follow the next one's first.
  const closing = new Map<string, Promise<void>>();
  // One timer and one chain of rounds for each interval a source asks for: a slow round of the sources that renew
  // every ten seconds never holds up one that renews every two.
  const timers = new Map<number, ReturnType<typeof setInterval>>();
  const chains = new Map<number, Promise<void>>();
  let started = false;
  let stopped = false;
  let rounds = 0;
  /** How many processes keep connections, as the last round read it. */
  let processes = 1;
  /**
   * How long this process's own lease lasts: as long as the shortest lease any source names. A process that dies stops
   * counting toward the share as soon as the connections it held may be taken, so that the share it leaves behind is
   * not held back by a count that is no longer true.
   */
  const processLeaseMs = () => Math.min(leaseMs, ...[...sources.values()].map((source) => lengths(source).leaseMs));
  const fail = (error: unknown) => options.onError?.(error);
  const alive = (entry: Held) => !entry.controller.signal.aborted && clock() < entry.deadline;

  async function keep(entry: Held) {
    const { source, key, fence, controller: { signal } } = entry;
    let attempt = 0;
    // Never past the lease's deadline: a process that was paused or cut off from the database opens nothing again.
    while (alive(entry)) {
      let connected = false;
      let end: KeptConnectionEnd;
      try {
        end = await source.hold(key, { signal, fence, async report(status) {
          if (status.state === "connected") connected = true;
          await source.report?.(key, status, fence);
        } });
      } catch (error) {
        fail(error);
        end = { reason: "unreachable" };
      }
      if (!alive(entry)) return;
      if (end.stale) {
        void close(leaseName(source.name, key), true, "lost");
        return;
      }
      // A connection that was open starts its backoff over: the platform dropped it, it did not refuse it.
      attempt = connected ? 1 : attempt + 1;
      try { await source.report?.(key, { state: "reconnecting", reason: end.reason }, fence); } catch (error) { fail(error); }
      await pause(Math.max(end.afterMs ?? 0, backoff(attempt)), signal);
    }
  }

  /** Sets when the connection is closed unless its lease is renewed before. */
  function until(name: string, entry: Held, deadline: number) {
    entry.deadline = deadline;
    entry.cancelDeadline?.();
    entry.cancelDeadline = deadlineTimer(Math.max(0, deadline - clock()), () => { void close(name, false); });
  }

  function open(source: KeptConnectionSource, key: string, fence: number, deadline: number) {
    const name = leaseName(source.name, key);
    const entry: Held = { source, key, fence, deadline, controller: new AbortController(), done: Promise.resolve() };
    held.set(name, entry);
    until(name, entry, deadline);
    entry.done = keep(entry).catch(fail);
  }

  /** Closes a connection without holding up the round; `release` gives its lease back once it said where it stands. */
  function close(name: string, release: boolean, why: keyof typeof keptConnectionAborts = release ? "stopping" : "lost"): Promise<void> {
    const entry = held.get(name);
    if (!entry) return closing.get(name) ?? Promise.resolve();
    held.delete(name);
    entry.cancelDeadline?.();
    entry.controller.abort(keptConnectionAborts[why]);
    const closed = entry.done.then(async () => {
      if (release) await leases.releaseLease(name, holder).catch(fail);
    });
    closing.set(name, closed);
    void closed.finally(() => { if (closing.get(name) === closed) closing.delete(name); });
    return closed;
  }

  /**
   * One round for the sources given, or for all. `whole` is false for a round of the sources that renew at an interval
   * of their own: it leaves this process's own lease and the forgetting of old leases to the keeper's rounds.
   */
  async function round(only?: KeptConnectionSource[], whole = true) {
    if (stopped) return;
    if (whole) rounds++;
    // One reading of the database's time for the round, and this process's own clock taken before any lease is asked
    // for: a deadline counted from it is never later than the lease the database records.
    const began = clock();
    let at: number;
    try { at = await leases.now(); } catch (error) { fail(error); return; }
    const wanted: { source: KeptConnectionSource; key: string; name: string }[] = [];
    for (const source of only ?? sources.values()) {
      let keys: string[];
      try { keys = await source.wanted(); } catch (error) {
        fail(error);
        // What a source cannot say now it still wants: its connections are renewed below.
        keys = [...held.values()].filter((entry) => entry.source === source).map((entry) => entry.key);
      }
      const set = new Set(keys);
      for (const [name, entry] of held) if (entry.source === source && !set.has(entry.key)) void close(name, true, "unwanted");
      for (const key of set) wanted.push({ source, key, name: leaseName(source.name, key) });
    }
    if (stopped) return;
    // This process's share: as many new connections as the processes that keep connections divide among them, and one
    // more, so that a process that starts takes its part and one that stops is replaced at once.
    let share = Infinity;
    try {
      // Renewed and counted every round of every interval, at the shortest lease a source names (processLeaseMs).
      await leases.takeLease(processPrefix + holder, holder, at, at + processLeaseMs());
      processes = (await leases.leases(processPrefix)).filter((lease) => lease.expiresAt > at).length;
      share = Math.ceil(wanted.length / Math.max(1, processes)) + 1;
    } catch (error) { fail(error); }
    // Connections another process holds now are not asked for: only those held here are renewed, and free ones taken.
    // A lease another process let lapse is that process's death or its cutting off.
    let others = new Set<string>(), lapsed = new Set<string>();
    try {
      const prefix = only?.length === 1 ? leaseName(only[0].name, "") : connectionPrefix;
      for (const lease of await leases.leases(prefix)) {
        if (lease.holder === holder) {
          // A self-owned lease that is not held locally (after a late acquisition past its safety deadline or a local
          // expiry) must still be treated as urgent for short-lease sources so it is not stranded once `share` is full.
          if (!held.has(lease.name)) lapsed.add(lease.name);
          continue;
        }
        (lease.expiresAt > at ? others : lapsed).add(lease.name);
      }
    } catch (error) { fail(error); }
    let room = share - wanted.filter((item) => held.has(item.name)).length;
    // A name whose last holding is still closing is not taken again before it has closed.
    // Only a source with a lease of its own, whose takeover is bounded in seconds, takes a lapsed lease outside the
    // share; the others' lapsed connections are spread by the share as new ones are, so that after a crash the
    // processes that are left divide them instead of the first to look taking all.
    const urgent = (item: { source: KeptConnectionSource; name: string }) => item.source.lease !== undefined && lapsed.has(item.name);
    const asked = wanted.filter((item) => held.has(item.name) || (!others.has(item.name) && !closing.has(item.name) && (urgent(item) || room-- > 0)));
    await Promise.all(asked.map(async ({ source, key, name }) => {
      const length = lengths(source), deadline = began + length.leaseMs - length.margin;
      try {
        const lease = await leases.takeLease(name, holder, at, at + length.leaseMs);
        const mine = held.get(name);
        if (stopped) return;
        if (lease.holder !== holder) {
          // Another process holds it: this one was cut off past its lease. It lets go without touching the lease.
          if (mine) void close(name, false);
        } else if (mine && mine.fence === lease.takenAt && alive(mine)) {
          until(name, mine, deadline);
        } else {
          // A fresh fence or a locally expired holding needs a new connection after the old source has closed.
          if (mine) await close(name, false);
          await closing.get(name);
          // A delayed round may still own the database lease after its local safety deadline.
          if (stopped || held.has(name) || clock() >= deadline) return;
          open(source, key, lease.takenAt, deadline);
        }
      } catch (error) {
        // Not renewed: its deadline stands, and the connection closes when it passes.
        fail(error);
      }
    }));
    // Leases nobody renewed for long are forgotten: those of connections no longer wanted and of processes gone.
    if (whole && rounds % 30 === 1) await leases.forgetLeases(connectionPrefix.slice(0, -1), at - 10 * leaseMs).catch(fail);
  }

  /** Queues a round behind the rounds of its interval. */
  const queue = (interval: number, run: () => Promise<void>) => {
    const next = (chains.get(interval) ?? Promise.resolve()).then(run).catch(fail);
    chains.set(interval, next);
    return next;
  };
  /** The rounds of one interval: the keeper's own, which every source without a lease of its own shares, or a source's. */
  function arm(interval: number) {
    if (timers.has(interval) || stopped) return;
    const run = () => interval === intervalMs
      ? round([...sources.values()].filter((source) => lengths(source).intervalMs === intervalMs))
      : round([...sources.values()].filter((source) => lengths(source).intervalMs === interval), false);
    const timer = setInterval(() => { void queue(interval, run); }, interval);
    timer.unref();
    timers.set(interval, timer);
    void queue(interval, run);
  }

  return {
    holder,
    add(source) {
      if (sources.has(source.name)) throw new Error(`The kept connections of ${source.name} are already added.`);
      const own = source.lease;
      if (own && !(own.intervalMs > 0 && own.leaseMs >= 2 * own.intervalMs)) {
        throw new Error(`The lease of ${source.name} lasts at least two of its rounds.`);
      }
      sources.set(source.name, source);
      if (started) arm(lengths(source).intervalMs);
    },
    async leaseOf(source, key) {
      const [lease, at] = await Promise.all([leases.lease(leaseName(source, key)), leases.now()]);
      return lease && lease.expiresAt > at ? { holder: lease.holder, until: lease.expiresAt, fence: lease.takenAt } : undefined;
    },
    held: (source) => [...held.values()].filter((entry) => entry.source.name === source).map((entry) => entry.key),
    start() {
      if (started || stopped) return;
      started = true;
      for (const interval of new Set([intervalMs, ...[...sources.values()].map((source) => lengths(source).intervalMs)])) arm(interval);
    },
    round() {
      // After every round that runs now, and before any that a timer queues meanwhile: one round at a time per source.
      const all = Promise.all(chains.values()).then(() => round());
      const settled = all.catch(() => undefined);
      for (const interval of new Set([intervalMs, ...chains.keys()])) chains.set(interval, settled);
      return all;
    },
    async stop() {
      if (stopped) { await Promise.all(closing.values()); return; }
      stopped = true;
      for (const timer of timers.values()) clearInterval(timer);
      await Promise.all(chains.values());
      await Promise.all([...[...held.keys()].map((name) => close(name, true)), ...closing.values()]);
      await leases.releaseLease(processPrefix + holder, holder).catch(fail);
    },
  };
}
