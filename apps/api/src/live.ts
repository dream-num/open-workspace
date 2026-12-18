import { remoteLiveChecks, startLiveAuthority, type LiveAuthority } from "./live-authority.ts";
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { API } from "@open-workspace/core/api";
import { LIVE_LIMITS, LIVE_PING_SECONDS, LIVE_PROTOCOL, LIVE_ROUTE, type LiveServerMessage } from "@open-workspace/core/live";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { Events } from "@open-workspace/server-core/events";
import { createLiveHub, type LiveConnection, type LiveHub, type LivePeer } from "@open-workspace/server-core/events/live";
import type { ServerContext } from "@open-workspace/server-core/module";
import { isAllowedOrigin, parseTrustedProxies } from "@open-workspace/server-core/transport";
import { acceptWebSocket, closeCodes, type WebSocketConnection } from "@open-workspace/server-core/websocket";

/*
 * The live channel's endpoint (K2; platform/core/src/live.ts): GET /workspace-api/live, upgraded to a WebSocket on
 * the HTTP server the modules share, beside collaboration's. Who is calling comes from the request, as for every
 * route: the page's session cookie, or an app's bearer token. Every refusal comes after the upgrade, as a message
 * the client can read; what each connection is sent is the hub's (platform/server-core/src/events/live.ts).
 */

/** How often who each connection is gets asked again, so someone removed or suspended is cut off within 5 seconds. */
const RECHECK_MS = 2_000;
/** How long a shutdown waits for clients to answer the closing handshake. */
const CLOSING_MS = 1_000;

/**
 * Whether a browser's request comes from the workspace's own page: the address the deployment names, or the one the
 * request was sent to. A WebSocket is not held back by the browser's rules for other sites, so a page elsewhere
 * could otherwise read what a workspace of one's own, which has no sign-in, sends. Programs send no origin.
 */
function fromOwnPage(request: IncomingMessage, page: string | undefined, trustedProxy: ReturnType<typeof parseTrustedProxies>) {
  return isAllowedOrigin(request, page, trustedProxy);
}

const pathOf = (url = "") => url.split("?")[0];

/** A transport waits for the subscription reservation before completing the handshake. */
export type AttachLive = (request: IncomingMessage, peer: LivePeer, accept: () => void, closed: AbortSignal) => Promise<LiveConnection | undefined>;

export async function serveLive(context: ServerContext, options: {
  checks?: LiveAuthority;
  events: Events;
  transport?(attach: AttachLive): void;
  localBinding?: Parameters<typeof createLiveHub>[0]["localBinding"];
  authorization(): Authorization | undefined;
  modulesOff(workspace: string): Promise<ReadonlySet<string>>;
}): Promise<{ hub: LiveHub; close(): Promise<void> }> {
  const { app, http, config, allow } = context;
  const checks = options.checks;
  const listener = checks?.role === "primary" ? await startLiveAuthority(checks, context.identify, options.authorization) : undefined;
  const remote = checks?.role === "client" ? remoteLiveChecks(checks, context.identify) : undefined;
  const identify = remote?.identify ?? context.identify;
  const credentialPages = config.roles.includes("live") && config.database === "postgres"
    ? Math.max(1, Math.floor(config.databasePool / 2)) : 1;
  const hub = createLiveHub({
    remoteReads: remote?.read,
    gatewayPacing: true,
    source: options.events, history: options.events, definitions: () => options.events.definitions(), authorization: options.authorization,
    modulesOff: options.modulesOff, router: config.liveRouter, localBinding: options.localBinding,
    credentialPages,
    record: config.testing, log: (error) => app.log.error(error),
  });
  const page = config.url && URL.canParse(config.url) ? new URL(config.url).origin : undefined;
  const trustedProxy = parseTrustedProxies(config.trustedProxies ?? []);
  const sockets = new Set<WebSocketConnection>();

  async function prepare(request: IncomingMessage, closed: () => boolean, onClose: (release: () => void) => void) {
    const own = fromOwnPage(request, page, trustedProxy);
    const checkedAt = performance.now();
    const principal = own ? await identify(request).catch((error: unknown) => { app.log.error(error); return undefined; }) : undefined;
    if (closed()) return;
    // Wait for Redis before the client can subscribe. A failed reservation
    // leaves the upgrade unopened so the client can retry without a gap.
    if (principal?.workspace && options.events.reserveLive) {
      const release = await options.events.reserveLive(principal.workspace.id, principal.user.id);
      if (closed()) { release(); return; }
      onClose(release);
    }
    return { own, principal, checkedAt };
  }

  function bind(request: IncomingMessage, peer: LivePeer, { own, principal, checkedAt }: NonNullable<Awaited<ReturnType<typeof prepare>>>) {
    if (!own) {
      const message = "A page of another site cannot open the workspace's live channel.";
      peer.send(JSON.stringify({ type: "error", code: "forbidden", message } satisfies LiveServerMessage));
      peer.close(closeCodes.policy, message);
      return;
    }
    // Connections opened with the same session or token are asked about together; the hash keeps the token itself out of the hub.
    const credentials = createHash("sha256").update(`${request.headers.cookie ?? ""}\n${request.headers.authorization ?? ""}`).digest("base64url");
    return hub.open(principal, peer, { channel: request.headers.authorization ? "http" : "page", credentials, checkedAt, again: () => identify(request) });
  }

  options.transport?.(async (request, peer, accept, closed) => {
    const ready = await prepare(request, () => closed.aborted, release => closed.addEventListener("abort", release, { once: true }));
    if (!ready || closed.aborted) return;
    accept();
    const connection = bind(request, peer, ready);
    if (connection) closed.addEventListener("abort", () => connection.end(), { once: true });
    return connection;
  });

  async function open(request: IncomingMessage, socket: Duplex, head: Buffer) {
    // The connection may fail while who is calling is asked.
    socket.on("error", () => socket.destroy());
    const ready = await prepare(request, () => socket.destroyed, release => socket.once("close", release));
    if (!ready || socket.destroyed) return;
    const websocket = acceptWebSocket(request, socket, head, { protocols: [LIVE_PROTOCOL], maxMessageBytes: LIVE_LIMITS.bytes });
    if (!websocket) return;
    sockets.add(websocket);
    websocket.on("close", () => sockets.delete(websocket));
    const connection = bind(request, {
      send: (text, broadcast) => { websocket.send(text, broadcast); },
      buffered: () => websocket.buffered,
      writable: () => websocket.writable(LIVE_PING_SECONDS * 1000),
      batch: write => websocket.batch(write),
      close: (code, reason) => websocket.close(code, reason),
    }, ready);
    if (!connection) return;
    // A connection that has not answered the last ping by the next one is gone.
    let answered = true;
    const pinging = setInterval(() => {
      if (!answered) return websocket.terminate();
      answered = false;
      websocket.ping();
    }, LIVE_PING_SECONDS * 1000);
    pinging.unref();
    websocket.on("pong", () => { answered = true; });
    websocket.on("message", (text) => connection.receive(text));
    websocket.on("close", () => {
      clearInterval(pinging);
      connection.end();
    });
  }

  http.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Other paths are collaboration's, which listens for upgrades on the same server.
    if (pathOf(request.url) !== LIVE_ROUTE) return;
    open(request, socket, head).catch((error: unknown) => {
      app.log.error(error);
      socket.destroy();
    });
  });

  // Asked again in rounds that do not overlap.
  let rechecking = false;
  const rechecks = setInterval(() => {
    if (rechecking || !hub.size()) return;
    if (credentialPages > 1) {
      void hub.recheck("due").catch((error: unknown) => app.log.error(error));
      return;
    }
    rechecking = true;
    hub.recheck().catch((error: unknown) => app.log.error(error)).finally(() => { rechecking = false; });
  }, credentialPages > 1 ? 125 : RECHECK_MS);
  rechecks.unref();

  // A plain GET is told what the address is for, and the description of the interface lists it.
  app.get(LIVE_ROUTE, {
    schema: {
      summary: "The live channel",
      description: `A WebSocket (subprotocol ${LIVE_PROTOCOL}) on which the caller receives the organization's events it may read as they are committed, and resumes after the last one it received. The messages are in platform/core/src/live.ts. Without an upgrade the answer is 426.`,
      tags: ["server"],
    },
  }, async (_request, reply) => reply.code(426).header("Upgrade", "websocket").send({ code: "invalid_input", message: "Open this address as a WebSocket." }));

  // What each of the caller's connections subscribed to and was sent: the test hook of tests/live.spec.ts.
  if (config.testing) {
    app.get(`${API}/testing/live`, { preHandler: allow("read"), schema: { hide: true } }, async (request) =>
      hub.records(request.principal!.user.id, request.principal!.workspace!.id));
  }

  return {
    hub,
    async close() {
      clearInterval(rechecks);
      hub.close();
      remote?.close();
      await listener?.close();
      // Clients are told the server goes away; those that do not answer at once are cut off.
      const until = Date.now() + CLOSING_MS;
      while (sockets.size && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
      for (const websocket of sockets) websocket.terminate();
    },
  };
}
