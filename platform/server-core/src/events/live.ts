import { randomUUID } from "node:crypto";
import type { Principal } from "@open-workspace/core/api";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { eventForActor, type EventDefinition, type EventEnvelope } from "@open-workspace/core/event";
import { LIVE_LIMITS, LIVE_PING_SECONDS, readLiveClientMessage, typeMatches, type LiveServerMessage } from "@open-workspace/core/live";
import { administers } from "@open-workspace/core/organization";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { Authorization } from "../authorization.ts";
import { contextFor } from "../capabilities.ts";
import { checkingLiveCredentials } from "../identity.ts";
import { NO_ORGANIZATION } from "../module.ts";
import { createLiveRouter } from "./live-router.ts";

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
  listen(listener: (event: EventEnvelope) => void): () => void;
  /** Says since when events committed elsewhere may not have been heard (N3). */
  missed?(listener: (since: number) => void): () => void;
}

/** What the outbox keeps, newest first: what a connection that reconnects missed. */
export interface LiveHistory { list(filter: { workspace: string; before?: string; limit: number }): Promise<EventEnvelope[]> }

/** A connection as the hub sees it. The transport is the endpoint's. */
export interface LivePeer {
  send(text: string): void;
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
  recheck(): Promise<void>;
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
// CHAT-121 bounds how long an earlier identity can authorize delivery, including while a recheck is waiting.
const MAX_IDENTITY_AGE_MS = 5_000;
// At 10,000 readers even 64 undelivered events represent 640,000 pending writes.
const MAX_PENDING_DELIVERIES = 64;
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
  peer: LivePeer;
  principal: Principal;
  context: ExecutionContext;
  workspace: string;
  channel: ExecutionContext["channel"];
  credentials: string;
  again(): Promise<Principal | undefined>;
  types: Set<string>;
  recent: Set<string>;
  /** Sending in order: what is resumed goes before what arrives meanwhile. */
  queue: Promise<void>;
  queued: number;
  closed: boolean;
  sent?: LiveRecord["sent"];
}

interface ReadApproval { identityKey: string; startedAt: number }

export function createLiveHub(options: {
  now?: () => number;
  source: LiveSource;
  history: LiveHistory;
  /** The kinds of event the modules declare, to find what each is about. */
  definitions(): EventDefinition[];
  /** Asked where it is: the authorization module provides it after the hub is made. */
  authorization?(): Authorization | undefined;
  /** The modules an organization turned off: their events go to nobody there (EXT-11). */
  modulesOff?(workspace: string): Promise<ReadonlySet<string>>;
  /** Path to the optional portable subscription index. */
  router?: string;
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
  const log = options.log ?? (() => {});
  const connections = new Set<Connection>();
  let router = options.router ? createLiveRouter<Connection>(options.router) : undefined;
  // An index that trapped may have applied only part of an update. Drop it for the rest
  // of this hub's lifetime. The connections still own the full subscription state.
  function indexed<T>(work: (index: NonNullable<typeof router>) => T): T | undefined {
    if (!router) return;
    try { return work(router); }
    catch (error) { router = undefined; log(error); }
  }
  let stopListening: (() => void) | undefined;
  const idle = Promise.resolve();
  type IdentityCheck = { principal: Principal | undefined; checkedAt: number };
  const confirming = new Map<string, Promise<IdentityCheck>>();
  const waiting = new Set<() => void>();
  let identifying = 0;

  // Delivery and the periodic sweep share the same in-flight identity check and admission limit.
  function confirm(connection: Connection) {
    const pending = confirming.get(connection.credentials);
    if (pending) return pending;
    const check = new Promise<IdentityCheck>((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (waiting.delete(start)) confirming.delete(connection.credentials);
        reject(new Error("The live credential check timed out."));
      }, LIVE_PING_SECONDS * 1000);
      timeout.unref();
      function start() {
        identifying++;
        const checkedAt = now();
        // Even after a timeout, keep the actual lookup's slot until the provider returns.
        void checkingLiveCredentials.run(true, async () => connection.again()).then(
          principal => resolve({ principal, checkedAt }), reject,
        ).finally(() => {
          clearTimeout(timeout);
          confirming.delete(connection.credentials);
          identifying--;
          const next = waiting.values().next().value;
          if (next) { waiting.delete(next); next(); }
        });
      }
      if (identifying < 128) start();
      else waiting.add(start);
    });
    confirming.set(connection.credentials, check);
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
      connection.principal = principal!;
      connection.identityKey = principalKey(principal!);
      connection.context = contextFor(principal!, connection.channel);
    }
  }

  const fresh = (connection: Connection) => now() - connection.checkedAt < MAX_IDENTITY_AGE_MS;
  const unconfirmed = (connection: Connection) => close(connection, { type: "reset", reason: "Access could not be confirmed in time. Reconnect and reload." }, CLOSE.behind);

  const usable = (connection: Connection, approval: ReadApproval) => fresh(connection)
    && approval.identityKey === connection.identityKey && now() - approval.startedAt < MAX_IDENTITY_AGE_MS;

  /** A session refresh cannot extend the lifetime of a resource decision already in flight. */
  async function approvalFor(connection: Connection, read: (connection: Connection) => Promise<boolean>) {
    async function check() {
      const approval = { identityKey: connection.identityKey, startedAt: now() };
      return await read(connection) ? approval : undefined;
    }
    if (connection.closed) return;
    if (fresh(connection)) {
      const approval = await check();
      if (!approval || usable(connection, approval)) return approval;
    }
    if (!fresh(connection)) {
      try {
        const { principal, checkedAt } = await confirm(connection);
        applyIdentity(connection, principal, checkedAt);
      } catch (error) {
        log(error);
        if (!connection.closed) unconfirmed(connection);
        return;
      }
    }
    if (connection.closed) return;
    if (fresh(connection)) return check();
    unconfirmed(connection);
  }

  // The source is listened to while a connection is open, and not otherwise: confirming events costs a transaction.
  function listenWhileOpen() {
    if (connections.size && !stopListening) {
      const stopEvents = options.source.listen(deliver);
      const stopMissed = options.source.missed?.((since) => void catchUp(since).catch(log));
      stopListening = () => { stopEvents(); stopMissed?.(); };
    } else if (!connections.size && stopListening) {
      stopListening();
      stopListening = undefined;
    }
  }

  const definitionOf = (type: string) => options.definitions().find((definition) => definition.type === type);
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
    const checks = groups.length > 1 ? authorization.readChecks?.(ref, contexts) : undefined;
    for (const [index, [key, group]] of groups.entries()) {
      const check = checks ? checks[index] : authorization.check(contexts[index], ref, "read").then(() => true);
      void check.then(allowed => {
        for (const { connection, answer } of group) answer(allowed && connection.identityKey === key);
      }, error => {
        for (const request of group) request.answer(false);
        if (!isWorkspaceError(error)) log(error);
      });
    }
  }

  function readsFor(event: EventEnvelope) {
    let pending: Read[] = [];
    return (connection: Connection) => new Promise<boolean>(answer => {
      pending.push({ connection, answer });
      if (pending.length === 1) queueMicrotask(() => {
        const ready = pending;
        pending = [];
        void decide(event, ready).catch(error => {
          for (const request of ready) request.answer(false);
          log(error);
        });
      });
    });
  }

  function send(connection: Connection, message: LiveServerMessage, encoded?: string) {
    if (connection.closed) return;
    // A reader that does not keep up is told to reload, and closed: what it would be sent piles up in memory.
    if (connection.peer.buffered() > maxBuffered) {
      return close(connection, { type: "reset", reason: "This connection fell too far behind. Reload, and connect again." }, CLOSE.behind);
    }
    write(connection, message, encoded);
  }

  function write(connection: Connection, message: LiveServerMessage, encoded?: string) {
    connection.peer.send(encoded ?? JSON.stringify(message));
    if (!connection.sent) return;
    connection.sent.push(message.type === "event"
      ? { type: "event", event: { id: message.event.id, type: message.event.type, ...(message.event.subject ? { subject: message.event.subject } : {}) } }
      : message.type === "error" ? { type: "error", code: message.code } : { type: "reset", reason: message.reason });
    if (connection.sent.length > REMEMBERED) connection.sent.shift();
  }

  /** Sends an event once: one sent already, live and resumed both, is not sent again. */
  function sendEvent(connection: Connection, event: EventEnvelope, approval: ReadApproval, encoded?: string) {
    // A subscription may have been removed while history, authorization or a previous send was pending.
    if (connection.closed || !typeMatches(connection.types, event.type) || connection.recent.has(event.id)) return;
    if (!usable(connection, approval)) return unconfirmed(connection);
    connection.recent.add(event.id);
    if (connection.recent.size > REMEMBERED) connection.recent.delete(connection.recent.values().next().value!);
    send(connection, { type: "event", event }, encoded);
  }

  function detach(connection: Connection) {
    connection.closed = true;
    indexed(index => index.update(connection, new Set()));
    connections.delete(connection);
    listenWhileOpen();
  }

  function close(connection: Connection, last: LiveServerMessage | undefined, code: number) {
    if (connection.closed) return;
    if (last) write(connection, last);
    detach(connection);
    connection.peer.close(code, last?.type === "error" ? last.message : last?.type === "reset" ? last.reason : "");
  }

  // Only this connection waits for its earlier sends and replay.
  function enqueue(connection: Connection, work: () => Promise<void>) {
    if (connection.closed) return;
    if (connection.queued >= MAX_PENDING_DELIVERIES) {
      return close(connection, { type: "reset", reason: "This connection fell too far behind. Reload what it shows." }, CLOSE.behind);
    }
    connection.queued++;
    const next = connection.queue.then(() => { if (!connection.closed) return work(); }).catch(log);
    connection.queue = next;
    void next.then(() => {
      connection.queued--;
      if (connection.queue === next) connection.queue = idle;
    });
  }

  function deliver(event: EventEnvelope) {
    const candidates = indexed(index => index.matching(event.workspace, event.type)) ?? [...connections];
    const interested = candidates.filter(connection => connection.workspace === event.workspace && typeMatches(connection.types, event.type));
    const read = readsFor(event);
    let encoded: string | undefined;
    for (const connection of interested) {
      enqueue(connection, async () => {
        const approval = await approvalFor(connection, read);
        if (!approval) return;
        encoded ??= JSON.stringify({ type: "event", event } satisfies LiveServerMessage);
        sendEvent(connection, event, approval, encoded);
      });
    }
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
      const batch = missed.reverse().map(event => ({ event, read: readsFor(event) }));
      for (const connection of connections) {
        if (!batch.length || connection.workspace !== workspace) continue;
        enqueue(connection, async () => {
          for (const { event, read } of batch) {
            if (connection.closed) return;
            if (connection.recent.has(event.id) || !typeMatches(connection.types, event.type)) continue;
            const approval = await approvalFor(connection, read);
            if (approval) sendEvent(connection, event, approval);
          }
        });
      }
    }
  }

  /** What a connection missed after `after`, from the outbox: sent oldest first, or a `reset` when it cannot be. */
  async function resume(connection: Connection, types: string[], after: string) {
    const missed: EventEnvelope[] = [];
    let before: string | undefined;
    let found = false;
    while (!found && missed.length <= maxReplay) {
      const page = await options.history.list({ workspace: connection.workspace, ...(before ? { before } : {}), limit: PAGE });
      for (const event of page) {
        if (event.id === after) { found = true; break; }
        missed.push(event);
      }
      if (page.length < PAGE) break;
      before = page[page.length - 1].id;
    }
    if (!found || missed.length > maxReplay) {
      return send(connection, { type: "reset", reason: found ? "Too much happened since the last event this client received. Reload what it shows." : "The workspace no longer keeps what happened since the last event this client received. Reload what it shows." });
    }
    for (const event of missed.reverse()) {
      if (connection.closed) return;
      if (!typeMatches(types, event.type) || !typeMatches(connection.types, event.type)) continue;
      const approval = await approvalFor(connection, readsFor(event));
      if (approval) sendEvent(connection, event, approval);
    }
  }

  function receive(connection: Connection, text: string) {
    if (connection.closed) return;
    const read = readLiveClientMessage(text);
    if ("problem" in read) return send(connection, { type: "error", code: "invalid_input", message: read.problem });
    const { message } = read;
    if (message.type === "unsubscribe") {
      const remaining = new Set(connection.types);
      for (const type of message.types) remaining.delete(type);
      indexed(index => index.update(connection, remaining));
      connection.types = remaining;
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
        channel: how.channel, credentials: how.credentials, again: how.again, types: new Set(), recent: new Set(), queue: idle, queued: 0, closed: false,
        ...(options.record ? { sent: [] } : {}),
      };
      connections.add(connection);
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
    async recheck() {
      const groups = new Map<string, Connection[]>();
      for (const connection of connections) {
        const group = groups.get(connection.credentials);
        if (group) group.push(connection);
        else groups.set(connection.credentials, [connection]);
      }
      async function refresh(group: Connection[]) {
        try {
          const { principal, checkedAt } = await confirm(group[0]);
          for (const connection of group) applyIdentity(connection, principal, checkedAt);
        } catch (error) {
          log(error);
        }
      }
      await Promise.all([...groups.values()].map(refresh));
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
