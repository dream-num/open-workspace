import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { Principal } from "@open-workspace/core/api";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { eventForActor, type EventDefinition, type EventEnvelope } from "@open-workspace/core/event";
import { LIVE_LIMITS, LIVE_PING_SECONDS, readLiveClientMessage, typeMatches, type LiveFocus, type LiveServerMessage } from "@open-workspace/core/live";
import { administers } from "@open-workspace/core/organization";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { Authorization } from "../authorization.ts";
import { contextFor } from "../capabilities.ts";
import { MAX_LIVE_EGRESS_MS } from "../cluster/live-egress.ts";
import { checkingLiveCredentials } from "../identity.ts";
import { NO_ORGANIZATION } from "../module.ts";
import type { LiveView, ReplayAudience } from "./bus.ts";
import { createLiveRouter, localCandidates, type LocalBinding } from "./live-router.ts";

/*
 * The live channel's connections (K2; platform/core/src/live.ts): what each subscribed to, which events each may be
 * sent, and what one that reconnects missed. The transport is someone else's: apps/api serves it as a WebSocket and
 * hands each connection over as a `LivePeer`.
 *
 * - Events come from a `LiveSource`: the events of bus.ts, which tell of each event once its change has committed, on
 *   this machine or, through the bus between machines, on another (N3). When the bus between machines comes back after
 *   being down, the source says since when (`missed`), and each organization with connections is read from the outbox
 *   from a little before then: what was committed meanwhile is sent once, as if it had arrived live (CL-06).
 * - Each event is sent only to connections that subscribed to its type, in its organization, whose principal may
 *   read what it is about: the event definition's `resource`, with the event's `subject` as its id, asked of the
 *   authorization service once for each principal and every event, so access taken away stops what is sent at
 *   once (AUTH-08, AUTH-09). An event about no resource goes only to the organization's owners and administrators.
 *   An event of a module the organization turned off goes to nobody.
 * - A connection that resubscribes with the last event it saw is sent what it missed, from the outbox, oldest first,
 *   before anything new; what the outbox no longer keeps, or too much to send, is a `reset`.
 * - Who each connection is gets asked again (`recheck`), so someone signed out, removed or suspended is cut off.
 */

/** Where committed events come from. */
export interface LiveSource {
  liveView?(type: string): LiveView | undefined;
  replayAudience?(type: string): ReplayAudience | undefined;
  definition?(type: string): EventDefinition | undefined;
  listen(listener: (event: EventEnvelope, liveCandidates?: readonly string[]) => void): () => void;
  listenLive?(listener: (event: EventEnvelope, liveCandidates?: readonly string[], recipient?: string) => void): () => void;
  prepareLive?(select: (candidates: readonly string[]) => void): () => void;
  /** Says since when events committed elsewhere may not have been heard (N3). */
  missed?(listener: (since: number) => void): () => void;
}

/** What the outbox keeps, newest first: what a connection that reconnects missed. */
export interface LiveHistory { list(filter: { workspace: string; before?: string; limit: number }): Promise<EventEnvelope[]> }

/** A connection as the hub sees it. The transport is the endpoint's. */
export interface LivePeer {
  /** An asynchronous transport must reject expired approvals at the socket.
   * A capacity wait invalidates the read decision, even if it was brief. */
  queued?: {
    transitMs: number;
    writable(): Promise<void> | undefined;
    /** Only a definitive refusal before the first byte is safe to retry. */
    sendApproved(text: string, expiresAt: number): void | Promise<"written" | "expired" | "closed">;
  };
  /** The opaque key is shared only by sends of the same encoded event. */
  send(text: string, broadcast?: object): void;
  /** A stream under pressure waits before starting the next access check. */
  writable?(): Promise<void> | undefined;
  /** Group synchronous writes on this socket without changing frame boundaries. */
  batch?(write: () => void): void;
  /** Bytes sent and not taken by the client yet. */
  buffered(): number;
  /** Ends the connection once what was sent has gone. */
  close(code: number, reason: string): void;
}

export interface LiveConnection {
  readonly id: string;
  /** A message the client sent. */
  receive(text: string): void;
  /** The transport ended. */
  end(): void;
}

/** What a connection subscribed to and was sent, as the test hook shows it (WORKSPACE_TESTING). */
export interface LiveRecord {
  id: string;
  types: string[];
  sent: { type: LiveServerMessage["type"]; event?: { id: string; type: string; subject?: string }; code?: string; reason?: string }[];
}

export interface LiveHub {
  /**
   * Takes a connection over, as `principal`, or refuses it with an `error` and closes it. `credentials` names what
   * it was identified by, so that connections opened with the same are asked about together; `again` asks again
   * who that is now.
   */
  open(principal: Principal | undefined, peer: LivePeer, how: { channel: ExecutionContext["channel"]; credentials: string; checkedAt?: number; again(): Promise<Principal | undefined> }): LiveConnection | undefined;
  /** Asks again who each connection is, and closes those that may no longer read the organization's events. */
  recheck(mode?: "due"): Promise<void>;
  /** A person's connections in an organization, with what each was sent. Empty unless the hub records. */
  records(user: string, workspace: string): LiveRecord[];
  /** How many connections are open. */
  size(): number;
  /** Closes every connection, as the server goes away. */
  close(): void;
}

/** Close codes (RFC 6455): a refusal, falling behind, a server that goes away, the organization changing. */
const CLOSE = { normal: 1000, goingAway: 1001, refused: 1008, behind: 1013 } as const;

/** How many ids of events sent each connection remembers, to send none twice. */
const REMEMBERED = 1000;
const delivery = channel("open-workspace.live.delivery");

// The observer joins a random connection id to an envelope id. Never publish
// credentials, actors, views or message bodies to a diagnostic consumer.
function observe(step: string, connection: Connection, event?: EventEnvelope, value?: number) {
  delivery.publish({ step, connection: connection.id, event: event?.id, value, depth: connection.queue.length });
}

// CHAT-121 bounds how long an earlier identity can authorize delivery, including while a recheck is waiting.
export const MAX_IDENTITY_AGE_MS = 5_000;
// At 10,000 readers even 64 undelivered events represent 640,000 pending writes.
const MAX_PENDING_DELIVERIES = 64;
// One missing reader can cover the recovery headroom of one stalled peer.
// With 1,024 reader positions the two limits meet at 512 * 256 references.
const MAX_RECOVERY_DELIVERIES = 256;
const BROADCAST_BURST = 4;
const CREDENTIAL_BATCH = 128;
// Yield between dense batches so heartbeats, HTTP and database callbacks get a turn.
const READ_BATCH = 1024;
/** How the outbox is read when resuming. */
const PAGE = 200;
/**
 * How far before the bus went down the outbox is read again after it comes back: an event's time is its publisher's
 * clock, and one committed just before may have been relayed after. What was sent already is not sent twice.
 */
const CATCH_UP_MARGIN_MS = 10_000;

interface Connection {
  id: string;
  identityKey: string;
  checkedAt: number;
  retryAfter?: number;
  peer: LivePeer;
  principal: Principal;
  context: ExecutionContext;
  workspace: string;
  channel: ExecutionContext["channel"];
  credentials: string;
  again(): Promise<Principal | undefined>;
  types: Set<string>;
  recent: Set<string>;
  focus?: LiveFocus;
  /** Sending in order: what is resumed goes before what arrives meanwhile. */
  queue: Delivery[];
  recovering?: boolean;
  closed: boolean;
  sent?: LiveRecord["sent"];
}

interface ReadApproval { identityKey: string; startedAt: number }
interface Broadcast {
  event: EventEnvelope;
  read(connection: Connection): Promise<boolean>;
  encode(): string;
}
type Delivery = ((connection: Connection) => Promise<void>) & { broadcast?: Broadcast };

export function createLiveHub(options: {
  now?: () => number;
  /** A dedicated PostgreSQL role can overlap bounded pages of primary reads. */
  credentialPages?: number;
  /** Reserve the shared gateway's maximum intentional delay before approving a write. */
  gatewayPacing?: boolean;
  source: LiveSource;
  history: LiveHistory;
  /** The kinds of event the modules declare, to find what each is about. */
  definitions(): EventDefinition[];
  /** Asked where it is: the authorization module provides it after the hub is made. */
  authorization?(): Authorization | undefined;
  /** A trusted peer can resolve a whole audience using its own recent identities. */
  remoteReads?(resource: ResourceRef, readers: Principal[]): Promise<boolean[] | undefined>;
  /** The modules an organization turned off: their events go to nobody there (EXT-11). */
  modulesOff?(workspace: string): Promise<ReadonlySet<string>>;
  /** Path to the optional portable subscription index. */
  router?: string;
  /** Injected only for native comparison tests. No executable path is taken from the client. */
  localBinding?: LocalBinding;
  /** Keeps what each connection was sent, for the test hook. */
  record?: boolean;
  /** Bytes a connection may leave unread before it is sent `reset` and closed. */
  maxBuffered?: number;
  /** Events a connection that reconnects may be sent from the outbox before it is told to reload instead. */
  maxReplay?: number;
  log?(error: unknown): void;
}): LiveHub {
  const now = options.now ?? (() => performance.now());
  const maxBuffered = options.maxBuffered ?? 1024 * 1024;
  const maxReplay = options.maxReplay ?? 1000;
  // A device may be idle for thousands of *other people's* inbox events.
  // Bound storage work independently from the number of replay candidates.
  const scanLimit = Math.max(maxReplay + 1, Math.min(16_000, maxReplay * 16));
  const hintLimit = Math.min(scanLimit, 4096);
  const log = options.log ?? (() => {});
  const connections = new Set<Connection>();
  let borrowed = 0;
  // A private inbox update can reach several devices but never needs the entire subscriber list.
  const byRecipient = new Map<string, Set<Connection>>();
  // A bus outage overlaps events already handled here. Keep only routing hints
  // for that overlap. An unknown event must still be checked against everyone.
  const hints = new Map<string, readonly string[]>();
  let local = options.localBinding ? localCandidates<Connection>(options.localBinding) : undefined;
  const prepared = new WeakMap<readonly string[], { generation: number; peers: Connection[] }>();
  let generation = 0;
  function discardLocal(error: unknown) {
    local = undefined;
    log(error);
  }

  function addRecipient(connection: Connection) {
    generation++;
    const id = connection.context.actor.id;
    const devices = byRecipient.get(id);
    if (devices) devices.add(connection);
    else byRecipient.set(id, new Set([connection]));
    if (local) {
      try { local.add(connection, id); }
      catch (error) { discardLocal(error); }
    }
  }

  function removeRecipient(connection: Connection) {
    generation++;
    const id = connection.context.actor.id;
    const devices = byRecipient.get(id);
    if (devices?.delete(connection) && !devices.size) byRecipient.delete(id);
    if (local) {
      try { local.remove(connection); }
      catch (error) { discardLocal(error); }
    }
  }

  let router = options.router ? createLiveRouter<Connection>(options.router) : undefined;
  // An index that trapped may have applied only part of an update. Drop it for the rest
  // of this hub's lifetime. The connections still own the full subscription state.
  function indexed<T>(work: (index: NonNullable<typeof router>) => T): T | undefined {
    if (!router) return;
    try { return work(router); }
    catch (error) { router = undefined; log(error); }
  }
  let stopListening: (() => void) | undefined;
  type IdentityCheck = { principal: Principal | undefined; checkedAt: number };
  const confirming = new Map<string, Promise<IdentityCheck>>();
  type Lane = "point" | "broadcast" | "refresh";
  type Start = (lane: Lane) => void;
  const foreground = new Map<string, Start>();
  const broadcastsDue = new Map<string, Start>();
  const refreshes = new Map<string, Start>();
  const pages = Math.max(1, Math.min(4, Math.floor(options.credentialPages ?? 1)));
  // The private authority takes two primary batches in one session request.
  const cohort = options.remoteReads && pages > 1 ? CREDENTIAL_BATCH * 2 : CREDENTIAL_BATCH;
  const credentialWindow = cohort * pages;
  const refreshLimit = Math.max(cohort, credentialWindow - cohort);
  let identifying = 0;
  let refreshing = 0;
  let broadcasting = 0;
  let refill: NodeJS.Immediate | undefined;
  let tail: NodeJS.Timeout | undefined;

  // Reserve the last page for point delivery and replay. With three or more
  // pages a dense broadcast and a revocation sweep can both make progress.
  function available() {
    return Math.min(credentialWindow - identifying, refreshLimit - refreshing - broadcasting);
  }

  function broadcastSlots() {
    return Math.min(available(), refreshLimit - cohort - broadcasting);
  }

  function scheduleCredentials() {
    if (refill || identifying >= credentialWindow) return;
    const canRefresh = refreshes.size && available() > 0;
    const canBroadcast = broadcastsDue.size && broadcastSlots() > 0;
    if (!foreground.size && !canBroadcast && !canRefresh) return;
    if (!foreground.size && !broadcastsDue.size && refreshes.size >= cohort && available() < cohort && pages > 1) {
      tail ??= setTimeout(refillCredentials, 4);
      return;
    }
    clearTimeout(tail);
    tail = undefined;
    refill = setImmediate(refillCredentials);
  }

  function admit(queue: Map<string, Start>, lane: Lane, count: number) {
    for (const [key, start] of queue) {
      if (count-- <= 0) break;
      queue.delete(key);
      start(lane);
    }
  }

  function refillCredentials() {
    refill = undefined;
    tail = undefined;
    if (pages > 1) admit(refreshes, "refresh", Math.min(cohort - refreshing, available()));
    if (pages > 2) admit(broadcastsDue, "broadcast", Math.min(cohort - broadcasting, available()));
    admit(foreground, "point", credentialWindow - identifying);
    admit(broadcastsDue, "broadcast", broadcastSlots());
    admit(refreshes, "refresh", available());
  }

  function confirm(connection: Connection, lane: Lane = "point") {
    const key = connection.credentials;
    if (pages === 1 || (pages === 2 && lane === "broadcast")) lane = "point";
    const queue = lane === "refresh" ? refreshes : lane === "broadcast" ? broadcastsDue : foreground;
    const pending = confirming.get(key);
    if (pending) {
      // Promote queued work once. An active lookup stays in its original lane.
      const queued = lane !== "refresh" && (refreshes.get(key) ?? (lane === "point" && broadcastsDue.get(key)));
      if (queued) {
        refreshes.delete(key);
        broadcastsDue.delete(key);
        queue.set(key, queued);
        scheduleCredentials();
      }
      return pending;
    }
    const enqueuedAt = now();
    const check = new Promise<IdentityCheck>((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (foreground.delete(key) || broadcastsDue.delete(key) || refreshes.delete(key)) confirming.delete(key);
        reject(new Error("The live credential check timed out."));
      }, LIVE_PING_SECONDS * 1000);
      timeout.unref();
      function start(active: Lane) {
        identifying++;
        if (active === "refresh") refreshing++;
        if (active === "broadcast") broadcasting++;
        const checkedAt = now();
        if (delivery.hasSubscribers) {
          observe("identify", connection, undefined, foreground.size + broadcastsDue.size + refreshes.size);
          observe(active === "refresh" ? "refreshWait" : "deliveryWait", connection, undefined, checkedAt - enqueuedAt);
          if (active !== "refresh") observe(active === "point" ? "pointWait" : "bulkWait", connection, undefined, checkedAt - enqueuedAt);
        }
        // A timed-out provider retains its slot until its actual work ends.
        const priority = pages === 1 ? true : active === "refresh" ? "refresh" : "delivery";
        void checkingLiveCredentials.run(priority, async () => connection.again()).then(
          principal => resolve({ principal, checkedAt }), reject,
        ).finally(() => {
          if (delivery.hasSubscribers) observe("identified", connection, undefined, now() - checkedAt);
          clearTimeout(timeout);
          confirming.delete(key);
          if (active === "refresh") refreshing--;
          if (active === "broadcast") broadcasting--;
          identifying--;
          scheduleCredentials();
        });
      }
      const room = lane === "point" ? credentialWindow - identifying : lane === "broadcast" ? broadcastSlots() : available();
      if (room > 0 && !foreground.size && !broadcastsDue.size && !refreshes.size) start(lane);
      else {
        queue.set(key, start);
        scheduleCredentials();
      }
    });
    confirming.set(key, check);
    return check;
  }

  function applyIdentity(connection: Connection, principal: Principal | undefined, checkedAt: number) {
    if (connection.closed || checkedAt < connection.checkedAt) return;
    const refusal = refusalOf(principal);
    if (refusal) close(connection, { type: "error", ...refusal }, CLOSE.refused);
    else if (principal!.workspace!.id !== connection.workspace) {
      close(connection, { type: "reset", reason: "This session works in another organization now. Reload, and connect again." }, CLOSE.normal);
    } else {
      connection.checkedAt = checkedAt;
      connection.retryAfter = undefined;
      connection.principal = principal!;
      connection.identityKey = principalKey(principal!);
      const context = contextFor(principal!, connection.channel);
      const changed = connection.context.actor.id !== context.actor.id;
      if (changed && options.source.listenLive) {
        // The subscription was acknowledged for the original actor before the upgrade.
        close(connection, { type: "reset", reason: "The session changed. Reconnect and reload." }, CLOSE.normal);
        return;
      }
      if (changed) removeRecipient(connection);
      connection.context = context;
      if (changed) addRecipient(connection);
    }
  }

  const approvalAge = MAX_IDENTITY_AGE_MS - (options.gatewayPacing ? MAX_LIVE_EGRESS_MS : 0);
  const fresh = (connection: Connection) => now() - connection.checkedAt < approvalAge;
  const unconfirmed = (connection: Connection) => close(connection, { type: "reset", reason: "Access could not be confirmed in time. Reconnect and reload." }, CLOSE.behind);

  const usable = (connection: Connection, approval: ReadApproval, at: number) => at - connection.checkedAt < approvalAge
    && approval.identityKey === connection.identityKey && at - approval.startedAt < approvalAge;

  // Overflow falls back to the ordinary event. A device hint cannot start
  // work without an authorized broadcast or starve unrelated deliveries.
  let preparing = 0;
  const MAX_VIEWS = 32;
  /** A refresh cannot extend an earlier read decision. Write in the same turn that checks both deadlines. */
  async function deliverReadable(connection: Connection, event: EventEnvelope, read: (connection: Connection) => Promise<boolean>, encode?: () => string, dense = false) {
    const deadline = now() + LIVE_PING_SECONDS * 1000;
    const queue = connection.peer.queued;
    const reserve = queue ? Math.min(approvalAge / 2, Math.max(0, queue.transitMs)) : 0;
    let text: string | undefined;
    let refreshIdentity = false;
    while (!connection.closed && now() < deadline) {
      if (!typeMatches(connection.types, event.type) || connection.recent.has(event.id)) return;
      if (queue) {
        const wait = queue.writable();
        if (wait) {
          try { await wait; }
          catch { if (!connection.closed) unconfirmed(connection); return; }
          continue;
        }
      }
      if (refreshIdentity || !fresh(connection) || (queue && now() + reserve >= connection.checkedAt + approvalAge)) {
        refreshIdentity = false;
        try {
          const { principal, checkedAt } = await confirm(connection, dense ? "broadcast" : "point");
          applyIdentity(connection, principal, checkedAt);
        } catch (error) {
          log(error);
          if (!connection.closed) unconfirmed(connection);
          return;
        }
        if (now() >= deadline) break;
        if (connection.closed || !fresh(connection)) continue;
      }
      const approval = { identityKey: connection.identityKey, startedAt: now() };
      if (!await read(connection)) return;
      if (connection.closed || !typeMatches(connection.types, event.type) || connection.recent.has(event.id)) return;
      const message = { type: "event", event } satisfies LiveServerMessage;
      const focus = connection.focus;
      let personal: string | undefined;
      if (encode && focus && focus.type === event.type && focus.subject === event.subject && preparing < MAX_VIEWS) {
        const lookup = options.source.liveView?.(event.type);
        if (lookup && connection.channel === "page" && connection.principal.kind === "person" && options.authorization?.()) {
          preparing++;
          try {
            const view = await lookup(connection.context, event, focus.after);
            if (view !== undefined && focus === connection.focus) {
              const frame = JSON.stringify({ ...message, view });
              if (Buffer.byteLength(frame) <= 64 * 1024) personal = frame;
            }
          } catch (error) {
            if (!isWorkspaceError(error)) log(error);
          } finally {
            preparing--;
          }
          // A policy or subscription can change during hydration. Never cache
          // a personalized encoding across waits or share its transport key.
          if (connection.closed || !await read(connection)) return;
          if (connection.closed || !typeMatches(connection.types, event.type) || connection.recent.has(event.id)) return;
          if (focus !== connection.focus) personal = undefined;
        }
      }
      if (!personal) text ??= encode?.() ?? JSON.stringify(message);
      if (!canWrite(connection)) return;
      if (queue) {
        // A different fan-out may have filled the pipe during authorization.
        const wait = queue.writable();
        if (wait) {
          try { await wait; }
          catch { if (!connection.closed) unconfirmed(connection); return; }
          continue;
        }
      }
      const wall = queue ? Date.now() : 0;
      const at = now();
      if (at + reserve >= deadline) break;
      if (!usable(connection, approval, at + reserve)) continue;
      if (queue) {
        const expires = Math.min(deadline, connection.checkedAt + approvalAge, approval.startedAt + approvalAge);
        const submitted = queue.sendApproved(personal ?? text!, wall + Math.floor(expires - at));
        if (submitted) {
          // Keep the head of this device's queue until the transport confirms
          // the write. A refused frame must get a new identity and resource
          // check. Never resend an ambiguous write after a broken connection.
          if (delivery.hasSubscribers) observe("submitted", connection, event);
          const status = await submitted;
          if (connection.closed) return;
          if (status === "closed") return unconfirmed(connection);
          if (status === "expired") {
            if (delivery.hasSubscribers) observe("expired", connection, event);
            refreshIdentity = true;
            continue;
          }
        }
      } else write(connection, message, personal ?? text, personal ? undefined : encode);
      // One cursor can consume only one private page. Until the device
      // advances it, keep delivering envelopes without rebuilding that page.
      if (personal && connection.focus === focus) connection.focus = undefined;
      if (queue && delivery.hasSubscribers) observe("confirmed", connection, event);
      remember(connection, event);
      return;
    }
    if (!connection.closed) unconfirmed(connection);
  }

  // The source is listened to while a connection is open, and not otherwise: confirming events costs a transaction.
  function listenWhileOpen() {
    if (connections.size && !stopListening) {
      const stopEvents = options.source.listenLive?.(deliver) ?? options.source.listen(deliver);
      const stopPreparing = options.source.prepareLive?.(ids => {
        prepared.set(ids, { generation, peers: selectRecipients(ids) });
      });
      const stopMissed = options.source.missed?.((since) => void catchUp(since).catch(log));
      stopListening = () => { stopEvents(); stopPreparing?.(); stopMissed?.(); };
    } else if (!connections.size && stopListening) {
      stopListening();
      stopListening = undefined;
      hints.clear();
    }
  }

  const definitionOf = (type: string) => options.source.definition
    ? options.source.definition(type) : options.definitions().find(definition => definition.type === type);
  /** Principals that are the same to the authorization service are asked about once. */
  const principalKey = (principal: Principal) =>
    [principal.kind, principal.user.id, principal.workspace?.role ?? "", principal.scopes.join(" "), principal.via?.grant ?? ""].join("\n");

  interface Read {
    connection: Connection;
    answer(allowed: boolean): void;
  }

  // Only readers whose earlier work has drained can share a lookup. A replay or a later event
  // always asks again. Each decision completes independently, even if one reader needs more I/O.
  async function decide(event: EventEnvelope, requests: Read[]) {
    if ((await options.modulesOff?.(event.workspace))?.has(event.module)) {
      for (const request of requests) request.answer(false);
      return;
    }
    const resource = definitionOf(event.type)?.resource;
    const authorization = options.authorization?.();
    const principals = new Map<string, Read[]>();
    for (const request of requests) {
      const { connection, answer } = request;
      const actor = connection.context.actor;
      if (connection.closed || !typeMatches(connection.types, event.type) || !eventForActor(event, actor.id, actor.kind)) answer(false);
      else if (!resource || !event.subject) answer(administers(connection.principal.workspace?.role));
      else if (!authorization) answer(connection.principal.user.id === event.actorid);
      else {
        const key = connection.identityKey;
        const group = principals.get(key);
        if (group) group.push(request);
        else principals.set(key, [request]);
      }
    }
    if (!principals.size || !authorization || !resource || !event.subject) return;
    const ref: ResourceRef = { workspace: event.workspace, type: resource, id: event.subject };
    const groups = [...principals.entries()];
    const contexts = groups.map(([, group]) => group[0].connection.context);
    const remote = options.remoteReads ? await options.remoteReads(ref, groups.map(([, group]) => group[0].connection.principal)) : undefined;
    if (remote && remote.length !== groups.length) throw new Error("Incomplete Live decisions.");
    const batch = remote ?? authorization.readBatch?.(ref, contexts);
    const checks = batch ? await batch : authorization.readChecks?.(ref, contexts);
    const unfinished: Promise<void>[] = [];
    for (const [index, [key, group]] of groups.entries()) {
      const check = checks ? checks[index] : authorization.check(contexts[index], ref, "read").then(() => true);
      const complete = (allowed: boolean) => {
        for (const { connection, answer } of group) answer(allowed && connection.identityKey === key);
      };
      if (typeof check === "boolean") complete(check);
      else unfinished.push(check.then(complete, error => {
        for (const request of group) request.answer(false);
        if (!isWorkspaceError(error)) log(error);
      }));
    }
    // Readers complete independently, but a fallback with pending checks
    // still occupies its broadcast slot.
    if (unfinished.length) await Promise.all(unfinished);
  }

  // Independent small rooms reach this shard in different socket callbacks.
  // Start their decisions in the same turn so the primary can batch config,
  // membership and grant reads. Never reuse an already started lookup.
  // A sweep on a dedicated shard competes with audience checks for the
  // same pool. Let independent rooms share one primary read across a few
  // socket callbacks. Neither a full broadcast page nor a replay waits here.
  const collectMs = () => pages > 1 && identifying > 0 ? 36 : 6;
  let turn: (() => void)[] = [];
  function startReads() {
    const ready = turn;
    turn = [];
    for (const flush of ready) flush();
  }

  // Limit in-flight dense audience pages across events, including devices
  // already draining a queue. Small rooms never wait behind this FIFO.
  const pendingPages = new Set<() => void>();
  // The private authority has a dedicated batch connection pool. Do not
  // serialize its network round trips behind the local SQL pool size.
  const broadcastPages = options.remoteReads ? 6 : pages - 1;
  let activePages = 0;
  let stalledPages = 0;
  function resumePage() {
    // Uncancellable requests still count against capacity. At most one
    // replacement can run while a timed-out provider finishes.
    if (activePages < broadcastPages + Math.min(1, stalledPages)) pendingPages.values().next().value?.();
  }
  function decideBroadcast(event: EventEnvelope, ready: Read[]) {
    return new Promise<void>((resolve, reject) => {
      const unanswered = new Set(ready);
      const requests = ready.map(request => ({
        connection: request.connection,
        answer(allowed: boolean) {
          if (unanswered.delete(request)) request.answer(allowed);
        },
      }));
      let stalled = false;
      function start() {
        pendingPages.delete(start);
        activePages++;
        void checkingLiveCredentials.run("audience", () => decide(event, requests)).then(resolve, reject).finally(() => {
          clearTimeout(timer);
          if (stalled) stalledPages--;
          activePages--;
          resumePage();
        });
      }
      const timer = setTimeout(() => {
        if (!pendingPages.delete(start)) {
          stalled = true;
          stalledPages++;
        }
        for (const request of unanswered) {
          if (!request.connection.closed) unconfirmed(request.connection);
          request.answer(false);
        }
        unanswered.clear();
        resolve();
        resumePage();
      }, LIVE_PING_SECONDS * 1000);
      timer.unref();
      pendingPages.add(start);
      resumePage();
    });
  }

  function readsFor(event: EventEnvelope, audience = 0) {
    let pending: Read[] = [];
    let requested = 0;
    let scheduled = false;
    let collecting: NodeJS.Timeout | undefined;
    function flush() {
      scheduled = false;
      collecting = undefined;
      const ready = pending.splice(0, READ_BATCH);
      if (delivery.hasSubscribers) delivery.publish({ step: "page", event: event.id, value: ready.length });
      let decision: Promise<void>;
      if (pages === 1) decision = decide(event, ready);
      else if (audience >= READ_BATCH) decision = decideBroadcast(event, ready);
      else decision = checkingLiveCredentials.run("audience", () => decide(event, ready));
      void decision.catch(error => {
        for (const request of ready) request.answer(false);
        log(error);
      });
      if (pending.length) schedule();
    }
    function schedule() {
      if (scheduled) return;
      // Give readers finishing different credential queries a chance to join their
      // event. A full batch can start immediately. Never wait for a missing reader.
      if (audience >= CREDENTIAL_BATCH && pending.length < READ_BATCH && requested < audience) {
        // A transport may acknowledge a room across several pipe reads.
        // Allow a partial shard to regroup without delaying a full cohort.
        collecting ??= setTimeout(flush, Math.max(8, collectMs()));
        return;
      }
      clearTimeout(collecting);
      scheduled = true;
      if (audience >= READ_BATCH) setImmediate(flush);
      else if (pages > 1 && audience > 0 && audience < CREDENTIAL_BATCH) {
        turn.push(flush);
        if (turn.length === 1) setTimeout(startReads, collectMs());
      } else queueMicrotask(flush);
    }
    return (connection: Connection) => new Promise<boolean>(answer => {
      // A complete final batch cannot gain more readers by waiting for the timer.
      requested++;
      if (delivery.hasSubscribers) {
        observe("check", connection, event);
        pending.push({ connection, answer: allowed => {
          observe(allowed ? "allowed" : "denied", connection, event);
          answer(allowed);
        } });
      } else pending.push({ connection, answer });
      schedule();
    });
  }

  function canWrite(connection: Connection) {
    if (connection.closed) return false;
    // A reader that does not keep up is told to reload, and closed: what it would be sent piles up in memory.
    if (connection.peer.buffered() > maxBuffered) {
      close(connection, { type: "reset", reason: "This connection fell too far behind. Reload, and connect again." }, CLOSE.behind);
      return false;
    }
    return true;
  }

  function send(connection: Connection, message: LiveServerMessage) {
    if (canWrite(connection)) write(connection, message);
  }

  function write(connection: Connection, message: LiveServerMessage, encoded?: string, broadcast?: object) {
    connection.peer.send(encoded ?? JSON.stringify(message), broadcast);
    if (message.type === "event" && delivery.hasSubscribers) observe("written", connection, message.event);
    if (!connection.sent || message.type === "pong") return;
    connection.sent.push(message.type === "event"
      ? { type: "event", event: { id: message.event.id, type: message.event.type, ...(message.event.subject ? { subject: message.event.subject } : {}) } }
      : message.type === "error" ? { type: "error", code: message.code } : { type: "reset", reason: message.reason });
    if (connection.sent.length > REMEMBERED) connection.sent.shift();
  }

  // Only entries above a device's normal allowance occupy shared space.
  // A draining burst, a reload and a disconnect must all return that space.
  function discard(connection: Connection, start: number, count: number) {
    const { queue } = connection;
    if (queue.length > MAX_PENDING_DELIVERIES) borrowed -= Math.min(count, queue.length - MAX_PENDING_DELIVERIES);
    if (start + count >= queue.length) queue.length = start;
    else if (!start && count === 1) queue.shift();
    else queue.splice(start, count);
  }

  function detach(connection: Connection) {
    if (delivery.hasSubscribers) observe("closed", connection);
    connection.closed = true;
    discard(connection, 0, connection.queue.length);
    indexed(index => index.update(connection, new Set()));
    connections.delete(connection);
    removeRecipient(connection);
    listenWhileOpen();
  }

  function close(connection: Connection, last: LiveServerMessage | undefined, code: number) {
    if (connection.closed) return;
    if (last) write(connection, last);
    detach(connection);
    connection.peer.close(code, last?.type === "error" ? last.message : last?.type === "reset" ? last.reason : "");
  }

  function remember(connection: Connection, event: EventEnvelope) {
    connection.recent.add(event.id);
    if (connection.recent.size > REMEMBERED) connection.recent.delete(connection.recent.values().next().value!);
  }

  // A synchronous peer can drain adjacent broadcasts in one turn. Start
  // a separate final decision for each event together, so their primary
  // reads can share a statement. Never cross replay, an inbox change, a
  // personalized view or an asynchronous transport wait.
  async function drainBroadcasts(connection: Connection, first: Broadcast) {
    const { queue } = connection;
    const batch = [first];
    while (batch.length < BROADCAST_BURST) {
      const next = queue[batch.length]?.broadcast;
      if (!next || next.event.type !== first.event.type || next.event.subject !== first.event.subject) break;
      batch.push(next);
    }
    if (batch.length === 1) return false;
    const approval = { identityKey: connection.identityKey, startedAt: now() };
    const allowed = await Promise.all(batch.map(item => item.read(connection)));
    // After any wait, validate the actual queue head before each write.
    let consumed = 0;
    const writeApproved = () => {
      for (const [i, item] of batch.entries()) {
        if (connection.closed || connection.focus || queue[i]?.broadcast !== item || !typeMatches(connection.types, item.event.type)
          || !usable(connection, approval, now())) break;
        if (allowed[i] && !connection.recent.has(item.event.id)) {
          const encoded = item.encode();
          if (!canWrite(connection) || !usable(connection, approval, now())) break;
          write(connection, { type: "event", event: item.event }, encoded, item.encode);
          remember(connection, item.event);
        }
        consumed++;
      }
    };
    if (connection.peer.batch) connection.peer.batch(writeApproved);
    else writeApproved();
    if (consumed > 1 && queue.length > 1) discard(connection, 1, consumed - 1);
    return consumed > 0;
  }

  // Only this connection waits for its earlier sends and replay.
  async function drain(connection: Connection) {
    while (connection.queue.length) {
      const head = connection.queue[0];
      // Wait on this socket alone and before authorization. A blocked writer
      // retains the same bounded queue and cannot hold another reader's grant.
      if (connection.peer.writable) {
        if (!canWrite(connection)) return;
        try {
          const ready = connection.peer.writable();
          if (ready) {
            await ready;
            continue;
          }
        } catch {
          if (!connection.closed) unconfirmed(connection);
          return;
        }
      }
      try {
        const together = head.broadcast && connection.queue.length > 1 && !connection.focus && !connection.peer.queued
          && fresh(connection) && typeMatches(connection.types, head.broadcast.event.type)
          && await drainBroadcasts(connection, head.broadcast);
        if (!together && !connection.closed) await head(connection);
      }
      catch (error) { log(error); }
      discard(connection, 0, 1);
      if (connection.recovering && connection.queue.length < MAX_PENDING_DELIVERIES / 2) connection.recovering = false;
    }
  }

  // One microtask starts the idle queues reached by a publication. A busy
  // connection still drains independently in order, including replay and resets.
  let starting: Connection[] = [];
  function startQueues() {
    const ready = starting;
    starting = [];
    for (const connection of ready) void drain(connection);
  }

  // A large publication reserves its place in every device FIFO immediately,
  // but starts only one authorization page per turn. Rotate publications so
  // another room and point deliveries can run between pages.
  const broadcasts: { readers: Connection[]; offset: number }[] = [];
  function startBroadcasts() {
    // Keep the active page visible if a peer schedules more work inline.
    const page = broadcasts[0];
    const end = Math.min(page.readers.length, page.offset + READ_BATCH);
    while (page.offset < end) void drain(page.readers[page.offset++]);
    broadcasts.shift();
    if (page.offset < page.readers.length) broadcasts.push(page);
    // Space out full pages before starting their decisions. A single busy
    // room should not release thousands of frames into the socket buffers in
    // one turn, or make an unrelated point delivery wait for that burst.
    if (broadcasts.length) setTimeout(startBroadcasts, 8);
  }

  function enqueue(connection: Connection, work: Delivery, sharedStall = false, bulk?: Connection[]) {
    if (connection.closed) return;
    // Additional space is only for a cohort that can drain together.
    // A socket with a pending write, replay or private view has no reserve.
    if (sharedStall && connection.queue.length >= MAX_PENDING_DELIVERIES / 2
      && !connection.peer.queued && !connection.focus && connection.queue[0]?.broadcast && !connection.peer.buffered()) {
      connection.recovering = true;
    }
    // A notification behind the same blocked head must not close an
    // otherwise healthy device part-way through a shared recovery.
    if (connection.queue.length >= MAX_PENDING_DELIVERIES) {
      const reserve = (READ_BATCH - connections.size) * (MAX_RECOVERY_DELIVERIES - MAX_PENDING_DELIVERIES);
      if (!connection.recovering || borrowed >= reserve || connection.queue.length >= MAX_RECOVERY_DELIVERIES
        || connection.peer.buffered() || connection.focus || connection.peer.queued) {
        return close(connection, { type: "reset", reason: "This connection fell too far behind. Reload what it shows." }, CLOSE.behind);
      }
      borrowed++;
    }
    if (connection.queue.push(work) !== 1) return;
    if (bulk) {
      bulk.push(connection);
      return;
    }
    starting.push(connection);
    if (starting.length === 1) queueMicrotask(startQueues);
  }

  async function reload(connection: Connection) {
    send(connection, { type: "reset", reason: "Too many events arrived together. Reload what this connection shows." });
  }

  function selectRecipients(ids: readonly string[]) {
    if (local && ids.length >= CREDENTIAL_BATCH) {
      try { return local.select(ids); }
      catch (error) { discardLocal(error); }
    }
    const selected: Connection[] = [];
    for (const id of new Set(ids)) {
      const devices = byRecipient.get(id);
      if (devices) selected.push(...devices);
    }
    return selected;
  }

  function candidatesFor(event: EventEnvelope, liveCandidates?: readonly string[]) {
    if (event.subject && definitionOf(event.type)?.liveRecipient === "subject") {
      return [...(byRecipient.get(event.subject) ?? [])];
    }
    // A hint can only narrow the queue. Every selected device still runs the full delivery checks.
    if (Array.isArray(liveCandidates) && liveCandidates.length) {
      const ready = prepared.get(liveCandidates);
      if (ready) prepared.delete(liveCandidates);
      // Device joins and identity changes invalidate an in-flight selection.
      return ready?.generation === generation ? ready.peers : selectRecipients(liveCandidates);
    }
    return indexed(index => index.candidates(event.workspace, event.type, connections.size)) ?? [...connections];
  }

  function deliver(event: EventEnvelope, liveCandidates?: readonly string[], recipient?: string) {
    if (liveCandidates?.length && liveCandidates.length < connections.size && liveCandidates.length <= READ_BATCH) {
      hints.set(event.id, liveCandidates);
      if (hints.size > hintLimit) hints.delete(hints.keys().next().value!);
    }
    const candidates = candidatesFor(event, recipient ? [recipient] : liveCandidates);
    if (!candidates.length) return;
    const interested = candidates.filter(connection => connection.workspace === event.workspace && typeMatches(connection.types, event.type));
    if (!interested.length) return;
    if (delivery.hasSubscribers) delivery.publish({ step: "arrived", event: event.id, value: interested.length });
    const dense = interested.length >= READ_BATCH;
    const bulk: Connection[] | undefined = dense ? [] : undefined;
    const read = readsFor(event, interested.length);
    let encoded: string | undefined;
    const encode = () => encoded ??= JSON.stringify({ type: "event", event } satisfies LiveServerMessage);
    const work: Delivery = connection => deliverReadable(connection, event, read, encode, dense);
    if (event.subject && interested.length >= CREDENTIAL_BATCH) work.broadcast = { event, read, encode };
    // A backlog shared by a whole audience is server overload. Keep writable sockets open
    // and order a reload after the active delivery, as for missed broker history. A lone
    // stalled connection still follows the slow-reader close policy.
    const behind = dense || work.broadcast ? interested.filter(c => c.queue.length >= MAX_PENDING_DELIVERIES / 2).length : 0;
    const overloaded = dense && behind >= READ_BATCH / 2;
    // One room can stall while another keeps up. Share spare entries only
    // among blocked readers, with the normal allowance reserved for everyone.
    const sharedStall = connections.size < READ_BATCH && behind >= CREDENTIAL_BATCH && behind * 2 >= interested.length;
    for (const connection of interested) {
      if (delivery.hasSubscribers) observe("queued", connection, event);
      if (overloaded && connection.queue.length > 1) {
        // Resume at a common boundary. Independent resets scatter the next authorization
        // across dozens of different events, each with its own database queries.
        discard(connection, 1, connection.queue.length - 1);
        connection.queue.push(reload);
      } else enqueue(connection, work, sharedStall, bulk);
    }
    if (bulk?.length && broadcasts.push({ readers: bulk, offset: 0 }) === 1) setImmediate(startBroadcasts);
  }

  // A gap loses the publisher's routing hints. Look up each distinct small
  // audience once for this replay only. A failed or incomplete lookup must
  // leave the ordinary per-recipient checks in charge of the whole audience.
  async function replayHints(workspace: string, missed: EventEnvelope[]) {
    const byEvent = new Map<string, ReadonlySet<string>>();
    const groups = new Map<string, { lookup: ReplayAudience; subject: string; ids: string[] }>();
    for (const event of missed) {
      if (!event.subject || hints.has(event.id)) continue;
      const lookup = options.source.replayAudience?.(event.type);
      if (!lookup) continue;
      const key = JSON.stringify([event.type, event.subject]);
      const group = groups.get(key);
      if (group) group.ids.push(event.id);
      else groups.set(key, { lookup, subject: event.subject, ids: [event.id] });
    }
    const pending = groups.values();
    async function resolve() {
      for (const { lookup, subject, ids } of pending) {
        try {
          const users = await lookup(workspace, subject);
          if (!users?.length || users.length > READ_BATCH) continue;
          const selected = new Set(users);
          for (const id of ids) byEvent.set(id, selected);
        } catch (error) {
          log(error);
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, groups.size) }, resolve));
    return byEvent;
  }

  /**
   * What every connection may have missed while the bus between machines was down, from the outbox, oldest first, as
   * if it had arrived live; an organization where too much happened is told to reload instead.
   */
  async function catchUp(since: number) {
    const from = since - CATCH_UP_MARGIN_MS;
    for (const workspace of new Set([...connections].map((connection) => connection.workspace))) {
      const missed: EventEnvelope[] = [];
      let before: string | undefined;
      let ended = false;
      while (!ended && missed.length <= maxReplay) {
        const page = await options.history.list({ workspace, ...(before ? { before } : {}), limit: PAGE });
        for (const event of page) {
          if (Date.parse(event.time) < from) { ended = true; break; }
          missed.push(event);
        }
        if (page.length < PAGE) break;
        before = page[page.length - 1].id;
      }
      if (missed.length > maxReplay) {
        for (const connection of [...connections]) {
          if (connection.workspace === workspace) send(connection, { type: "reset", reason: "Too much happened while the workspace's machines could not reach each other. Reload what it shows." });
        }
        continue;
      }
      // Reuse the live recipient rule for private events. A gap can contain
      // hundreds of read marks, each of which belongs to just one account.
      const recovered = await replayHints(workspace, missed);
      const batch = missed.reverse().map(event => {
        const recipient = definitionOf(event.type)?.liveRecipient === "subject" ? event.subject : undefined;
        const ids = hints.get(event.id);
        const candidates = ids ? new Set(ids) : recovered.get(event.id);
        const read = readsFor(event, recipient ? 1 : candidates?.size ?? connections.size);
        let encoded: string | undefined;
        const encode = () => encoded ??= JSON.stringify({ type: "event", event } satisfies LiveServerMessage);
        return { event, recipient, candidates, read, encode };
      });
      for (const connection of connections) {
        if (!batch.length || connection.workspace !== workspace) continue;
        enqueue(connection, async () => {
          for (const { event, recipient, candidates, read, encode } of batch) {
            if (connection.closed) return;
            const actor = connection.context.actor.id;
            if (recipient ? recipient !== actor : candidates && !candidates.has(actor)) continue;
            if (connection.recent.has(event.id) || !typeMatches(connection.types, event.type)) continue;
            await deliverReadable(connection, event, read, encode);
          }
        });
      }
    }
  }

  // Only readers already subscribed before the query starts may share the
  // head. A later subscriber could otherwise miss a newly committed event
  // both in the snapshot and on the live channel. Group each older page by
  // its own cursor, never by an actor or by an authorization decision.
  const replayPages = new Map<string, Promise<EventEnvelope[]>>();
  function replayPage(workspace: string, before: string | undefined, limit: number) {
    const key = JSON.stringify([workspace, before, limit]);
    const waiting = replayPages.get(key);
    if (waiting) return waiting;
    const page = nextTurn().then(() => {
      replayPages.delete(key);
      return options.history.list({ workspace, ...(before ? { before } : {}), limit });
    });
    replayPages.set(key, page);
    return page;
  }

  /** What a connection missed after `after`, from the outbox: sent oldest first, or a `reset` when it cannot be. */
  async function resume(connection: Connection, types: string[], after: string) {
    const missed: EventEnvelope[] = [];
    let before: string | undefined;
    let found = false;
    let scanned = 0;
    const actor = connection.context.actor.id;
    while (!found && missed.length <= maxReplay && scanned < scanLimit) {
      if (connection.closed || !types.some(type => connection.types.has(type))) return;
      const limit = Math.min(PAGE, scanLimit - scanned);
      const page = await replayPage(connection.workspace, before, limit);
      for (const event of page) {
        scanned++;
        // A cursor is a position even when the device changed subscriptions.
        if (event.id === after) { found = true; break; }
        if (!typeMatches(types, event.type)) continue;
        if (definitionOf(event.type)?.liveRecipient === "subject" && event.subject && event.subject !== actor) continue;
        const recipients = hints.get(event.id);
        if (recipients && !recipients.includes(actor)) continue;
        missed.push(event);
        if (missed.length > maxReplay) break;
      }
      if (page.length < limit) break;
      before = page[page.length - 1].id;
    }
    const overflow = missed.length > maxReplay || (!found && scanned >= scanLimit);
    if (delivery.hasSubscribers) observe("resume", connection, undefined, scanned);
    if (!found || overflow) {
      return send(connection, { type: "reset", reason: overflow ? "Too much happened since the last event this client received. Reload what it shows." : "The workspace no longer keeps what happened since the last event this client received. Reload what it shows." });
    }
    // Hints only skip irrelevant work. Each remaining event still passes
    // through the current credential and resource checks in its original order.
    for (const event of missed.reverse()) {
      if (connection.closed) return;
      if (!typeMatches(types, event.type) || !typeMatches(connection.types, event.type)) continue;
      await deliverReadable(connection, event, readsFor(event));
    }
  }

  function receive(connection: Connection, text: string) {
    if (connection.closed) return;
    const read = readLiveClientMessage(text);
    if ("problem" in read) return send(connection, { type: "error", code: "invalid_input", message: read.problem });
    const { message } = read;
    if (message.type === "ping") {
      // A liveness reply bypasses the event FIFO. It grants no access and
      // carries no cursor, even while a read decision is outstanding.
      if (delivery.hasSubscribers) observe("probe", connection, undefined, message.sequence);
      send(connection, { type: "pong", sequence: message.sequence });
      return;
    }
    if (message.type === "focus") {
      connection.focus = message.view ?? undefined;
      return;
    }
    if (message.type === "unsubscribe") {
      const remaining = new Set(connection.types);
      for (const type of message.types) remaining.delete(type);
      indexed(index => index.update(connection, remaining));
      connection.types = remaining;
      if (connection.focus && !typeMatches(remaining, connection.focus.type)) connection.focus = undefined;
      return;
    }
    const all = new Set([...connection.types, ...message.types]);
    if (all.size > LIVE_LIMITS.types) return send(connection, { type: "error", code: "invalid_input", message: `A connection subscribes to at most ${LIVE_LIMITS.types} types of event.` });
    indexed(index => index.update(connection, all));
    connection.types = all;
    if (message.after) {
      const { types, after } = message;
      enqueue(connection, () => resume(connection, types, after).catch((error: unknown) => {
        log(error);
        send(connection, { type: "reset", reason: "What this client missed could not be read. Reload what it shows." });
      }));
    }
  }

  /** Why a principal may not have a connection, if it may not. */
  function refusalOf(principal: Principal | undefined): { code: ErrorCode; message: string } | undefined {
    if (!principal) return { code: "unauthenticated", message: "Sign in to use the workspace." };
    if (!principal.workspace) return { code: "forbidden", message: NO_ORGANIZATION };
    if (!principal.scopes.includes("read")) return { code: "forbidden", message: "This needs permission to read." };
    return undefined;
  }

  return {
    open(principal, peer, how) {
      const refusal = refusalOf(principal);
      if (refusal) {
        peer.send(JSON.stringify({ type: "error", ...refusal } satisfies LiveServerMessage));
        peer.close(CLOSE.refused, refusal.message);
        return undefined;
      }
      const connection: Connection = {
        id: randomUUID(), identityKey: principalKey(principal!), checkedAt: how.checkedAt ?? now(), peer, principal: principal!, context: contextFor(principal!, how.channel), workspace: principal!.workspace!.id,
        channel: how.channel, credentials: how.credentials, again: how.again, types: new Set(), recent: new Set(), queue: [], closed: false,
        ...(options.record ? { sent: [] } : {}),
      };
      connections.add(connection);
      addRecipient(connection);
      listenWhileOpen();
      return {
        id: connection.id,
        receive: (text) => receive(connection, text),
        end() {
          if (connection.closed) return;
          detach(connection);
        },
      };
    },
    async recheck(mode) {
      const due = mode === "due";
      // Bound both the outstanding work and the new wave. Leave time to
      // retry before the hard five-second check at the socket.
      const limit = due ? Math.min(refreshLimit, 2 * refreshLimit - refreshing - refreshes.size) : Infinity;
      if (limit <= 0) return;
      const at = now();
      const before = at - 2_000;
      const groups = new Map<string, Connection[]>();
      for (const connection of connections) {
        if (due && (connection.checkedAt > before || (connection.retryAfter ?? 0) > at || confirming.has(connection.credentials))) continue;
        const group = groups.get(connection.credentials);
        if (!group) groups.set(connection.credentials, [connection]);
        else if (connection.checkedAt < group[0].checkedAt) group.unshift(connection);
        else group.push(connection);
      }
      async function refresh(group: Connection[]) {
        try {
          const { principal, checkedAt } = await confirm(group[0], "refresh");
          for (const connection of group) applyIdentity(connection, principal, checkedAt);
        } catch (error) {
          // A repeatedly failing page must not occupy every tick. A delivery
          // or explicit recheck ignores this delay and still verifies identity.
          if (due) {
            const retryAfter = now() + 1_000;
            for (const connection of group) connection.retryAfter = retryAfter;
          }
          log(error);
        }
      }
      const candidates = [...groups.values()];
      if (due) {
        candidates.sort((a, b) => a[0].checkedAt - b[0].checkedAt);
        candidates.length = Math.min(candidates.length, limit);
        // Apply a revocation to every device sharing the credential, including
        // a sibling that connected after the due device last authenticated.
        const selected = new Map(candidates.map(group => [group[0].credentials, group]));
        for (const connection of connections) {
          if (connection.checkedAt > before || (connection.retryAfter ?? 0) > at) selected.get(connection.credentials)?.push(connection);
        }
      }
      await Promise.all(candidates.map(refresh));
    },
    records(user, workspace) {
      return [...connections].filter((connection) => connection.sent && connection.principal.user.id === user && connection.workspace === workspace)
        .map((connection) => ({ id: connection.id, types: [...connection.types], sent: [...connection.sent!] }));
    },
    size: () => connections.size,
    close() {
      for (const connection of [...connections]) close(connection, undefined, CLOSE.goingAway);
    },
  };
}
