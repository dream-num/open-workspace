import { createHash, randomUUID } from "node:crypto";
import { busDown, type Bus, type BusState, type PresenceEntry } from "./bus.ts";

/*
 * The bus on the Redis protocol (N3; docs/design/cluster.md, sections 4, 5 and 14; decision 0017): what every machine
 * of a cluster shares, spoken to Valkey 7.2 or later, standalone or in cluster mode, through the `redis` client
 * (node-redis). WORKSPACE_BUS names it (config.ts); a machine that runs alone keeps the bus in memory and never loads
 * the client.
 *
 * - Whether the server is a cluster is asked once, at start (`INFO cluster`). On a cluster, channels are sharded
 *   (SPUBLISH, SSUBSCRIBE), so each lives on one shard and a message is not copied to every node; on a standalone
 *   server they are PUBLISH and SUBSCRIBE.
 * - Presence is a sorted set of members scored by when each expires, with their values in a hash beside it, both under
 *   one hash tag so that one shard holds them and a transaction can touch both. Both keys expire after their last
 *   entry, so a group nobody is in any more leaves nothing behind.
 * - A value read once is a key of its own with an expiry, set with SET … PX and taken with GETDEL (Valkey 6.2 and later).
 * - The bus is down while a connection it needs is not ready: `ready` refuses with a retryable 503, `publish` answers
 *   false, presence is refused. The client reconnects by itself, with a pause that grows to two seconds, and
 *   subscribes again before it says it is ready; then `onResume` tells since when the bus was down, and whoever relies
 *   on it reads what it missed from the database.
 *
 * RESP2 is spoken, which every server of the Redis protocol and every proxy in front of one understands; nothing here
 * needs RESP3. Two connections on a standalone server: one for commands, which refuses at once while it reconnects
 * rather than queue, and one for subscriptions. The cluster client keeps its own per node.
 */

export interface RedisBusOptions {
  /** The addresses WORKSPACE_BUS gives: one server, or nodes of one cluster, the first that answers describing it. */
  urls: string[];
  /** Put in front of every channel and key, so that several workspaces, or tests, can share one server. */
  namespace?: string;
  now?: () => number;
  /** Told of a connection's trouble, once each time the bus goes down. Never given the addresses. */
  log?(message: string): void;
  /** How long the first connection may take before the server refuses to start. */
  connectTimeoutMs?: number;
  /** How long a command may wait before it counts as refused. */
  commandTimeoutMs?: number;
  /** How often the state of the connections is looked at again, besides when they say it changed. */
  checkMs?: number;
}

export interface RedisBus extends Bus {
  /** Whether the server is a Valkey cluster, whose channels are sharded. */
  readonly cluster: boolean;
}

/** What the bus asks of a connection to a standalone server, or of the cluster client. */
interface Connection {
  readonly isReady: boolean;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  connect(): Promise<unknown>;
  destroy(): void;
}
type Listener = (message: string, channel: string) => void;
interface Standalone extends Connection {
  duplicate(overrides?: object): Standalone;
  sendCommand(args: string[]): Promise<unknown>;
  multi(): { addCommand(args: string[]): unknown; exec(): Promise<unknown[]> };
  publish(channel: string, message: string): Promise<unknown>;
  subscribe(channel: string, listener: Listener): Promise<void>;
  unsubscribe(channel: string, listener: Listener): Promise<void>;
}
interface Cluster extends Connection {
  readonly masters: { client?: { isReady: boolean }; pubSub?: { client?: { isReady: boolean } } }[];
  multi(routing: string): { addCommand(firstKey: string, isReadonly: boolean, args: string[]): unknown; exec(): Promise<unknown[]> };
  sPublish(channel: string, message: string): Promise<unknown>;
  sSubscribe(channel: string, listener: Listener): Promise<void>;
  sUnsubscribe(channel: string, listener: Listener): Promise<void>;
}

/** The commands and channels of one kind of server, the same to the rest of the bus. */
interface Wire {
  up(): boolean;
  /** Runs `commands` as one transaction on the shard of `key`, and answers their replies. */
  transaction(key: string, commands: string[][]): Promise<unknown[]>;
  publish(channel: string, message: string): Promise<unknown>;
  subscribe(channel: string, listener: Listener): Promise<void>;
  unsubscribe(channel: string, listener: Listener): Promise<void>;
  watch(changed: () => void): void;
  connect(): Promise<void>;
  destroy(): void;
}

/** Reconnects for as long as the bus is open: never gives up, waits up to two seconds, with jitter. */
const reconnect = (retries: number) => Math.min(2 ** retries * 50, 2_000) + Math.floor(Math.random() * 200);

/** The address with its password left out, for no message ever to carry it. */
const withoutSecrets = (url: string) => {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch { return "the address"; }
};

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms} ms.`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * Connects to the server WORKSPACE_BUS names and answers the bus once its connections are ready. Refuses when no
 * address answers within `connectTimeoutMs`: a machine of a cluster does not start without its bus.
 */
export async function createRedisBus(options: RedisBusOptions): Promise<RedisBus> {
  if (!options.urls.length) throw new Error("The bus on the Redis protocol needs an address.");
  const redis = await import("redis");
  const now = options.now ?? Date.now;
  const namespace = options.namespace ?? "";
  const connectTimeout = options.connectTimeoutMs ?? 10_000;
  const commandTimeout = options.commandTimeoutMs ?? 5_000;

  // Whether the server is a cluster, from the first address that answers.
  let cluster: boolean | undefined;
  const refusals: string[] = [];
  for (const url of options.urls) {
    const probe = redis.createClient({ url, RESP: 2, socket: { connectTimeout, reconnectStrategy: false } }) as unknown as Standalone;
    probe.on("error", () => {});
    try {
      await within(probe.connect(), connectTimeout, withoutSecrets(url));
      cluster = /^cluster_enabled:1\s*$/m.test(String(await within(probe.sendCommand(["INFO", "cluster"]), commandTimeout, withoutSecrets(url))));
      break;
    } catch (error) {
      refusals.push(`${withoutSecrets(url)}: ${message(error)}`);
    } finally {
      probe.destroy();
    }
  }
  if (cluster === undefined) throw new Error(`The bus WORKSPACE_BUS names did not answer (${refusals.join("; ")}).`);

  let wire: Wire;
  if (!cluster) {
    const client = redis.createClient({
      url: options.urls[0], RESP: 2, disableOfflineQueue: true, name: "open-workspace-bus",
      socket: { connectTimeout, reconnectStrategy: reconnect },
    }) as unknown as Standalone;
    // Subscriptions wait for the connection to come back rather than fail, so that they are sent again with it.
    const subscriber = client.duplicate({ disableOfflineQueue: false });
    wire = {
      up: () => client.isReady && subscriber.isReady,
      async transaction(_key, commands) {
        const multi = client.multi();
        for (const command of commands) multi.addCommand(command);
        return await multi.exec();
      },
      publish: (channel, text) => client.publish(channel, text),
      subscribe: (channel, listener) => subscriber.subscribe(channel, listener),
      unsubscribe: (channel, listener) => subscriber.unsubscribe(channel, listener),
      watch(changed) {
        for (const connection of [client, subscriber]) {
          for (const event of ["ready", "reconnecting", "end", "error"]) connection.on(event, changed);
        }
      },
      async connect() { await Promise.all([client.connect(), subscriber.connect()]); },
      destroy() {
        subscriber.destroy();
        client.destroy();
      },
    };
  } else {
    // The nodes the cluster describes are reached with the credentials and TLS of the addresses given.
    const first = new URL(options.urls[0]!);
    const tls = first.protocol === "rediss:";
    const client = redis.createCluster({
      rootNodes: options.urls.map((url) => ({ url })), RESP: 2,
      defaults: {
        ...(first.username ? { username: decodeURIComponent(first.username) } : {}),
        ...(first.password ? { password: decodeURIComponent(first.password) } : {}),
        socket: tls ? { tls: true, connectTimeout, reconnectStrategy: reconnect } : { connectTimeout, reconnectStrategy: reconnect },
      },
    }) as unknown as Cluster;
    wire = {
      // Every primary's connection and the sharded subscriptions on it.
      up: () => client.isReady && client.masters.every((node) => (node.client?.isReady ?? true) && (node.pubSub?.client?.isReady ?? true)),
      async transaction(key, commands) {
        const multi = client.multi(key);
        for (const command of commands) multi.addCommand(command[1], false, command);
        return await multi.exec();
      },
      publish: (channel, text) => client.sPublish(channel, text),
      subscribe: (channel, listener) => client.sSubscribe(channel, listener),
      unsubscribe: (channel, listener) => client.sUnsubscribe(channel, listener),
      watch(changed) {
        for (const event of ["node-ready", "node-reconnecting", "node-disconnect", "node-error", "connect", "disconnect", "error"]) client.on(event, changed);
      },
      async connect() { await client.connect(); },
      destroy() { client.destroy(); },
    };
  }

  let closed = false;
  // Nothing is down or back before the first connection is made: connecting is not an outage.
  let started = false;
  let down: number | undefined;
  let lastTrouble: string | undefined;
  const resumes = new Set<(since: number) => void>();
  const check = () => {
    if (closed || !started) return;
    const up = wire.up();
    if (!up && down === undefined) {
      down = now();
      options.log?.(`The bus between machines is down${lastTrouble ? `: ${lastTrouble}` : ""}. Nothing that was saved is lost; it is tried again.`);
    } else if (up && down !== undefined) {
      const since = down;
      down = undefined;
      lastTrouble = undefined;
      for (const listener of [...resumes]) {
        try { listener(since); } catch (error) { options.log?.(`A listener of the bus failed: ${message(error)}`); }
      }
    }
  };
  // A connection says it changed before its own state follows; look once the event has run its course.
  wire.watch((...args: unknown[]) => {
    if (args[0] instanceof Error) lastTrouble = args[0].message;
    setImmediate(check);
  });
  try {
    await within(wire.connect(), connectTimeout, "The bus WORKSPACE_BUS names");
  } catch (error) {
    wire.destroy();
    throw new Error(`The bus WORKSPACE_BUS names could not be reached: ${message(error)}`);
  }
  started = true;
  const timer = setInterval(check, options.checkMs ?? 1_000);
  timer.unref();

  const state = (): BusState => !closed && down === undefined && wire.up() ? "up" : "down";
  const usable = () => { if (state() === "down") throw busDown(); };
  /** A command that the server refuses or does not answer: the bus is treated as down until it says otherwise. */
  const command = async <T>(run: () => Promise<T>): Promise<T> => {
    usable();
    try {
      return await within(run(), commandTimeout, "The bus");
    } catch (error) {
      lastTrouble = message(error);
      check();
      throw busDown();
    }
  };

  // One listener per channel on the server, which hands each message to every handler of this machine.
  const channels = new Map<string, { handlers: Set<(message: string) => void>; listener: Listener; ready: Promise<void> }>();
  const name = (channel: string) => `${namespace}${channel}`;
  // Presence: `{group}` is the hash tag both keys share.
  const keys = (group: string) => {
    const tag = `${namespace}workspace.presence:{${group}}`;
    return { members: `${tag}:expires`, values: `${tag}:values` };
  };

  return {
    shared: true,
    cluster,
    state,
    ready: usable,
    async admit(key, limit, windowMs) {
      const name = namespace + "workspace.rate:" + createHash("sha256").update(key).digest("hex");
      const at = now();
      // A single shard serializes pruning, insertion and counting. Trim the
      // newest excess entries so retries cannot move the window forward.
      const replies = await command(() => wire.transaction(name, [
        ["ZREMRANGEBYSCORE", name, "-inf", String(at - windowMs)],
        ["ZADD", name, String(at), randomUUID()],
        ["ZCARD", name],
        ["ZREMRANGEBYRANK", name, String(limit), "-1"],
        ["PEXPIRE", name, String(windowMs)],
      ]));
      if (typeof replies[2] !== "number") throw busDown();
      return replies[2] <= limit;
    },
    async publish(channel, text) {
      if (state() === "down") return false;
      try {
        await within(wire.publish(name(channel), text), commandTimeout, "The bus");
        return true;
      } catch (error) {
        lastTrouble = message(error);
        check();
        return false;
      }
    },
    async subscribed(channel) {
      const entry = channels.get(channel);
      if (!entry) throw busDown();
      await within(entry.ready, commandTimeout, "The bus subscription");
      usable();
    },
    subscribe(channel, handler) {
      let entry = channels.get(channel);
      if (!entry) {
        const handlers = new Set<(message: string) => void>();
        const listener: Listener = (text) => {
          for (const each of [...handlers]) {
            try { each(text); } catch (error) { options.log?.(`A subscriber of the bus failed: ${message(error)}`); }
          }
        };
        const ready = wire.subscribe(name(channel), listener);
        entry = { handlers, listener, ready };
        channels.set(channel, entry);
        ready.catch((error: unknown) => options.log?.(`The bus could not subscribe to ${channel}: ${message(error)}`));
      }
      const own = entry;
      const wrapped = (text: string) => { if (!closed) handler(text); };
      own.handlers.add(wrapped);
      return () => {
        own.handlers.delete(wrapped);
        if (own.handlers.size || channels.get(channel) !== own) return;
        channels.delete(channel);
        if (!closed) wire.unsubscribe(name(channel), own.listener).catch(() => { /* Gone with the connection. */ });
      };
    },
    onResume(listener) {
      const wrapped = (since: number) => { if (!closed) listener(since); };
      resumes.add(wrapped);
      return () => { resumes.delete(wrapped); };
    },
    presence: {
      async put(group, member, value, ttlMs) {
        const { members, values } = keys(group);
        const ttl = String(Math.max(1, Math.ceil(ttlMs)));
        await command(() => wire.transaction(members, [
          ["ZADD", members, String(now() + ttlMs), member],
          ["HSET", values, member, value],
          // Each key lives as long as its longest entry: set when it has no expiry, lengthened when this one is later.
          ["PEXPIRE", members, ttl, "NX"], ["PEXPIRE", members, ttl, "GT"],
          ["PEXPIRE", values, ttl, "NX"], ["PEXPIRE", values, ttl, "GT"],
        ]));
      },
      async remove(group, member) {
        const { members, values } = keys(group);
        await command(() => wire.transaction(members, [["ZREM", members, member], ["HDEL", values, member]]));
      },
      async list(group) {
        const { members, values } = keys(group);
        // What expired is dropped and the rest read in one transaction. A value whose member expired stays in the hash
        // until the key does: dropping it here could drop the value of someone who came back meanwhile.
        const replies = await command(() => wire.transaction(members, [
          ["ZREMRANGEBYSCORE", members, "-inf", String(now())],
          ["ZRANGE", members, "0", "-1", "WITHSCORES"],
          ["HGETALL", values],
        ]));
        const scored = (replies[1] ?? []) as string[];
        const pairs = (replies[2] ?? []) as string[];
        const valueOf = new Map<string, string>();
        for (let i = 0; i + 1 < pairs.length; i += 2) valueOf.set(String(pairs[i]), String(pairs[i + 1]));
        const entries: PresenceEntry[] = [];
        for (let i = 0; i + 1 < scored.length; i += 2) {
          const member = String(scored[i]);
          entries.push({ member, value: valueOf.get(member) ?? "", expiresAt: Number(scored[i + 1]) });
        }
        return entries.sort((a, b) => a.member < b.member ? -1 : a.member > b.member ? 1 : 0);
      },
    },
    once: {
      async put(key, value, ttlMs) {
        const name = `${namespace}workspace.once:${key}`;
        await command(() => wire.transaction(name, [["SET", name, value, "PX", String(Math.max(1, Math.ceil(ttlMs)))]]));
      },
      async take(key) {
        const name = `${namespace}workspace.once:${key}`;
        const [value] = await command(() => wire.transaction(name, [["GETDEL", name]]));
        return typeof value === "string" ? value : undefined;
      },
    },
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      channels.clear();
      resumes.clear();
      wire.destroy();
    },
  };
}
