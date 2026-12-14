// A stand-in for a server of the Redis protocol, for the tests of the bus between machines (N3,
// platform/server-core/src/bus/redis.ts): what the bus asks of Valkey, answered in RESP2 as Valkey answers it, with
// everything in memory. It can be stopped and started again on the same port, as a Valkey that goes away and comes
// back; what it held is kept, as a Valkey with persistence keeps it. It is not a cluster: the bus in cluster mode is
// tested on a real Valkey (WORKSPACE_TEST_REDIS_CLUSTER_URL).
//
//   PING, ECHO, QUIT, SELECT, AUTH, CLIENT …, INFO [section]     the connection, and `cluster_enabled:0`
//   PUBLISH, SUBSCRIBE, UNSUBSCRIBE                             pub/sub
//   SPUBLISH, SSUBSCRIBE, SUNSUBSCRIBE                          sharded pub/sub, apart from the other, as on Valkey
//   ZADD, ZREM, ZREMRANGEBYSCORE, ZRANGE … [WITHSCORES]         sorted sets, by index
//   HSET, HDEL, HGETALL                                         hashes
//   SET … [PX ms], GET, GETDEL                                  strings, as the bus's values read once
//   PEXPIRE [NX|XX|GT|LT], PTTL, DEL, EXISTS, FLUSHALL          keys, which expire when they are next touched
//   MULTI, EXEC, DISCARD                                        transactions
//
// `startGate(host, port)` is a TCP gate for a real server: everything passes until `stop`, which drops every
// connection and refuses new ones until `start`, as a network between a machine and Valkey that fails and recovers.
//
// Used in the tests' own process: `const { startRespServer, startGate } = await import(…)`. `node
// tests/support/resp-server.mjs` starts one on PORT, or a free port, and prints {"port":…} on its first line.
import { createServer, connect } from "node:net";
import { fileURLToPath } from "node:url";

const CRLF = "\r\n";
const encode = {
  simple: (text) => `+${text}${CRLF}`,
  error: (text) => `-${text}${CRLF}`,
  integer: (value) => `:${value}${CRLF}`,
  bulk: (value) => value === null || value === undefined ? `$-1${CRLF}` : `$${Buffer.byteLength(value)}${CRLF}${value}${CRLF}`,
  array: (items) => items === null ? `*-1${CRLF}` : `*${items.length}${CRLF}${items.join("")}`,
};
/** A reply written as an array of bulk strings and integers, as subscription replies are. */
const push = (...parts) => encode.array(parts.map((part) => typeof part === "number" ? encode.integer(part) : encode.bulk(part)));

class Failure extends Error {}

/** Reads commands, as arrays of bulk strings, from what a connection sent; keeps what is not whole yet. */
function reader() {
  let buffer = Buffer.alloc(0);
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    const commands = [];
    for (;;) {
      if (!buffer.length) break;
      if (buffer[0] !== 0x2a) {
        // An inline command, as `redis-cli` and people at a terminal send.
        const end = buffer.indexOf(CRLF);
        if (end < 0) break;
        commands.push(buffer.subarray(0, end).toString().trim().split(/\s+/).filter(Boolean));
        buffer = buffer.subarray(end + 2);
        continue;
      }
      let at = buffer.indexOf(CRLF);
      if (at < 0) break;
      const count = Number(buffer.subarray(1, at).toString());
      let offset = at + 2;
      const args = [];
      let whole = true;
      for (let i = 0; i < count; i++) {
        at = buffer.indexOf(CRLF, offset);
        if (at < 0 || buffer[offset] !== 0x24) { whole = false; break; }
        const length = Number(buffer.subarray(offset + 1, at).toString());
        const start = at + 2;
        if (buffer.length < start + length + 2) { whole = false; break; }
        args.push(buffer.subarray(start, start + length).toString());
        offset = start + length + 2;
      }
      if (!whole) break;
      commands.push(args);
      buffer = buffer.subarray(offset);
    }
    return commands;
  };
}

/** A score as ZREMRANGEBYSCORE takes it: -inf, +inf, a number, or `(` before one that is left out. */
function bound(text, low) {
  const open = text.startsWith("(");
  const value = text.replace(/^\(/, "");
  const number = value === "-inf" ? -Infinity : value === "+inf" || value === "inf" ? Infinity : Number(value);
  if (Number.isNaN(number)) throw new Failure("ERR min or max is not a float");
  return (score) => low ? (open ? score > number : score >= number) : (open ? score < number : score <= number);
}

const formatScore = (score) => String(score);

export async function startRespServer(options = {}) {
  /** key → { type: "zset" | "hash", value: Map, expiresAt?: number } or { type: "string", value: string, expiresAt?: number } */
  const keys = new Map();
  const channels = { plain: new Map(), sharded: new Map() };
  const sockets = new Set();
  const log = [];
  const now = options.now ?? Date.now;

  const live = (key) => {
    const entry = keys.get(key);
    if (entry && entry.expiresAt !== undefined && entry.expiresAt <= now()) {
      keys.delete(key);
      return undefined;
    }
    return entry;
  };
  const of = (key, type, make) => {
    const entry = live(key);
    if (entry && entry.type !== type) throw new Failure("WRONGTYPE Operation against a key holding the wrong kind of value");
    if (entry || !make) return entry;
    const made = { type, value: new Map() };
    keys.set(key, made);
    return made;
  };
  const emptied = (key, entry) => { if (entry && !entry.value.size) keys.delete(key); };
  const sorted = (entry) => [...entry.value].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  function deliver(kind, channel, message) {
    const listeners = channels[kind].get(channel);
    if (!listeners) return 0;
    for (const socket of listeners) socket.write(push(kind === "plain" ? "message" : "smessage", channel, message));
    return listeners.size;
  }

  /** Runs one command that is not about the connection's own state, and answers its reply, encoded. */
  function run(name, args) {
    switch (name) {
      case "PING": return args.length ? encode.bulk(args[0]) : encode.simple("PONG");
      case "ECHO": return encode.bulk(args[0]);
      case "SELECT": case "AUTH": case "CLIENT": return encode.simple("OK");
      case "INFO": return encode.bulk(["# Server", "redis_version:7.2.0", "", "# Cluster", "cluster_enabled:0", ""].join(CRLF));
      case "PUBLISH": return encode.integer(deliver("plain", args[0], args[1]));
      case "SPUBLISH": return encode.integer(deliver("sharded", args[0], args[1]));
      case "FLUSHALL": keys.clear(); return encode.simple("OK");
      case "DEL": case "EXISTS": {
        let count = 0;
        for (const key of args) if (live(key)) { count++; if (name === "DEL") keys.delete(key); }
        return encode.integer(count);
      }
      case "PEXPIRE": {
        const [key, ms, mode] = args;
        const entry = live(key);
        if (!entry) return encode.integer(0);
        const at = now() + Number(ms);
        const current = entry.expiresAt ?? Infinity;
        const allowed = !mode ? true : mode.toUpperCase() === "NX" ? entry.expiresAt === undefined : mode.toUpperCase() === "XX" ? entry.expiresAt !== undefined
          : mode.toUpperCase() === "GT" ? at > current : mode.toUpperCase() === "LT" ? at < current : (() => { throw new Failure(`ERR Unsupported option ${mode}`); })();
        if (!allowed) return encode.integer(0);
        entry.expiresAt = at;
        return encode.integer(1);
      }
      case "PTTL": {
        const entry = live(args[0]);
        return encode.integer(!entry ? -2 : entry.expiresAt === undefined ? -1 : Math.max(0, entry.expiresAt - now()));
      }
      case "ZADD": {
        const [key, ...pairs] = args;
        if (!pairs.length || pairs.length % 2) throw new Failure("ERR syntax error");
        const entry = of(key, "zset", true);
        let added = 0;
        for (let i = 0; i < pairs.length; i += 2) {
          const score = Number(pairs[i]);
          if (Number.isNaN(score)) throw new Failure("ERR value is not a valid float");
          if (!entry.value.has(pairs[i + 1])) added++;
          entry.value.set(pairs[i + 1], score);
        }
        return encode.integer(added);
      }
      case "ZREM": {
        const [key, ...members] = args;
        const entry = of(key, "zset", false);
        let removed = 0;
        for (const member of members) if (entry?.value.delete(member)) removed++;
        emptied(key, entry);
        return encode.integer(removed);
      }
      case "ZREMRANGEBYSCORE": {
        const [key, min, max] = args;
        const entry = of(key, "zset", false);
        const [low, high] = [bound(min, true), bound(max, false)];
        let removed = 0;
        for (const [member, score] of entry?.value ?? []) if (low(score) && high(score)) { entry.value.delete(member); removed++; }
        emptied(key, entry);
        return encode.integer(removed);
      }
      case "ZCARD": return encode.integer(of(args[0], "zset", false)?.value.size ?? 0);
      case "ZREMRANGEBYRANK": {
        const [key, start, stop] = args;
        const entry = of(key, "zset", false);
        if (!entry) return encode.integer(0);
        const all = sorted(entry);
        const index = (text) => Number(text) < 0 ? all.length + Number(text) : Number(text);
        const selected = all.slice(Math.max(0, index(start)), index(stop) + 1);
        for (const [member] of selected) entry.value.delete(member);
        emptied(key, entry);
        return encode.integer(selected.length);
      }
      case "ZRANGE": {
        const [key, start, stop, ...rest] = args;
        if (rest.some((word) => word.toUpperCase() !== "WITHSCORES")) throw new Failure("ERR syntax error");
        const entry = of(key, "zset", false);
        const all = entry ? sorted(entry) : [];
        const index = (text) => { const n = Number(text); return n < 0 ? all.length + n : n; };
        const chosen = all.slice(Math.max(0, index(start)), index(stop) + 1);
        const withScores = rest.length > 0;
        return encode.array(chosen.flatMap(([member, score]) => withScores ? [encode.bulk(member), encode.bulk(formatScore(score))] : [encode.bulk(member)]));
      }
      case "HSET": {
        const [key, ...pairs] = args;
        if (!pairs.length || pairs.length % 2) throw new Failure("ERR wrong number of arguments for 'hset' command");
        const entry = of(key, "hash", true);
        let added = 0;
        for (let i = 0; i < pairs.length; i += 2) {
          if (!entry.value.has(pairs[i])) added++;
          entry.value.set(pairs[i], pairs[i + 1]);
        }
        return encode.integer(added);
      }
      case "HDEL": {
        const [key, ...fields] = args;
        const entry = of(key, "hash", false);
        let removed = 0;
        for (const field of fields) if (entry?.value.delete(field)) removed++;
        emptied(key, entry);
        return encode.integer(removed);
      }
      case "HGETALL": {
        const entry = of(args[0], "hash", false);
        return encode.array([...entry?.value ?? []].flatMap(([field, value]) => [encode.bulk(field), encode.bulk(value)]));
      }
      case "SET": {
        const [key, value, ...rest] = args;
        if (value === undefined) throw new Failure("ERR wrong number of arguments for 'set' command");
        let expiresAt;
        for (let i = 0; i < rest.length; i++) {
          if (rest[i].toUpperCase() !== "PX" || !(Number(rest[i + 1]) > 0)) throw new Failure("ERR syntax error");
          expiresAt = now() + Number(rest[++i]);
        }
        keys.set(key, { type: "string", value, ...(expiresAt === undefined ? {} : { expiresAt }) });
        return encode.simple("OK");
      }
      case "GET": case "GETDEL": {
        const entry = live(args[0]);
        if (entry && entry.type !== "string") throw new Failure("WRONGTYPE Operation against a key holding the wrong kind of value");
        if (entry && name === "GETDEL") keys.delete(args[0]);
        return encode.bulk(entry?.value ?? null);
      }
      default: throw new Failure(`ERR unknown command '${name.toLowerCase()}'`);
    }
  }

  function serve(socket) {
    sockets.add(socket);
    const read = reader();
    const subscribed = { plain: new Set(), sharded: new Set() };
    let queued;
    const leave = (kind, list) => {
      const names = list.length ? list : [...subscribed[kind]];
      const verb = kind === "plain" ? "unsubscribe" : "sunsubscribe";
      if (!names.length) return push(verb, null, subscribed.plain.size + subscribed.sharded.size);
      return names.map((channel) => {
        subscribed[kind].delete(channel);
        const listeners = channels[kind].get(channel);
        listeners?.delete(socket);
        if (listeners && !listeners.size) channels[kind].delete(channel);
        return push(verb, channel, subscribed.plain.size + subscribed.sharded.size);
      }).join("");
    };
    const join = (kind, list) => list.map((channel) => {
      subscribed[kind].add(channel);
      const listeners = channels[kind].get(channel) ?? channels[kind].set(channel, new Set()).get(channel);
      listeners.add(socket);
      return push(kind === "plain" ? "subscribe" : "ssubscribe", channel, subscribed.plain.size + subscribed.sharded.size);
    }).join("");
    const forget = () => {
      sockets.delete(socket);
      leave("plain", []);
      leave("sharded", []);
    };
    socket.on("close", forget);
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk) => {
      let out = "";
      for (const [given, ...args] of read(chunk)) {
        const name = String(given ?? "").toUpperCase();
        log.push([name, ...args]);
        try {
          if (name === "QUIT") { socket.end(encode.simple("OK")); return; }
          if (name === "MULTI") {
            if (queued) throw new Failure("ERR MULTI calls can not be nested");
            queued = [];
            out += encode.simple("OK");
          } else if (name === "EXEC") {
            if (!queued) throw new Failure("ERR EXEC without MULTI");
            const commands = queued;
            queued = undefined;
            out += encode.array(commands.map(([n, a]) => { try { return run(n, a); } catch (error) { return encode.error(error.message); } }));
          } else if (name === "DISCARD") {
            if (!queued) throw new Failure("ERR DISCARD without MULTI");
            queued = undefined;
            out += encode.simple("OK");
          } else if (queued) {
            queued.push([name, args]);
            out += encode.simple("QUEUED");
          } else if (name === "SUBSCRIBE") out += join("plain", args);
          else if (name === "SSUBSCRIBE") out += join("sharded", args);
          else if (name === "UNSUBSCRIBE") out += leave("plain", args);
          else if (name === "SUNSUBSCRIBE") out += leave("sharded", args);
          else out += run(name, args);
        } catch (error) {
          if (!(error instanceof Failure)) throw error;
          out += encode.error(error.message);
        }
      }
      if (out) socket.write(out);
    });
  }

  const server = createServer(serve);
  const listen = (port) => new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(server.address().port); });
  });
  const port = await listen(options.port ?? 0);
  let running = true;
  const stop = async () => {
    if (!running) return;
    running = false;
    const closed = new Promise((resolve) => server.close(() => resolve()));
    for (const socket of sockets) socket.destroy();
    await closed;
  };
  return {
    port,
    url: `redis://127.0.0.1:${port}`,
    /** Every command received, in order, by name and arguments. */
    log,
    /** Goes away: every connection is dropped and new ones are refused. What it holds is kept. */
    stop,
    /** Comes back on the same port. */
    async start() {
      if (running) return;
      await listen(port);
      running = true;
    },
    close: stop,
  };
}

/** A TCP gate in front of a server at `host`:`port`, which `stop` closes and `start` opens again on the same port. */
export async function startGate(host, port) {
  const pairs = new Set();
  const server = createServer((socket) => {
    const upstream = connect(port, host);
    const pair = [socket, upstream];
    pairs.add(pair);
    const end = () => { pairs.delete(pair); socket.destroy(); upstream.destroy(); };
    socket.on("error", end).on("close", end);
    upstream.on("error", end).on("close", end);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  const listen = (at) => new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(at, "127.0.0.1", () => { server.off("error", reject); resolve(server.address().port); });
  });
  const own = await listen(0);
  let running = true;
  const stop = async () => {
    if (!running) return;
    running = false;
    const closed = new Promise((resolve) => server.close(() => resolve()));
    for (const [socket, upstream] of pairs) { socket.destroy(); upstream.destroy(); }
    pairs.clear();
    await closed;
  };
  return {
    port: own,
    stop,
    async start() {
      if (running) return;
      await listen(own);
      running = true;
    },
    close: stop,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const server = await startRespServer({ port: Number(process.env.PORT ?? 0) });
  console.log(JSON.stringify({ port: server.port }));
}
