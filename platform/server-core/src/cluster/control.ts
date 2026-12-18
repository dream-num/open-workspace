import { type Agent as HttpsAgent, request as httpsRequest, createServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { availableParallelism, freemem, loadavg, totalmem } from "node:os";
import { checkServerIdentity, type PeerCertificate, type TLSSocket } from "node:tls";
import { HEARTBEAT_MS, type ClusterRole, type NodeLoad, type NodeState } from "@open-workspace/core/cluster";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Cluster } from "./service.ts";

/*
 * How machines speak to each other once they joined (N2; design, section 9): over TLS with certificates the cluster's
 * authority signed on both sides.
 *
 * - The control listener runs on every machine that holds the stores. It takes the heartbeats of the machines that
 *   have no database (media, recorder, speech), lets a machine leave, and gives the roster to whoever routes. Each
 *   request is checked against the roster in the database as it comes, so a machine removed is refused at once.
 * - The agent runs on a machine without the stores: it keeps its row alive through a control listener, and answers
 *   calls from the machines that hold the stores, such as an `api` placing a call on a `media` machine, at its own
 *   address. Which callers it takes it learns with each heartbeat.
 * - The roster a control listener gives (`/cluster/roster`) carries the routes of people's requests too: where each
 *   process of `api`, `live` and `collab` answers, which a `gateway` machine, which has no database, reads every few seconds.
 * - A machine without the stores has no bus either, so it asks a control listener to tell it when the roster changes
 *   (`/cluster/changes`, answered once the bus says it did): an agent then learns at once of a machine removed, and a
 *   gateway of a machine that joined or left, without waiting for their next heartbeat or reload (N3).
 */

/** How long a control listener holds a request for the roster's next change before it answers that there was none. */
export const CHANGES_WAIT_MS = 25_000;

/** Who a machine is in its cluster, as `init` or `join` left it in the node file (node-file.ts). */
export interface NodeIdentity {
  cluster: string;
  node: string;
  name: string;
  roles: ClusterRole[];
  /** host:port of its control listener or agent. */
  address: string;
  certificate: string;
  privateKey: string;
  authority: string;
  /** The control listeners it may send heartbeats to. */
  control: string[];
}

/** What the machine's processors and memory carry now, from 0 to 1. */
export const machineLoad = (): NodeLoad => ({
  cpu: Math.round(Math.min(1, loadavg()[0] / availableParallelism()) * 1000) / 1000,
  memory: Math.round((1 - freemem() / totalmem()) * 1000) / 1000,
});

const split = (address: string) => {
  const at = address.lastIndexOf(":");
  return { host: address.slice(0, at).replace(/^\[|\]$/g, ""), port: Number(address.slice(at + 1)) };
};

async function body(request: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > 1_000_000) throw new WorkspaceError("invalid_input", "The request is too large.");
    chunks.push(chunk as Buffer);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}
function send(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
}
const statusOf = (error: unknown) => error instanceof WorkspaceError
  ? ({ forbidden: 403, not_found: 404, invalid_input: 400, conflict: 409, unauthenticated: 401 } as Record<string, number>)[error.code] ?? 500 : 500;
const failure = (response: ServerResponse, error: unknown) =>
  send(response, statusOf(error), { code: error instanceof WorkspaceError ? error.code : "internal", message: error instanceof Error ? error.message : String(error) });

const serialOf = (socket: TLSSocket) => {
  const peer = socket.getPeerCertificate() as PeerCertificate | undefined;
  return socket.authorized && peer?.serialNumber ? peer.serialNumber.toUpperCase() : undefined;
};

function listen(server: Server, address: { host: string; port: number }) {
  return new Promise<{ port: number; close(): Promise<void> }>((resolve, reject) => {
    server.once("error", reject).listen(address.port, address.host, () => {
      const { port } = server.address() as { port: number };
      resolve({ port, close: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }) });
    });
  });
}

export type SearchHandler = (input: unknown) => Promise<unknown>;

/** A private link between two dedicated Live roles. An explicit peer
 * certificate limits the credential-bearing interface to that one member.
 * It never shares the public HTTP or the general cluster control port. */
export function serveLiveChecks(identity: NodeIdentity, peer: string, handle: (input: unknown) => Promise<unknown>) {
  if (!identity.roles.includes("live") || !peer) throw new Error("Live checks need a dedicated peer.");
  const server = createServer({ key: identity.privateKey, cert: identity.certificate, ca: identity.authority, requestCert: true, rejectUnauthorized: true }, async (request, response) => {
    if (request.method !== "POST" || request.url !== "/cluster/live/checks"
      || serialOf(request.socket as TLSSocket) !== peer.toUpperCase()) return send(response, 403, {});
    try {
      const result = await handle(await body(request));
      send(response, 200, result);
    } catch {
      // Never echo a malformed request or a provider's error containing a credential.
      send(response, 503, {});
    }
  });
  return listen(server, split(identity.address));
}

/** The control listener of a machine that holds the stores. */
export function serveControl(cluster: Cluster, identity: NodeIdentity, address: { host: string; port: number }, search?: SearchHandler) {
  const server = createServer({ key: identity.privateKey, cert: identity.certificate, ca: identity.authority, requestCert: true, rejectUnauthorized: true }, async (request, response) => {
    try {
      const serial = serialOf(request.socket as TLSSocket);
      const caller = serial && await cluster.authenticate(serial);
      if (!caller) throw new WorkspaceError("forbidden", "This machine is not in the cluster, or was removed from it.");
      const path = request.url?.split("?")[0];
      if (request.method === "POST" && path === "/cluster/search" && search && identity.roles.includes("search")) {
        if (caller.state !== "active" || !caller.roles.some(role => role === "api" || role === "worker")) {
          throw new WorkspaceError("forbidden", "Only API and worker nodes can request candidates.");
        }
        try {
          const result = await search(await body(request));
          return result === undefined ? send(response, 503, {}) : send(response, 200, { result });
        } catch {
          return send(response, 503, {});
        }
      }
      if (request.method === "POST" && path === "/cluster/heartbeat") {
        const given = await body(request) as { load?: NodeLoad };
        const node = await cluster.heartbeat(caller.id, given.load ?? {});
        // The machines whose calls an agent takes: those that hold the stores, active and heard from.
        return send(response, 200, { state: node.state, ...await cluster.controlPeers() });
      }
      if (request.method === "POST" && path === "/cluster/leave") {
        await cluster.leave(caller.id);
        return send(response, 200, { state: "left" });
      }
      if (request.method === "GET" && path === "/cluster/changes") {
        const query = new URL(request.url ?? "/", "https://control").searchParams;
        const waitMs = Math.max(0, Math.min(CHANGES_WAIT_MS, Number(query.get("wait") ?? CHANGES_WAIT_MS) || 0));
        // Given up when the caller goes away, so that a machine that stops leaves nothing waiting here.
        const gone = new AbortController();
        response.once("close", () => gone.abort());
        return send(response, 200, await cluster.changes(query.get("since") ?? undefined, waitMs, gone.signal));
      }
      if (request.method === "GET" && path === "/cluster/roster") {
        return send(response, 200, await cluster.roster());
      }
      send(response, 404, { code: "not_found", message: "No such control request." });
    } catch (error) {
      failure(response, error);
    }
  });
  return listen(server, address);
}

/** Calls another machine of the cluster over TLS with certificates on both sides. `node` pins the machine expected to answer. */
export function callNode<T = unknown>(identity: NodeIdentity, address: string, path: string, input?: unknown, options: { node?: string; agent?: HttpsAgent; method?: string; timeoutMs?: number; signal?: AbortSignal } = {}) {
  const { host, port } = split(address);
  const text = input === undefined ? undefined : JSON.stringify(input);
  return new Promise<{ status: number; body: T }>((resolve, reject) => {
    const call = httpsRequest({
      host, port, path, method: options.method ?? (text === undefined ? "GET" : "POST"), key: identity.privateKey, cert: identity.certificate, ca: identity.authority,
      headers: text === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(text) },
      agent: options.agent ?? false, timeout: options.timeoutMs ?? 10_000, ...(options.signal ? { signal: options.signal } : {}),
      // The certificate must be the expected machine's, by the id the authority signed into it; else the address's.
      checkServerIdentity: (name, certificate) => options.node
        ? (certificate.subject?.CN === options.node ? undefined : new Error(`The machine at ${address} is not ${options.node}.`))
        : checkServerIdentity(name, certificate),
    }, (answer) => {
      const chunks: Buffer[] = [];
      answer.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        try { resolve({ status: answer.statusCode ?? 0, body: (raw ? JSON.parse(raw) : undefined) as T }); } catch (error) { reject(error); }
      }).on("error", reject);
    });
    call.on("timeout", () => call.destroy(new Error(`The machine at ${address} did not answer in time.`))).on("error", reject);
    call.end(text);
  });
}

/**
 * Follows the roster's changes through the control listeners `control` names, one at a time: `changed` is called each
 * time one answers that the roster changed, and once at the start. A listener that does not answer is left for the
 * next; one that refuses this machine, which was removed, is asked again after a pause, as its heartbeat will stop it.
 */
export function watchRoster(identity: NodeIdentity, control: () => string[], changed: () => void, options: { waitMs?: number; pauseMs?: number } = {}) {
  const stopping = new AbortController();
  const waitMs = options.waitMs ?? CHANGES_WAIT_MS;
  const pause = () => new Promise<void>((resolve) => {
    if (stopping.signal.aborted) return resolve();
    const timer = setTimeout(resolve, options.pauseMs ?? 1_000);
    stopping.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
  let since: string | undefined;
  let next = 0;
  const running = (async () => {
    while (!stopping.signal.aborted) {
      const addresses = control();
      const address = addresses[next % Math.max(1, addresses.length)];
      if (!address) { await pause(); continue; }
      try {
        const answer = await callNode<{ changed: boolean; since: string }>(identity, address, `/cluster/changes?wait=${waitMs}${since ? `&since=${encodeURIComponent(since)}` : ""}`, undefined, { timeoutMs: waitMs + 5_000, signal: stopping.signal });
        if (stopping.signal.aborted) break;
        if (answer.status === 200) {
          since = answer.body.since;
          if (answer.body.changed) changed();
          continue;
        }
      } catch {
        // That listener is down, or this machine stops: the next one is asked, after a pause.
      }
      next += 1;
      since = undefined;
      await pause();
    }
  })();
  return {
    async stop() {
      stopping.abort();
      await running;
    },
  };
}

export interface Agent {
  port: number;
  /** The control listeners it sends its heartbeat to, as the last heartbeat told them. */
  control(): string[];
  /** Sends a heartbeat now; answers whether the machine is still in the cluster. */
  beat(): Promise<boolean>;
  close(): Promise<void>;
}

/**
 * The agent of a machine without the stores. `handlers` answer the calls of the machines that hold the stores, by
 * path; `removed` is told when the cluster says this machine was removed, and the agent stops.
 */
export async function startAgent(options: {
  identity: NodeIdentity;
  listen: { host: string; port: number };
  handlers: Record<string, (input: unknown, caller: { serial: string }) => unknown>;
  load?(): NodeLoad;
  heartbeatMs?: number;
  removed?(): void;
  /**
   * Told each time the roster changed, after the agent learned again which machines may call it: a gateway reads its
   * routes again then. Without it, the agent still follows the roster's changes for its callers.
   */
  changed?(): void;
  /** Whether the agent follows the roster's changes as they happen (`/cluster/changes`). Default true. */
  watch?: boolean;
}): Promise<Agent> {
  const { identity } = options;
  let callers = new Set<string>();
  let control = [...identity.control];
  let stopped = false;
  let next = 0;
  async function beat(): Promise<boolean> {
    for (let attempt = 0; attempt < Math.max(1, control.length); attempt += 1) {
      const address = control[(next + attempt) % control.length];
      if (!address) break;
      try {
        const answer = await callNode<{ state: string; control: string[]; callers: string[]; message?: string }>(identity, address, "/cluster/heartbeat", { load: { ...machineLoad(), ...options.load?.() } });
        if (answer.status === 403 || answer.status === 404) {
          callers = new Set();
          await stop();
          options.removed?.();
          return false;
        }
        if (answer.status !== 200) continue;
        next = (next + attempt) % Math.max(1, control.length);
        callers = new Set(answer.body.callers);
        if (answer.body.control.length) control = answer.body.control;
        return true;
      } catch {
        // That listener is down: the next one is tried, and the next heartbeat tries again.
      }
    }
    return true;
  }
  const server = createServer({ key: identity.privateKey, cert: identity.certificate, ca: identity.authority, requestCert: true, rejectUnauthorized: true }, async (request, response) => {
    try {
      const serial = serialOf(request.socket as TLSSocket);
      // A machine that joined since the last heartbeat is learned of now, rather than refused for ten seconds.
      if (serial && !callers.has(serial)) await beat();
      if (!serial || !callers.has(serial)) throw new WorkspaceError("forbidden", "Only the machines of the cluster that hold its stores call this machine.");
      const handler = options.handlers[request.url?.split("?")[0] ?? ""];
      if (!handler || request.method !== "POST") return send(response, 404, { code: "not_found", message: "No such call." });
      send(response, 200, await handler(await body(request), { serial }));
    } catch (error) {
      failure(response, error);
    }
  });
  const listening = await listen(server, options.listen);
  const timer = setInterval(() => { void beat(); }, options.heartbeatMs ?? HEARTBEAT_MS);
  timer.unref();
  // A machine removed from the callers is refused at once rather than at the next heartbeat (CL-04).
  let first = true;
  const watching = options.watch === false ? undefined : watchRoster(identity, () => control, () => {
    if (first) { first = false; return; }
    void beat().then((member) => { if (member) options.changed?.(); });
  });
  async function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    await Promise.all([listening.close(), watching?.stop()]);
  }
  await beat();
  return { port: listening.port, beat, control: () => [...control], close: stop };
}

/**
 * A machine that holds the stores, as a member of the roster: a heartbeat into the database every ten seconds with
 * its load, and its control listener. `removed` is told when its row says it was removed, so it stops serving.
 *
 * A machine may run its roles in several processes (N5), each a member: each writes the heartbeat and what it serves
 * people (`serves`), and the one given `listen` runs the control listener. `drain` tells the way in at once that this
 * process takes nothing new; `state` is told the machine's state at each heartbeat, `draining` once it is leaving.
 */
export async function startMember(options: {
  search?: SearchHandler;
  cluster: Cluster; identity: NodeIdentity; listen?: { host: string; port: number };
  serves?: { process: string; entries: { role: "api" | "collab" | "live"; address: string }[] };
  load?(): NodeLoad; heartbeatMs?: number; removed?(): void; onError?(error: unknown): void; state?(state: NodeState): void;
}) {
  const { cluster, identity, serves } = options;
  let stopped = false;
  let draining = false;
  const search = options.search;
  const dispatch = search ? async (input: unknown) => draining || stopped ? undefined : search(input) : undefined;
  const listener = options.listen ? await serveControl(cluster, identity, options.listen, dispatch) : undefined;
  let closing: Promise<void> | undefined;
  const publishing = new Set<Promise<void>>();
  async function publish(state: "ready" | "draining") {
    if (!serves?.entries.length || stopped) return;
    const write = cluster.serve(identity.node, serves.process, serves.entries, state);
    publishing.add(write);
    try { await write; } finally { publishing.delete(write); }
  }
  async function beat() {
    try {
      const node = await cluster.heartbeat(identity.node, { ...machineLoad(), ...options.load?.() });
      if (node.state === "draining") draining = true;
      options.state?.(node.state);
      await publish(draining ? "draining" : "ready");
    } catch (error) {
      if (error instanceof WorkspaceError && (error.code === "forbidden" || error.code === "not_found")) {
        await stop();
        options.removed?.();
      } else options.onError?.(error);
    }
  }
  const timer = setInterval(() => { void beat(); }, options.heartbeatMs ?? HEARTBEAT_MS);
  timer.unref();
  // A change to this machine, told on the bus, is heard at once: removed, it stops now rather than at its next
  // heartbeat; drained, it says so now (N3). Notices that may have been missed count as a change.
  const unwatch = cluster.watch((node) => { if (!stopped && (node === undefined || node === identity.node)) void beat(); });
  async function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    unwatch();
    await listener?.close();
  }
  await beat();
  return {
    port: listener?.port, beat,
    /** Nothing new is sent to this process from now on; what it serves stays listed as draining until it stops. */
    async drain() {
      draining = true;
      // An earlier ready write must finish before the final draining state is published.
      await Promise.allSettled(publishing);
      await publish("draining").catch((error: unknown) => options.onError?.(error));
    },
    close() {
      return closing ??= (async () => {
        const listed = !stopped;
        await stop();
        await Promise.allSettled(publishing);
        if (listed && serves?.entries.length) await cluster.withdraw(identity.node, serves.process).catch((error: unknown) => options.onError?.(error));
      })();
    },
  };
}
