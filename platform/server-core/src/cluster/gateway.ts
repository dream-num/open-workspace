import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Agent, createServer as createHttpServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Duplex } from "node:stream";
import { API } from "@open-workspace/core/api";
import { LIVE_ROUTE } from "@open-workspace/core/live";
import { gatewayAdmission } from "./gateway-admission.ts";
import { liveEgress } from "./live-egress.ts";
import type { Endpoint, Routes } from "./service.ts";

/*
 * The `gateway` role (N5; docs/design/cluster.md, sections 9 and 10): the way in of a cluster. It reads where each
 * process of `api`, `live` and `collab` answers from the roster every few seconds, and sends every request to one that can
 * answer it: the page, API and MCP rotate across API processes. Live prefers its own pool. Collaboration uses
 * consistent hashing on the unit id among `collab` processes, so that the requests of one document reach one machine,
 * as the Univer Server SDK recommends, and those that name no unit by who asks. A WebSocket stays where it was upgraded.
 *
 * A machine that joins is sent requests once its processes are in the roster, within a reload; one that drains, is
 * removed or goes silent is left out at the next. Between two reloads, a process that refuses the connection or answers
 * 503 is passed over for a few seconds, and a request that can be sent again is sent to the next one, so a machine
 * that stops costs no request a retry does not fix (CL-12). Nothing here needs configuration.
 *
 * Where the bus says the roster changed (`watch`), the gateway reads it again at once: a machine that joined is sent
 * requests as soon as it serves, and one that drains or was removed is left out before the next reload (design,
 * section 9: "It reloads the roster every few seconds and when the bus says it changed").
 */

/** How often the roster is read again. "Every few seconds" (design, section 9): a new machine is sent requests within 10. */
export const RELOAD_MS = 2_000;
/** How long a process that refused a connection is passed over before it is tried again. nginx's `fail_timeout` is 10 s. */
export const PASS_OVER_MS = 5_000;
/** The largest body kept so that its request can be sent again to another process. Larger ones are sent once. */
export const REPLAYABLE_BYTES = 1024 * 1024;
/** Points each process has on the ring: enough that each holds about its share, as ketama's 160 do. */
const POINTS = 160;

/** The routes the gateway answers itself rather than sending on: whether it runs, and whether it has somewhere to send. */
export const gatewayHealth = { live: "/workspace-api/health/live", ready: "/workspace-api/health/ready" } as const;

/**
 * The unit a request of collaboration is about, from its path or its query, or `undefined` for one that is about no
 * unit or is not collaboration's. Collaboration is everything under `/universer-api/`, the Univer Server SDK's prefix.
 */
export function collaborationOf(url: string): { unit?: string } | undefined {
  const parsed = URL.parse(url, "http://gateway");
  if (!parsed || !parsed.pathname.startsWith("/universer-api/")) return undefined;
  const unit = unitOf(parsed);
  return unit ? { unit } : {};
}

/**
 * The Univer Server SDK names a unit in its paths as `/unit/<id>` (snapshots, changesets, comments) or `/history/<id>`,
 * and the editors' own routes beside them as `/object/<id>`; a few reads name it in the query as `unitID`. Its one
 * WebSocket (`/universer-api/comb/connect`) and its session tickets name none: those are kept together by who asks
 * (`stickyKey`), so that a ticket is presented where it was given until the tickets are shared (N4).
 */
const unitInPath = /\/(?:unit|object|history)\/([A-Za-z0-9_-]{1,128})(?:\/|$)/;

/** What keeps one client's requests that name no unit on one `collab` process: its session, its token, or its address. */
export function stickyKey(headers: IncomingHttpHeaders, from: string | undefined) {
  const session = /(?:^|;\s*)(?:__Host-)?ow_session=([^;]+)/.exec(String(headers.cookie ?? ""))?.[1];
  return session ?? (typeof headers.authorization === "string" ? headers.authorization : undefined) ?? from;
}
function unitOf(url: URL) {
  const found = unitInPath.exec(url.pathname);
  if (found && found[1] !== "-") return found[1];
  return url.searchParams.get("unitID") ?? url.searchParams.get("unitId") ?? url.searchParams.get("unit") ?? undefined;
}

/** A ring of points for consistent hashing: each process owns the keys that hash just below its points. */
export function hashRing(endpoints: readonly Endpoint[]) {
  const points: { at: number; endpoint: Endpoint }[] = [];
  for (const endpoint of endpoints) {
    for (let index = 0; index < POINTS; index += 1) points.push({ at: hash(`${endpoint.node}/${endpoint.address}#${index}`), endpoint });
  }
  points.sort((left, right) => left.at - right.at);
  return {
    /** The processes in the order a key tries them: its owner first, then the next distinct ones around the ring. */
    order(key: string): Endpoint[] {
      if (!points.length) return [];
      const at = hash(key);
      let low = 0;
      let high = points.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (points[middle].at < at) low = middle + 1; else high = middle;
      }
      const seen = new Set<string>();
      const ordered: Endpoint[] = [];
      for (let step = 0; step < points.length && ordered.length < endpoints.length; step += 1) {
        const { endpoint } = points[(low + step) % points.length];
        const id = `${endpoint.node}/${endpoint.address}`;
        if (!seen.has(id)) { seen.add(id); ordered.push(endpoint); }
      }
      return ordered;
    },
  };
}
/** A stable subset of API endpoints handles keyed writes. The remaining
 * processes still serve other traffic and can take over a failed write. */
export function affinityOwners(endpoints: readonly Endpoint[], limit = endpoints.length, preferredNode?: string) {
  const ordered = hashRing(endpoints).order("api-affinity");
  // Keep the hash order within each group. A missing or draining node has no entries in the current roster.
  if (preferredNode) ordered.sort((a, b) => Number(b.node === preferredNode) - Number(a.node === preferredNode));
  const ring = hashRing(ordered.slice(0, limit));
  const backups = ordered.slice(limit);
  return { order: (key: string) => [...ring.order(key), ...backups] };
}

const hash = (text: string) => createHash("md5").update(text).digest().readUInt32BE(0);

/** Headers that belong to one connection and are not sent on (RFC 9110, section 7.6.1). */
const hopByHop = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);

export interface GatewayOptions {
  /** Restrict the live route to the ready live pool even during an outage. */
  liveDedicated?: boolean;
  /** Optional affinity for a buffered API request. It never selects a host outside the healthy roster. */
  apiAffinity?(request: IncomingMessage, body: Buffer): string | undefined;
  /** All gateways elect the same preferred processes, with the rest retained for failover. */
  affinityLimit?: number;
  /** Prefer ready API processes on this roster node when selecting the subset. */
  affinityNode?: string;
  /** Where requests go now: the cluster's routes, read from the roster. */
  routes(): Promise<Routes>;
  /** Calls `changed` each time the roster may have changed; answers the function that stops it. */
  watch?(changed: () => void): () => void | Promise<void>;
  reloadMs?: number;
  passOverMs?: number;
  /** PEM files to serve TLS with; none serves plain HTTP. */
  tls?: { certificate: string; key: string } | { bundle: Buffer };
  /** Told of each request sent on, and to which process: for the tests and the logs. */
  onForward?(endpoint: Endpoint, request: IncomingMessage): void;
  /**
   * Told of each request once its answer ended, for the metrics (N7): the role it was for (`gateway` for the gateway's
   * own health), its status (0 when the connection ended first), how long it took and how many processes it was sent to.
   */
  onAnswered?(answer: GatewayAnswer): void;
  onError?(error: unknown): void;
}

export interface GatewayAnswer { role: GatewayRole; status: number; seconds: number; attempts: number }
export type GatewayRole = "api" | "collab" | "live" | "gateway";

/** What the gateway holds now, read when its metrics are scraped (N7). */
export interface GatewayStats {
  /** The processes it sends to by role, and of them those passed over for now after a refusal. */
  routes: Record<"api" | "collab" | "live", { routable: number; passedOver: number }>;
  /** Requests being answered now. */
  inFlight: number;
  /** WebSocket connections joined to a process now, by role. */
  sockets: Record<"api" | "collab" | "live", number>;
  /** When the roster was last read, in milliseconds since 1970; 0 before it ever was. */
  rosterReadAt: number;
  closing: boolean;
}

export interface Gateway {
  server: Server;
  /** Reads the roster again now. */
  reload(): Promise<void>;
  /** The routes it sends by. */
  current(): Routes;
  stats(): GatewayStats;
  listen(port: number, host?: string): Promise<number>;
  /** Stops taking connections, lets requests in hand finish for `graceMs`, then ends the rest. */
  close(graceMs?: number): Promise<void>;
}

export async function startGateway(options: GatewayOptions): Promise<Gateway> {
  // Reuse only buffered HTTP connections. Upgrades and streamed requests
  // keep their own sockets, including when a process drains.
  const upstreamPool = new Agent({ keepAlive: true, timeout: 5_000 });
  const admission = gatewayAdmission();
  const paceLive = liveEgress();
  const passOverMs = options.passOverMs ?? PASS_OVER_MS;
  let routes: Routes = { api: [], collab: [] };
  let ring = hashRing([]);
  let apiRing = affinityOwners([]);
  let turn = 0;
  let closing = false;
  const passedOver = new Map<string, number>();
  const keyOf = (endpoint: Endpoint) => `${endpoint.node}/${endpoint.address}`;
  const upgraded = new Set<Duplex>();
  let inFlight = 0;
  let rosterReadAt = 0;
  const sockets = { api: 0, collab: 0, live: 0 };
  let liveTurn = 0;
  // Include handshakes in the load so a reconnect wave is spread before
  // the first upgrade succeeds. Keys survive a roster refresh.
  const liveLoad = new Map<string, number>();
  const load = (endpoint: Endpoint) => liveLoad.get(keyOf(endpoint)) ?? 0;
  function reserve(endpoint: Endpoint) {
    const key = keyOf(endpoint);
    liveLoad.set(key, load(endpoint) + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const left = load(endpoint) - 1;
      if (left > 0) liveLoad.set(key, left);
      else liveLoad.delete(key);
    };
  }

  // One reading at a time; one asked for while another runs is read once it ends, so that none is missed.
  let reading: Promise<void> | undefined;
  let again = false;
  function reload(): Promise<void> {
    if (reading) { again = true; return reading; }
    reading = readRequested();
    return reading;
  }
  async function readRequested() {
    try {
      do {
        again = false;
        await read();
      } while (again);
    } finally { reading = undefined; }
  }
  async function read() {
    try {
      const next = await options.routes();
      routes = next;
      admission.retain(new Set(next.api.map(keyOf)));
      rosterReadAt = Date.now();
      ring = hashRing(next.collab);
      if (options.apiAffinity) apiRing = affinityOwners(next.api, options.affinityLimit, options.affinityNode);
      const known = new Set([...next.api, ...next.collab, ...(next.live ?? [])].map(keyOf));
      for (const key of passedOver.keys()) if (!known.has(key)) passedOver.delete(key);
    } catch (error) {
      // The roster could not be read: the last one known still holds, and the next reload tries again.
      options.onError?.(error);
    }
  }
  await reload();
  const timer = setInterval(() => void reload(), options.reloadMs ?? RELOAD_MS);
  timer.unref();
  const unwatch = options.watch?.(() => { if (!closing) void reload(); });

  function roleOf(request: IncomingMessage): "api" | "collab" | "live" {
    const path = request.url ?? "/";
    if ((options.liveDedicated || routes.live?.length) && path.split("?", 1)[0] === LIVE_ROUTE) return "live";
    return collaborationOf(path) && routes.collab.length ? "collab" : "api";
  }

  /** The processes a request tries, in order, those passed over last. */
  function candidates(request: IncomingMessage, body?: Buffer, route?: string): Endpoint[] {
    const collaboration = collaborationOf(request.url ?? "/");
    let ordered: Endpoint[];
    const role = roleOf(request);
    if (request.url?.split("?", 1)[0] === LIVE_ROUTE) {
      // Keep live rotation independent of intervening HTTP traffic.
      function balanced(list: Endpoint[]) {
        if (!list.length) return [];
        const start = liveTurn % list.length;
        return [...list.slice(start), ...list.slice(0, start)].sort((a, b) => load(a) - load(b));
      }
      liveTurn++;
      ordered = balanced(routes.live ?? []);
      if (!options.liveDedicated) ordered.push(...balanced(routes.api));
    } else if (role === "collab" && collaboration) {
      const key = collaboration.unit ?? stickyKey(request.headers, request.socket.remoteAddress);
      ordered = key ? ring.order(key) : rotate(routes.collab);
    } else {
      const key = body && routes.api.length > 1 && options.apiAffinity?.(request, body);
      ordered = key ? apiRing.order(key) : rotate(routes.api);
      // Choose before forwarding. Never move an affinity owner or replay
      // an executed request. Equal pressure preserves round robin.
      if (!key && route && ordered.length > 1 && ordered.every(endpoint => admission.observed(keyOf(endpoint)))) {
        ordered.sort((a, b) => admission.pressure(keyOf(a), route) - admission.pressure(keyOf(b), route));
      }
    }
    const now = Date.now();
    const healthy = ordered.filter((endpoint) => (passedOver.get(keyOf(endpoint)) ?? 0) <= now);
    return [...healthy, ...ordered.filter((endpoint) => !healthy.includes(endpoint))];
  }
  function rotate(list: Endpoint[]) {
    if (!list.length) return [];
    turn = (turn + 1) % list.length;
    return [...list.slice(turn), ...list.slice(0, turn)];
  }
  const passOver = (endpoint: Endpoint) => passedOver.set(keyOf(endpoint), Date.now() + passOverMs);

  function forwardedHeaders(request: IncomingMessage, keep: (name: string) => boolean): IncomingHttpHeaders {
    const headers: IncomingHttpHeaders = {};
    for (const [name, value] of Object.entries(request.headers)) if (keep(name)) headers[name] = value;
    const from = request.socket.remoteAddress ?? "";
    headers["x-forwarded-for"] = request.headers["x-forwarded-for"] ? `${request.headers["x-forwarded-for"]}, ${from}` : from;
    headers["x-forwarded-proto"] = options.tls ? "https" : String(request.headers["x-forwarded-proto"] ?? "http");
    if (request.headers.host) headers["x-forwarded-host"] = request.headers.host;
    return headers;
  }

  const unavailable = (response: ServerResponse, message: string) => {
    if (response.headersSent) return response.destroy();
    response.writeHead(503, { "content-type": "application/json", "retry-after": "1", "cache-control": "no-store" })
      .end(JSON.stringify({ code: "unavailable", message }));
  };

  const isHealth = (request: IncomingMessage) => request.method === "GET" && (request.url === gatewayHealth.live || request.url === gatewayHealth.ready);

  async function handle(request: IncomingMessage, response: ServerResponse, tally: { attempts: number }) {
    const path = request.url ?? "/";
    if (isHealth(request)) {
      const ready = !closing && routes.api.length > 0;
      const status = path === gatewayHealth.live || ready ? 200 : 503;
      response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      return response.end(JSON.stringify(path === gatewayHealth.live ? { live: true } : ready ? { ready: true } : { ready: false, reason: closing ? "The gateway is shutting down." : "No machine of the cluster serves the API now." }));
    }
    if (!routes.api.length && !routes.collab.length && !routes.live?.length) return unavailable(response, "No machine of the cluster can answer this now. Try again in a moment.");
    // A body that is kept can be sent again to another process when the first cannot take it.
    const length = Number(request.headers["content-length"] ?? 0);
    const bodiless = !request.headers["transfer-encoding"] && !length;
    const replayable = bodiless || (!request.headers["transfer-encoding"] && length <= REPLAYABLE_BYTES);
    let body: Buffer | undefined;
    if (replayable && !bodiless) {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      body = Buffer.concat(chunks);
    }
    const route = path.split("?", 1)[0];
    const limited = request.method === "POST" && replayable && route.startsWith(`${API}/capabilities/`);
    const tried = candidates(request, body, limited ? route : undefined);
    if (!tried.length) return unavailable(response, "No machine of the cluster can answer this now. Try again in a moment.");
    const headers = forwardedHeaders(request, (name) => !hopByHop.has(name));
    for (const [index, endpoint] of tried.entries()) {
      const last = !replayable || index === tried.length - 1;
      const release = limited ? await admission.acquire(keyOf(endpoint), route, length, response) : undefined;
      if (response.destroyed) {
        if (release) release();
        return;
      }
      if (release === false) {
        response.writeHead(503, { "content-type": "application/json", "retry-after": "1", "cache-control": "no-store" })
          .end(JSON.stringify({ code: "unavailable", message: "The server is busy. Try again shortly.", retryable: true, retryAfter: 1, admitted: false }));
        return;
      }
      tally.attempts += 1;
      const outcome = await send(endpoint, request, response, headers, body, replayable ? undefined : request, last, limited)
        .finally(() => release?.(response.headersSent && response.statusCode >= 200 && response.statusCode < 300));
      if (outcome === "done") return;
      passOver(endpoint);
      if (!replayable) return;
    }
    unavailable(response, "No machine of the cluster could answer this now. Try again in a moment.");
  }

  /** Sends one request to one process. `retry` when it could not take it and another may. */
  function send(endpoint: Endpoint, request: IncomingMessage, response: ServerResponse, headers: IncomingHttpHeaders, body: Buffer | undefined, stream: IncomingMessage | undefined, last: boolean, limited: boolean) {
    return new Promise<"done" | "retry">((resolve) => {
      const at = endpoint.address.lastIndexOf(":");
      let answered = false;
      const upstream = httpRequest({
        host: endpoint.address.slice(0, at).replace(/^\[|\]$/g, ""), port: Number(endpoint.address.slice(at + 1)), method: request.method, path: request.url,
        headers: body ? { ...headers, "content-length": String(body.length) } : headers, agent: stream ? false : upstreamPool,
      }, (answer) => {
        if (limited && !closing && routes.api.some(api => keyOf(api) === keyOf(endpoint))) {
          admission.observe(keyOf(endpoint), Number(answer.headers["x-workspace-window"]));
        }
        // A busy route is not a failed machine. Retrying every refusal on
        // the next API would double traffic and break writer affinity.
        if (answer.statusCode === 503 && answer.headers["x-workspace-admission"] !== "refused" && !last && (body || !stream)) {
          answer.resume();
          return resolve("retry");
        }
        answered = true;
        const sent: Record<string, string | string[]> = {};
        for (const [name, value] of Object.entries(answer.headers)) {
          if (value !== undefined && !hopByHop.has(name) && name !== "x-workspace-window" && name !== "x-workspace-admission") sent[name] = value;
        }
        response.writeHead(answer.statusCode ?? 502, answer.statusMessage, sent);
        answer.pipe(response);
        answer.on("error", () => response.destroy());
        response.on("close", () => { if (!answer.complete) upstream.destroy(); });
        answer.on("end", () => resolve("done"));
        answer.on("close", () => resolve("done"));
      });
      upstream.on("error", (error) => {
        if (answered) { response.destroy(); return resolve("done"); }
        options.onError?.(error);
        resolve(last ? (unavailable(response, "The machine that took this request stopped before it answered. Try again."), "done") : "retry");
      });
      options.onForward?.(endpoint, request);
      if (stream) stream.pipe(upstream);
      else upstream.end(body);
    });
  }

  /** A WebSocket: sent to a process as any request is, then joined to it byte for byte until either side ends. */
  async function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    upgraded.add(socket);
    socket.on("close", () => upgraded.delete(socket));
    socket.on("error", () => socket.destroy());
    const refuse = () => {
      if (!socket.destroyed) socket.end("HTTP/1.1 503 Service Unavailable\r\nRetry-After: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    };
    if (closing) return refuse();
    const headers = forwardedHeaders(request, (name) => name !== "proxy-connection" && name !== "keep-alive");
    const pool = routes;
    for (const endpoint of candidates(request)) {
      if (socket.destroyed) return;
      const release = request.url?.split("?", 1)[0] === LIVE_ROUTE ? reserve(endpoint) : undefined;
      if (release) socket.once("close", release);
      let accepted = false;
      const joined = await new Promise<boolean>((resolve) => {
        const at = endpoint.address.lastIndexOf(":");
        const upstream = httpRequest({ host: endpoint.address.slice(0, at).replace(/^\[|\]$/g, ""), port: Number(endpoint.address.slice(at + 1)), method: request.method, path: request.url, headers, agent: false });
        upstream.on("upgrade", (answer, upstreamSocket, upstreamHead) => {
          if (socket.destroyed) {
            upstreamSocket.destroy();
            return resolve(true);
          }
          accepted = true;
          const role = pool.live?.includes(endpoint) ? "live" : pool.collab.includes(endpoint) && collaborationOf(request.url ?? "/") ? "collab" : "api";
          sockets[role] += 1;
          socket.once("close", () => { sockets[role] -= 1; });
          const lines = [`HTTP/1.1 ${answer.statusCode} ${answer.statusMessage}`];
          for (let index = 0; index < answer.rawHeaders.length; index += 2) lines.push(`${answer.rawHeaders[index]}: ${answer.rawHeaders[index + 1]}`);
          socket.write(`${lines.join("\r\n")}\r\n\r\n`);
          if (upstreamHead.length) socket.write(upstreamHead);
          if (head.length) upstreamSocket.write(head);
          if (release && request.socket.remoteAddress) paceLive(request.socket.remoteAddress, upstreamSocket, socket);
          upstreamSocket.pipe(socket).pipe(upstreamSocket);
          upstreamSocket.on("error", () => socket.destroy());
          upstreamSocket.on("close", () => socket.destroy());
          socket.on("close", () => upstreamSocket.destroy());
          resolve(true);
        });
        // Refused before the upgrade, with an answer of its own: that answer is the client's.
        upstream.on("response", (answer) => {
          if (answer.statusCode === 503) { answer.resume(); return resolve(false); }
          const lines = [`HTTP/1.1 ${answer.statusCode} ${answer.statusMessage}`];
          for (let index = 0; index < answer.rawHeaders.length; index += 2) lines.push(`${answer.rawHeaders[index]}: ${answer.rawHeaders[index + 1]}`);
          socket.write(`${lines.join("\r\n")}\r\n\r\n`);
          answer.pipe(socket);
          resolve(true);
        });
        upstream.on("error", (error) => { options.onError?.(error); resolve(false); });
        options.onForward?.(endpoint, request);
        upstream.end();
      });
      if (!accepted && release) {
        socket.off("close", release);
        release();
      }
      if (joined) return;
      passOver(endpoint);
    }
    refuse();
  }

  const handler = (request: IncomingMessage, response: ServerResponse) => {
    const started = performance.now();
    const role: GatewayRole = isHealth(request) ? "gateway" : roleOf(request);
    const tally = { attempts: 0 };
    inFlight += 1;
    response.once("close", () => {
      inFlight -= 1;
      options.onAnswered?.({ role, status: response.headersSent ? response.statusCode : 0, seconds: (performance.now() - started) / 1000, attempts: tally.attempts });
    });
    handle(request, response, tally).catch((error: unknown) => {
      options.onError?.(error);
      unavailable(response, "The gateway could not send this on. Try again.");
    });
  };
  const tls = options.tls;
  const cert = tls && ("bundle" in tls ? tls.bundle : readFileSync(tls.certificate));
  const server: Server = tls
    ? createHttpsServer({ cert, key: "bundle" in tls || tls.key === tls.certificate ? cert : readFileSync(tls.key) }, handler) as unknown as Server
    : createHttpServer(handler);
  server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => void upgrade(request, socket, head).catch((error: unknown) => {
    options.onError?.(error);
    socket.destroy();
  }));

  return {
    server, reload, current: () => routes,
    stats() {
      const now = Date.now();
      const count = (list: Endpoint[]) => {
        const away = list.filter((endpoint) => (passedOver.get(keyOf(endpoint)) ?? 0) > now).length;
        return { routable: list.length - away, passedOver: away };
      };
      return { routes: { api: count(routes.api), collab: count(routes.collab), live: count(routes.live ?? []) }, inFlight, sockets: { ...sockets }, rosterReadAt, closing };
    },
    listen: (port, host = "127.0.0.1") => new Promise<number>((resolve, reject) => {
      server.once("error", reject).listen(port, host, () => resolve((server.address() as { port: number }).port));
    }),
    async close(graceMs = 30_000) {
      closing = true;
      admission.retain(new Set());
      clearInterval(timer);
      await unwatch?.();
      if (!server.listening) return upstreamPool.destroy();
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      let wait: NodeJS.Timeout | undefined;
      await Promise.race([closed, new Promise<void>((resolve) => { wait = setTimeout(resolve, graceMs); })]);
      clearTimeout(wait);
      server.closeAllConnections();
      for (const socket of upgraded) socket.destroy();
      upstreamPool.destroy();
      await closed;
    },
  };
}
