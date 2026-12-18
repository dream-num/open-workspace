import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { IncomingMessage } from "node:http";
import { Agent } from "node:https";
import { Socket } from "node:net";
import type { Principal } from "@open-workspace/core/api";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { Authorization } from "@open-workspace/server-core/authorization";
import { principalBrowser } from "@open-workspace/server-core/browsers";
import { contextFor } from "@open-workspace/server-core/capabilities";
import { callNode, serveLiveChecks, type NodeIdentity } from "@open-workspace/server-core/cluster/control";
import { MAX_IDENTITY_AGE_MS } from "@open-workspace/server-core/events/live";
import { checkingLiveCredentials } from "@open-workspace/server-core/identity";
import { principalSetup } from "@open-workspace/server-core/setup-session";
import { principalTransport, type WithTransport } from "@open-workspace/server-core/transport";

/** The composition root supplies a dedicated pair of mutually authenticated Live nodes. */
export type LiveAuthority =
  | { role: "primary"; identity: NodeIdentity; peerSerial: string }
  | { role: "client"; identity: NodeIdentity; primary: { node: string; address: string } };

type Policy = Pick<Authorization, "readBatch" | "readChecks">;
type Identify = (request: IncomingMessage) => Promise<Principal | undefined>;
type Session = { cookie: string; origin?: string; host?: string };
type Result = { principal: Principal; transport?: WithTransport[typeof principalTransport]; handle: string } | null | "local";
type Lane = "refresh" | "delivery";
const metrics = channel("open-workspace.live.authority");
const MAX_SESSIONS = 256;
const MAX_READERS = 1024;
const MAX_AUDIENCES = 32;
const MAX_HANDLES = 65536;
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 8192 && !/[\r\n]/.test(value);

function session(value: unknown): value is Session {
  return object(value) && text(value.cookie) && (value.host === undefined || text(value.host))
    && (value.origin === undefined || text(value.origin));
}

/** The shard never asserts a user, role, scope or policy decision. Only
 * principals identified here can be referenced by a subsequent read. */
export function liveCheckHandler(identify: Identify, authorization: () => Policy | undefined, now = () => performance.now()) {
  const handles = new Map<string, { principal: Principal; at: number }>();

  async function lookup({ cookie, host, origin }: Session): Promise<Result> {
    const request = new IncomingMessage(new Socket());
    request.headers = { cookie, host, origin };
    request.method = "GET";
    const at = now();
    const principal = await identify(request);
    if (!principal) return null;
    if (!principal.workspace || principal.kind !== "person" || principal.via || principalBrowser in principal || principalSetup in principal) return "local";
    const handle = randomUUID();
    for (const [key, entry] of handles) {
      if (handles.size < MAX_HANDLES && at - entry.at < MAX_IDENTITY_AGE_MS) break;
      handles.delete(key);
    }
    handles.set(handle, { principal, at });
    return { handle, principal, transport: (principal as WithTransport)[principalTransport] };
  }

  async function audience(resource: unknown, readers: unknown) {
    if (!object(resource) || !text(resource.workspace) || !text(resource.type) || !text(resource.id)
      || !Array.isArray(readers) || !readers.length || readers.length > MAX_READERS || !readers.every(text)) {
      throw new Error("Invalid Live audience.");
    }
    const ref = { workspace: resource.workspace, type: resource.type, id: resource.id };
    const contexts: ReturnType<typeof contextFor>[] = [];
    for (const key of readers) {
      const entry = handles.get(key);
      if (!entry || now() - entry.at >= MAX_IDENTITY_AGE_MS || entry.principal.workspace?.id !== ref.workspace) return null;
      contexts.push(contextFor(entry.principal, "page"));
    }
    const auth = authorization();
    if (!auth) return null;
    return checkingLiveCredentials.run("audience", async () => {
      const decisions = await auth.readBatch?.(ref, contexts) ?? auth.readChecks?.(ref, contexts);
      if (!decisions || decisions.length !== contexts.length) return null;
      return Promise.all(decisions);
    });
  }

  return async (input: unknown) => {
    if (!object(input)) throw new Error("Invalid Live request.");
    const { lane, sessions, audiences } = input;
    if (lane !== "refresh" && lane !== "delivery") throw new Error("Invalid Live queue.");
    if (Array.isArray(sessions) && sessions.length && sessions.length <= MAX_SESSIONS && sessions.every(session)) {
      return checkingLiveCredentials.run(lane, () => Promise.all(sessions.map(lookup)));
    }
    if (lane !== "delivery" || !Array.isArray(audiences) || !audiences.length || audiences.length > MAX_AUDIENCES) {
      throw new Error("Invalid Live groups.");
    }
    let count = 0;
    for (const group of audiences) {
      if (!object(group) || !Array.isArray(group.readers)) throw new Error("Invalid Live group.");
      count += group.readers.length;
    }
    if (count > MAX_READERS) throw new Error("Too many Live readers.");
    // Each page has its own resource, order and fallback. Collecting pages
    // together lets the primary combine independent small-room queries.
    return Promise.all(audiences.map(group => audience(group.resource, group.readers)));
  };
}

type Page = { resource: ResourceRef; readers: string[]; resolve(value: boolean[] | undefined): void };
type Waiting = { session: Session; resolve(value: Result): void; reject(error: unknown): void };

export function remoteLiveChecks(link: Extract<LiveAuthority, { role: "client" }>, local: Identify) {
  const handles = new WeakMap<Principal, string>();
  const agents = {
    delivery: new Agent({ keepAlive: true, maxSockets: 4 }),
    audience: new Agent({ keepAlive: true, maxSockets: 6 }),
    point: new Agent({ keepAlive: true, maxSockets: 2 }),
    refresh: new Agent({ keepAlive: true, maxSockets: 3 }),
  };
  let closed = false;
  async function ask(lane: Lane, input: object, count: number, agent = agents[lane], started = performance.now()) {
    let ok = false;
    try {
      if (closed) throw new Error("Live checks stopped.");
      const remaining = 3000 - Math.floor(performance.now() - started);
      if (remaining <= 0) throw new Error("Live check expired.");
      const response = await callNode(link.identity, link.primary.address, "/cluster/live/checks", { lane, ...input },
        { node: link.primary.node, agent, signal: AbortSignal.timeout(remaining) });
      if (response.status !== 200) throw new Error("Live authority unavailable.");
      ok = Array.isArray(response.body) && (!("audiences" in input) || response.body.every(Array.isArray));
      return response.body;
    } finally {
      metrics.publish({ lane, count, operation: "sessions" in input ? "sessions" : "readers", ok, ms: performance.now() - started });
    }
  }

  function collector(lane: Lane) {
    let pending: Waiting[] = [];
    let timer: NodeJS.Timeout | undefined;
    async function flush() {
      clearTimeout(timer);
      timer = undefined;
      const batch = pending;
      pending = [];
      try {
        const rows = await ask(lane, { sessions: batch.map(item => item.session) }, batch.length);
        if (!Array.isArray(rows) || rows.length !== batch.length) throw new Error("Invalid Live identity response.");
        for (const [index, item] of batch.entries()) item.resolve(rows[index]);
      } catch (error) {
        for (const item of batch) item.reject(error);
      }
    }
    return (input: Session) => new Promise<Result>((resolve, reject) => {
      pending.push({ session: input, resolve, reject });
      if (pending.length >= MAX_SESSIONS) void flush();
      else timer ??= setTimeout(() => void flush(), 2);
    });
  }
  // Give small rooms and replay their own connections. An older page in a
  // full-room broadcast must not delay the first reader of a private event.
  function pageCollector(agent: Agent) {
    let pages: Page[] = [];
    let size = 0;
    let started = 0;
    let active = 0;
    let waiting = false;
    let timer: NodeJS.Timeout | undefined;
    async function flushPages() {
      clearTimeout(timer);
      timer = undefined;
      waiting = false;
      const batch = pages;
      const count = size;
      pages = [];
      size = 0;
      const audiences = batch.map(({ resource, readers }) => ({ resource, readers }));
      active++;
      const results = await ask("delivery", { audiences }, count, agent, started).catch(() => undefined);
      active--;
      if (waiting && active < agent.maxSockets) void flushPages();
      for (const [index, page] of batch.entries()) {
        const rows = Array.isArray(results) && results.length === batch.length ? results[index] : undefined;
        if (Array.isArray(rows) && rows.length === page.readers.length && rows.every(v => typeof v === "boolean")) {
          page.resolve(rows);
        } else page.resolve(undefined);
      }
    }
    return (resource: ResourceRef, readers: string[]) => {
      if (size + readers.length > MAX_READERS) void flushPages();
      return new Promise<boolean[] | undefined>(resolve => {
        if (!size) started = performance.now();
        pages.push({ resource, readers, resolve });
        size += readers.length;
        if (size === MAX_READERS || pages.length >= MAX_AUDIENCES) void flushPages();
        else timer ??= setTimeout(() => {
          // A serialized request in the HTTPS agent can no longer collect
          // more rooms. Keep one partial batch open while every socket is
          // busy. Its oldest page still owns the original deadline.
          if (active < agent.maxSockets) return void flushPages();
          waiting = true;
          timer = setTimeout(() => void flushPages(), Math.max(0, 3000 - (performance.now() - started)));
        }, 2);
      });
    };
  }
  const point = pageCollector(agents.point);
  const audience = pageCollector(agents.audience);

  const collect = { refresh: collector("refresh"), delivery: collector("delivery") };
  return {
    async identify(request: IncomingMessage) {
      const { cookie, host, origin, authorization } = request.headers;
      // Do not reconstruct bearer tokens, proxy provenance, browser proofs
      // or TLS from wire fields. Those requests retain their local verifier.
      if (!cookie || authorization || "encrypted" in request.socket || request.headers["x-forwarded-proto"]
        || Object.keys(request.headers).some(k => k.startsWith("x-workspace-"))) return local(request);
      const lane = checkingLiveCredentials.getStore() === "refresh" ? "refresh" : "delivery";
      // A transport failure can only fall back to a fresh local check.
      // A negative answer is authoritative and never retried.
      const result = await collect[lane]({ cookie, host, origin }).catch(() => "local" as const);
      if (result === null) return undefined;
      if (result === "local") return local(request);
      if (!text(result.handle) || !result.principal?.workspace) throw new Error("Invalid Live identity.");
      const principal = Object.assign(result.principal, { [principalTransport]: result.transport });
      handles.set(principal, result.handle);
      return principal;
    },
    async read(resource: ResourceRef, principals: Principal[]) {
      const readers = principals.map(p => handles.get(p));
      if (resource.source || !readers.length || readers.length > MAX_READERS || !readers.every(text)) return undefined;
      return readers.length < 128 ? point(resource, readers) : audience(resource, readers);
    },
    close() {
      closed = true;
      agents.audience.destroy();
      agents.point.destroy();
      agents.delivery.destroy();
      agents.refresh.destroy();
    },
  };
}

export function startLiveAuthority(link: Extract<LiveAuthority, { role: "primary" }>, identify: Identify, authorization: () => Policy | undefined) {
  return serveLiveChecks(link.identity, link.peerSerial, liveCheckHandler(identify, authorization));
}
