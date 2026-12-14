import { WorkspaceError } from "@open-workspace/core/errors";
import { token } from "../module.ts";

/*
 * The bus between machines (N3; docs/design/cluster.md, sections 4, 5 and 14; decision 0017). It carries what is not
 * authoritative from one machine to every other: committed events for the live channel's connections, notices that
 * a cached setting or permission changed, and presence that expires by itself. The database stays the only truth: a
 * message on the bus is a hint, which may be lost or repeated, and whoever relies on one reads the database again
 * when the bus says it may have missed some (`onResume`).
 *
 * One machine needs no server: `createMemoryBus` keeps everything in the process. A cluster speaks the Redis protocol
 * to Valkey, standalone or in cluster mode, through the `redis` client; that implementation comes with the client.
 * Both answer this interface, so nothing that uses the bus knows which it has:
 *
 * - `publish` and `subscribe` are Redis's PUBLISH and SUBSCRIBE, sharded (SPUBLISH, SSUBSCRIBE) in cluster mode, so
 *   a channel lives on one shard. A message published goes to every machine subscribed, the publisher's included.
 * - Presence is a sorted set of members scored by when each expires, with their values in a hash beside it, under
 *   one hash tag so that both are on one shard: `put` is ZADD and HSET, `list` drops what expired and reads the rest.
 * - A value read once is a key with an expiry: `put` is SET with PX, `take` is GETDEL, so that of two machines that
 *   take it at once only one gets it (N4: the collaboration service's session tickets, which any machine may redeem).
 */

/** Whether messages reach the other machines now. */
export type BusState = "up" | "down";

/** Someone present in a group, with what they said about themselves and when that runs out unless said again. */
export interface PresenceEntry { member: string; value: string; expiresAt: number }

/** Who is present where: entries that expire unless they are put again. Not authoritative. */
export interface Presence {
  /** Says that `member` is present in `group`, with `value`, for `ttlMs`. Refused while the bus is down. */
  put(group: string, member: string, value: string, ttlMs: number): Promise<void>;
  /** Says that `member` left `group`. Refused while the bus is down. */
  remove(group: string, member: string): Promise<void>;
  /** Who is present in `group` now, by member. Refused while the bus is down. */
  list(group: string): Promise<PresenceEntry[]>;
}

/**
 * Values any machine may take, once, before they run out: a ticket one machine hands out and another redeems. Not
 * authoritative, and lost with the bus.
 */
export interface OnceValues {
  /** Keeps `value` under `key` for `ttlMs`, replacing what was there. Refused while the bus is down. */
  put(key: string, value: string, ttlMs: number): Promise<void>;
  /** The value under `key`, removed in the same step, or `undefined` when it ran out or was taken. Refused while the bus is down. */
  take(key: string): Promise<string | undefined>;
}

export interface Bus {
  /**
   * Whether messages leave this process: false for the bus of one machine. Something that only matters between
   * machines, such as relaying every committed event, is done only on a shared bus.
   */
  readonly shared: boolean;
  state(): BusState;
  /**
   * Throws a retryable `unavailable` while the bus is down. For what may not begin without it: a new collaboration
   * session, whose changes other machines would not hear of (CL-06).
   */
  ready(): void;
  /** Sends `message` to every machine subscribed to `channel`. Answers whether it left: a message is a hint, never a duty. */
  publish(channel: string, message: string): Promise<boolean>;
  /** Calls `handler` with each message on `channel`, from every machine, this one included. Answers the function that stops it. */
  subscribe(channel: string, handler: (message: string) => void): () => void;
  /** Wait for the broker's subscription acknowledgement before exposing a new receiver. */
  subscribed?(channel: string): Promise<void>;
  /**
   * Calls `listener` each time the bus is back after being down, with when it went down: what was published
   * meanwhile is lost, so whoever relies on the bus reads from the database what changed since then.
   */
  onResume(listener: (since: number) => void): () => void;
  /** Count an admission across processes, without extending the window on refusal. */
  admit(key: string, limit: number, windowMs: number): Promise<boolean>;
  presence: Presence;
  once: OnceValues;
  close(): Promise<void>;
}

export const BUS = token<Bus>("workspace.bus", "the bus between the machines of a cluster");

/** The channels the platform uses. A module's own channel starts with its id. */
export const busChannels = {
  /** Committed events, as `{ from, event }`, relayed to the live channel's connections on every machine (events/bus.ts). */
  events: "workspace.events",
  /** Notices that something cached changed, as `{ from, topic, key }` (bus/notices.ts). */
  notices: "workspace.notices",
} as const;

/** How long a caller refused while the bus is down is asked to wait before trying again. */
export const BUS_RETRY_SECONDS = 5;

export function busDown(retryAfter = BUS_RETRY_SECONDS) {
  return new WorkspaceError("unavailable", "The bus between the workspace's machines is not answering. Nothing that was saved is lost; try again in a moment.", { retryable: true, retryAfter });
}

/**
 * A bus in memory: shared by the buses `connect` makes, which stand for machines. `stop` and `start` take the bus
 * down and bring it back, as a Valkey that stops and starts again does. With `shared: false` it is the bus of one
 * machine, which never goes down.
 */
export function createBusNetwork(options: { now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  const handlers = new Map<string, Set<(message: string) => void>>();
  const groups = new Map<string, Map<string, PresenceEntry>>();
  const values = new Map<string, { value: string; expiresAt: number }>();
  const admissions = new Map<string, number[]>();
  let pruneAfter = 0;
  const resumeListeners = new Set<(since: number) => void>();
  let down: number | undefined;

  const live = (group: string) => {
    const entries = groups.get(group);
    if (!entries) return [];
    const at = now();
    for (const [member, entry] of entries) if (entry.expiresAt <= at) entries.delete(member);
    if (!entries.size) groups.delete(group);
    return [...entries.values()].sort((a, b) => a.member < b.member ? -1 : a.member > b.member ? 1 : 0);
  };

  function connect(connection: { shared?: boolean } = {}): Bus {
    const shared = connection.shared ?? true;
    const mine = new Set<{ channel: string; handler: (message: string) => void }>();
    const resumes = new Set<(since: number) => void>();
    let closed = false;
    const state = (): BusState => !closed && down === undefined ? "up" : "down";
    const usable = () => { if (state() === "down") throw busDown(); };
    return {
      shared,
      state,
      ready: usable,
      async admit(key, limit, windowMs) {
        usable();
        const at = now();
        if (at >= pruneAfter) {
          for (const [name, entries] of admissions) if (entries.every(expiry => expiry <= at)) admissions.delete(name);
          pruneAfter = at + windowMs;
        }
        const entries = (admissions.get(key) ?? []).filter(expiry => expiry > at);
        if (entries.length >= limit) return false;
        entries.push(at + windowMs);
        admissions.set(key, entries);
        return true;
      },
      async publish(channel, message) {
        if (state() === "down") return false;
        // Delivered after the publisher goes on, as over a network.
        for (const handler of [...handlers.get(channel) ?? []]) {
          setImmediate(() => {
            if (down !== undefined) return;
            try { handler(message); } catch { /* A subscriber's trouble is its own. */ }
          });
        }
        return true;
      },
      subscribe(channel, handler) {
        const entry = { channel, handler: (message: string) => { if (!closed) handler(message); } };
        mine.add(entry);
        const set = handlers.get(channel) ?? handlers.set(channel, new Set()).get(channel)!;
        set.add(entry.handler);
        return () => {
          mine.delete(entry);
          set.delete(entry.handler);
        };
      },
      onResume(listener) {
        const wrapped = (since: number) => { if (!closed) listener(since); };
        resumes.add(wrapped);
        resumeListeners.add(wrapped);
        return () => {
          resumes.delete(wrapped);
          resumeListeners.delete(wrapped);
        };
      },
      presence: {
        async put(group, member, value, ttlMs) {
          usable();
          const entries = groups.get(group) ?? groups.set(group, new Map()).get(group)!;
          entries.set(member, { member, value, expiresAt: now() + ttlMs });
        },
        async remove(group, member) {
          usable();
          groups.get(group)?.delete(member);
        },
        async list(group) {
          usable();
          return live(group).map((entry) => ({ ...entry }));
        },
      },
      once: {
        async put(key, value, ttlMs) {
          usable();
          values.set(key, { value, expiresAt: now() + ttlMs });
        },
        async take(key) {
          usable();
          const entry = values.get(key);
          values.delete(key);
          return entry && entry.expiresAt > now() ? entry.value : undefined;
        },
      },
      async close() {
        closed = true;
        for (const entry of mine) handlers.get(entry.channel)?.delete(entry.handler);
        mine.clear();
        for (const listener of resumes) resumeListeners.delete(listener);
        resumes.clear();
      },
    };
  }

  return {
    connect,
    /** Takes the bus down: nothing is published, presence is refused, `ready` throws. What it held is kept, as a restarted Valkey with persistence would. */
    stop() { down ??= now(); },
    /** Brings the bus back and tells every machine since when it was down. */
    start() {
      if (down === undefined) return;
      const since = down;
      down = undefined;
      for (const listener of [...resumeListeners]) {
        try { listener(since); } catch { /* A listener's trouble is its own. */ }
      }
    },
  };
}

/** The bus of one machine: everything stays in the process, and it is never down. */
export function createMemoryBus(options: { now?: () => number } = {}): Bus {
  return createBusNetwork(options).connect({ shared: false });
}
