import { AsyncResource } from "node:async_hooks";
import { channel as diagnostics } from "node:diagnostics_channel";
import { createHash, randomUUID } from "node:crypto";
import { Ajv, type ValidateFunction } from "ajv";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition, EventEnvelope } from "@open-workspace/core/event";
import { busChannels, type Bus } from "../bus/bus.ts";
import { formatCloudEventsTraceExtensions } from "@open-workspace/core/trace-propagation";
import { token } from "../module.ts";
import type { Tasks } from "../tasks/queue.ts";
import type { OutboxRepository } from "./repository.ts";

const publication = diagnostics("open-workspace.live.publication");

/*
 * Events (W7, decision 0021). A module publishes the kinds of event its manifest declares, in the transaction of
 * the change: `publish` writes to the outbox, which joins that transaction. The worker then hands each event to
 * every subscriber that wants its type, each handing as a task of the `events` queue: tried again with backoff,
 * failed in the open when it keeps failing, and tried again from Admin (AT-21). Delivery is at least once, and a
 * subscriber deduplicates by the event's id.
 *
 * Listeners are the other way out (K2): told of each event as soon as its change has committed, with no task and no
 * retry. The live channel is one; what one misses, it reads from the outbox. On a shared bus (N3) every committed event
 * is relayed to the other machines, whose listeners hear it too: a change a worker makes reaches the connections an
 * `api` machine holds. When the bus comes back after being down, listeners that asked (`missed`) are told since when,
 * and read what they missed from the outbox.
 */

export const DISPATCH_PAGE = 200;

interface Projection {
  kind: string;
  input: unknown;
  key: string;
  /** Only for a projection that reads current state. Never fold immutable facts or erasures. */
  replace?: string;
}

/** Shared selector reads live for one workspace in one dispatch. Never cache caller grants here. */
interface Selection {
  read<T>(query: (workspace: string, types: readonly string[]) => Promise<T>): Promise<T>;
}

function selection(workspace: string, types: Set<string>): Selection {
  const reads = new Map<unknown, Promise<unknown>>();
  return {
    read<T>(query: (workspace: string, types: readonly string[]) => Promise<T>) {
      const existing = reads.get(query);
      if (existing) return existing as Promise<T>;
      const result = query(workspace, [...types]);
      reads.set(query, result);
      return result;
    },
  };
}

export interface Subscriber {
  /** `<module>.<what>`, unique: the key a delivery is kept under. */
  name: string;
  /** The types it wants: a type, `<module>.*`, or `*` for every one. */
  types: string[];
  /** Whether it wants this event after all, asked before a delivery is made: a flow's starters, say. Default: yes. */
  wants?(event: EventEnvelope): boolean | Promise<boolean>;
  /** Candidates from this workspace and type in one dispatch only. Delivery still checks current access. */
  select?(workspace: string, type: string, page: readonly EventEnvelope[], selection?: Selection): Promise<(event: EventEnvelope) => boolean | Promise<boolean>>;
  /** Optionally describe the subscriber's single internal read task from this event alone.
   * No I/O or effects. Returning nothing keeps ordinary delivery and its own retry budget. */
  project?(event: EventEnvelope): Projection | undefined;
  handle(event: EventEnvelope): Promise<void>;
}

interface Publication {
  type: string;
  subject: string;
  data: unknown;
  liveCandidates?: readonly string[];
}

/** Per-device detail resolved at delivery. It never enters the outbox or shared bus. */
export type LiveView = (context: ExecutionContext, event: EventEnvelope, after: number) => Promise<unknown>;
/** A small complete audience for one subject, rebuilt after a bus gap. */
export type ReplayAudience = (workspace: string, subject: string) => Promise<readonly string[] | undefined>;

export interface Events {
  registerLiveView?(type: string, lookup: LiveView): void;
  liveView?(type: string): LiveView | undefined;
  registerReplayAudience?(type: string, lookup: ReplayAudience): void;
  replayAudience?(type: string): ReplayAudience | undefined;
  /** The kinds of event the modules declare, as the server reads them from the manifests. */
  declare(module: string, definitions: EventDefinition[]): void;
  /** Every declared kind of event. */
  definitions(): EventDefinition[];
  definition(type: string): EventDefinition | undefined;
  /**
   * Publishes an event of a declared type, for the context's organization and actor, in the chain of work the
   * context belongs to. A producer replaying a durable change may give its stable event id. Called inside a repository's `atomically`, it is kept with that change or not at all.
   */
  publish<Data>(context: ExecutionContext, type: string, data: Data, options?: { subject?: string; id?: string; liveCandidates?: readonly string[] }): Promise<EventEnvelope<Data>>;
  /** Publish independent subjects of one declared type in the caller's transaction, each with a fresh id. */
  publishBatch?(context: ExecutionContext, type: string, entries: readonly { subject: string; data: unknown }[]): Promise<void>;
  /** Keep fresh events of different types in publication order, in the caller's transaction. */
  publishTogether?(context: ExecutionContext, entries: readonly Publication[]): Promise<void>;
  /** One ordered commit can carry work from several requests in the same workspace. */
  publishOrdered?: {
    (entries: readonly (Publication & { context: ExecutionContext })[]): Promise<void>;
    project?(ticket: object, entries: readonly (Publication & { context: ExecutionContext })[]): Promise<void>;
  };
  subscribe(subscriber: Subscriber): void;
  /**
   * Calls `listener` with each event published in this process once the transaction it was published in has
   * committed, in the order they committed, and never with one whose transaction failed. Best effort: nothing is
   * tried again, and a listener that needs what it missed reads `list`. Answers the function that stops it.
   */
  listen(listener: LiveListener, types?: readonly string[]): () => void;
  /** Socket hubs additionally receive the events routed to their local recipients. */
  listenLive?(listener: LiveListener): () => void;
  /** Prepare local candidates during a projected write. No event or grant crosses this boundary. */
  prepareLive?(select: (candidates: readonly string[]) => void): () => void;
  reserveLive?(workspace: string, actor: string): Promise<() => void>;
  /**
   * Calls `listener` when events committed on other machines may not have been heard: the bus was down since the
   * time it is given. Never on one machine. Answers the function that stops it.
   */
  missed?(listener: (since: number) => void): () => void;
  /** Hands what was published to its subscribers, as tasks. Answers how many events it handed on. */
  dispatch(limit?: number): Promise<number>;
  get(id: string): Promise<EventEnvelope | undefined>;
  /** A stable ordering for consent and event-driven work across machines. */
  position(workspace: string, id: string): Promise<string | undefined>;
  list: OutboxRepository["list"];
}

export const EVENTS = token<Events>("workspace.events", "events and their delivery");

/** The kind of task that hands one event to one subscriber. */
export const DELIVERY = "workspace.event.deliver";

/** An event relayed between machines, with the machine that committed it. */
interface Relayed { from: string; event: EventEnvelope; liveCandidates?: readonly string[] }

/** Private routing metadata. Never include it in the event envelope, durable history or client frames. */
type LiveListener = (event: EventEnvelope, liveCandidates?: readonly string[], recipient?: string) => void;

const wants = (subscriber: Subscriber, type: string) => subscriber.types.some((pattern) =>
  pattern === "*" || pattern === type || (pattern.endsWith(".*") && type.startsWith(pattern.slice(0, -1))));

export function createEvents(options: {
  outbox: OutboxRepository; tasks: Tasks; now?: () => number;
  /** The modules an organization turned off: their subscribers are not handed its events (EXT-11). */
  modulesOff?(workspace: string): Promise<ReadonlySet<string>>;
  /** The bus between machines, and this machine's id on it: committed events are relayed on a shared one (N3). */
  bus?: { bus: Bus; node: string; log?(error: unknown): void; directTypes?: readonly string[] };
}): Events {
  const { outbox, tasks } = options;
  const relay = options.bus?.bus.shared ? options.bus : undefined;
  const now = options.now ?? Date.now;
  const ajv = new Ajv({ allErrors: true, allowUnionTypes: true });
  const declared = new Map<string, { module: string; definition: EventDefinition; valid: ValidateFunction }>();
  const views = new Map<string, LiveView>();
  const audiences = new Map<string, ReplayAudience>();
  const subscribers = new Map<string, Subscriber>();
  const interestedObservers = new Set<LiveListener>();
  let stopObservers: (() => void) | undefined;
  const listeners = new Set<LiveListener>();

  const sockets = new Set<LiveListener>();
  const selectors = new Set<(candidates: readonly string[]) => void>();
  const directed = new Set(relay?.directTypes);
  const observers = busChannels.events + ".observers";
  const channel = (workspace: string, actor: string) => busChannels.events + ".recipient."
    + createHash("sha256").update(JSON.stringify([workspace, actor])).digest("base64url");

  function notify(targets: Set<LiveListener>, event: EventEnvelope, liveCandidates?: readonly string[], recipient?: string) {
    for (const listener of targets) {
      try { listener(event, liveCandidates, recipient); } catch { /* A listener's trouble is its own. */ }
    }
  }
  const tell: LiveListener = (event, liveCandidates) => {
    notify(listeners, event, liveCandidates);
    notify(sockets, event, liveCandidates);
  };
  const gaps = new Set<(since: number) => void>();
  let unpublished: number | undefined;
  function missed(since: number) {
    for (const listener of gaps) {
      try { listener(since); } catch (error) { relay?.log?.(error); }
    }
  }
  // A publisher can lose its link while other machines stay connected. Only
  // that publisher gets a local resume signal. Tell peers to check the outbox.
  let retry: ReturnType<typeof setTimeout> | undefined;
  let replaying = false;
  let delay = 250;
  function rememberGap(since: number) {
    unpublished = Math.min(unpublished ?? since, since);
    // A command can time out on a healthy connection, or fail after the resume signal.
    if (retry || replaying || relay?.bus.state() !== "up") return;
    retry = setTimeout(() => {
      retry = undefined;
      void replay();
    }, delay);
    retry.unref();
  }
  async function replay() {
    if (!relay || replaying || unpublished === undefined || relay.bus.state() !== "up") return;
    const replaySince = unpublished;
    unpublished = undefined;
    replaying = true;
    let sent = false;
    try {
      sent = await relay.bus.publish(busChannels.events, JSON.stringify({ from: relay.node, replaySince }));
    } catch (error) {
      relay.log?.(error);
    } finally {
      replaying = false;
      delay = sent ? 250 : Math.min(5_000, delay * 2);
      if (!sent) rememberGap(replaySince);
      else if (unpublished !== undefined) rememberGap(unpublished);
    }
  }
  relay?.bus.onResume(since => {
    missed(since);
    if (unpublished === undefined) return;
    unpublished = Math.min(since, unpublished);
    clearTimeout(retry);
    retry = undefined;
    void replay();
  });

  // What other machines committed: their own listeners heard it already, and this one's hear it now.
  function receive(text: string, deliver: LiveListener) {
    if (!relay || (!listeners.size && !sockets.size)) return;
    let relayed: Relayed | { from: string; replaySince: number };
    try { relayed = JSON.parse(text); } catch { return; }
    if (!relayed || typeof relayed !== "object" || relayed.from === relay.node) return;
    if ("replaySince" in relayed) {
      if (typeof relayed.replaySince === "number" && Number.isFinite(relayed.replaySince)) missed(relayed.replaySince);
      return;
    }
    if (!relayed.event?.id) return;
    deliver(relayed.event, relayed.liveCandidates);
  }
  relay?.bus.subscribe(busChannels.events, text => receive(text, tell));
  // A process without the optimization can still receive from upgraded publishers.
  if (!directed.size) relay?.bus.subscribe(observers, text => receive(text, tell));

  // A subscription belongs to the process, not to one device. Keep the reservation
  // through the upgrade and release it only when its last socket goes away.
  const reservations = new Map<string, { count: number; stop(): void }>();
  async function reserveLive(workspace: string, actor: string) {
    if (!relay) throw new Error("A recipient channel requires a shared bus.");
    const topic = channel(workspace, actor);
    let current = reservations.get(topic);
    if (!current) {
      const stop = relay.bus.subscribe(topic, text => receive(text, (event, hints) => {
        // Keep the complete hint for gap recovery, including a second local recipient.
        if (event.workspace === workspace) notify(sockets, event, hints, actor);
      }));
      current = { count: 0, stop };
      reservations.set(topic, current);
    }
    current.count++;
    let held = true;
    const release = () => {
      if (!held) return;
      held = false;
      if (--current.count === 0) {
        reservations.delete(topic);
        current.stop();
      }
    };
    try { await relay.bus.subscribed?.(topic); }
    catch (error) { release(); throw error; }
    return release;
  }

  function forward(event: EventEnvelope, liveCandidates?: readonly string[], encoded?: string) {
    if (!relay) return;
    const send = (topic: string, text: string) => {
      void relay.bus.publish(topic, text)
        .then(ok => {
          if (publication.hasSubscribers) publication.publish({ step: "relayed", event: event.id, ok });
          if (!ok) rememberGap(Date.parse(event.time));
        })
        .catch((error: unknown) => { rememberGap(Date.parse(event.time)); relay.log?.(error); });
    };
    const text = encoded ?? JSON.stringify({ from: relay.node, event, liveCandidates } satisfies Relayed);
    const recipients = event.subject && declared.get(event.type)?.definition.liveRecipient === "subject"
      ? [event.subject] : liveCandidates;
    // A pair costs at most two recipient publishes. Keep rooms and incomplete
    // hints on the ordinary path, independent of how many devices are online.
    if (!directed.has(event.type) || !recipients?.length || recipients.length > 2) return send(busChannels.events, text);
    send(observers, text);
    for (const actor of new Set(recipients)) send(channel(event.workspace, actor), text);
  }

  // Events published while someone listens, here or on another machine, waiting to be confirmed as committed.
  type Pending = Omit<Relayed, "from"> & { outcome?: Promise<boolean | undefined>; encoded?: string };
  const confirmations = new Map<string, Pending[]>();
  // Share a publisher's commit result across its events. Preserve publication order even
  // when different transactions finish in reverse order. Fall back to the durable rows
  // for other stores and a lost connection during COMMIT, outside the transaction.
  async function confirm(waiting: Pending[]) {
    const outcomes = await Promise.all(waiting.map(entry => entry.outcome));
    const unknown = waiting.filter((_, index) => outcomes[index] === undefined);
    if (!unknown.length) return waiting.filter((_, index) => outcomes[index]);
    const found = await outbox.atomically(async store => {
      if (store.confirmed && unknown.length > 1) return store.confirmed(unknown.map(entry => entry.event.id));
      const ids = new Set<string>();
      for (const { event } of unknown) if (await store.get(event.id)) ids.add(event.id);
      return ids;
    });
    return waiting.filter(({ event }, index) => outcomes[index] ?? found.has(event.id));
  }
  // A stalled commit in another workspace cannot delay this workspace's
  // sockets. Keep one ordered drain per workspace, including rollback checks.
  const confirmLater = AsyncResource.bind((batch: Pending[]) => {
    const workspace = batch[0].event.workspace;
    const pending = confirmations.get(workspace);
    if (pending) {
      pending.push(...batch);
      return;
    }
    confirmations.set(workspace, batch);
    void (async () => {
      try {
        while (batch.length) {
          const waiting = batch.splice(0, 100);
          const committed = await confirm(waiting);
          for (const { event, liveCandidates, encoded } of committed) {
            if (publication.hasSubscribers) publication.publish({ step: "committed", event: event.id, request: event.requestid });
            tell(event, liveCandidates);
            forward(event, liveCandidates, encoded);
          }
        }
      } catch {
        // Best effort: what could not be confirmed is left to the outbox, where a listener reads what it missed.
      } finally {
        confirmations.delete(workspace);
      }
    })();
  });

  // Polling for a delivered notification keeps SQLite in foreground mode.
  // Let one organization's normal share drain even while the reader is waiting.
  const deliveryShare = 4;
  tasks.defineQueue({ name: "events", concurrency: 8, sharesDatabase: true, foregroundConcurrency: deliveryShare,
    pageCompletions: true, timeoutMs: 60_000, maxWaiting: 1_000_000, maxWaitingPerOrganization: 1_000_000, organizationShare: deliveryShare });
  tasks.define({
    kind: DELIVERY, queue: "events", maxAttempts: 8,
    description: "Hands one event to one subscriber.",
    async run(input: { event: string; subscriber: string }, { context }) {
      const subscriber = subscribers.get(input.subscriber);
      if (!subscriber) return { skipped: "No subscriber of that name runs here any more." };
      if ((await options.modulesOff?.(context.workspace))?.has(subscriber.name.split(".")[0])) return { skipped: "The organization has turned the subscriber's module off." };
      const event = await outbox.get(input.event);
      if (!event) return { skipped: "The event is no longer kept." };
      await subscriber.handle(event);
      return { delivered: true };
    },
  });

  function prepare<Data>(context: ExecutionContext, type: string, data: Data, publishOptions: { id?: string; subject?: string }) {
    const found = declared.get(type);
    if (!found) throw new Error(`${type} is not a declared event: a module declares what it publishes in its manifest.`);
    if (!found.valid(data)) throw new Error(`${type}: its data does not fit its declaration: ${ajv.errorsText(found.valid.errors)}`);
    const at = now();
    const correlationid = context.correlationId ?? context.requestId;
    const eventId = publishOptions.id ?? randomUUID();
    const { traceparent } = formatCloudEventsTraceExtensions({
      ...(context.traceparent ? { traceparent: context.traceparent } : {}),
      correlationId: correlationid,
      spanSeed: `event:${eventId}`,
    });
    const event: EventEnvelope<typeof data> = {
      specversion: "1.0", id: eventId, source: `/workspaces/${context.workspace}/modules/${found.module}`, type,
      ...(publishOptions.subject ? { subject: publishOptions.subject } : {}), time: new Date(at).toISOString(),
      datacontenttype: "application/json", data: JSON.parse(JSON.stringify(data)), typeversion: found.definition.version,
      workspace: context.workspace, module: found.module, ...(found.definition.resource ? { resourcetype: found.definition.resource } : {}),
      ...(found.definition.audience && { audience: found.definition.audience }),
      actorid: context.actor.id, actorkind: context.actor.kind, requestid: context.requestId,
      correlationid, causationid: context.causationId ?? context.requestId, traceparent,
    };
    return { event, at };
  }

  function publishTogether(context: ExecutionContext, entries: readonly Publication[]) {
    return publishOrdered(entries.map(entry => ({ ...entry, context })));
  }

  async function publishOrdered(entries: readonly (Publication & { context: ExecutionContext })[]) {
    if (entries.some(entry => entry.context.workspace !== entries[0].context.workspace)) throw new Error("Mixed publication workspaces.");
    for (let i = 0; i < entries.length; i += 100) {
      const batch = entries.slice(i, i + 100).map(({ context, type, subject, data, liveCandidates }) => ({
        ...prepare(context, type, data, { subject }), liveCandidates: liveCandidates && [...liveCandidates],
      }));
      if (outbox.addBatch && batch.length > 1) await outbox.addBatch(batch.map(({ event, at }) => ({ event, at })));
      else for (const { event, at } of batch) await outbox.add(event, at);
      if (listeners.size || relay) {
        const outcome = outbox.commitOutcome?.();
        confirmLater(batch.map(({ event, liveCandidates }) => ({ event, outcome, liveCandidates })));
      }
    }
  }

  // A projected batch has one commit fence, including conditional events.
  // The storage adapter owns the ticket. The caller cannot assert success.
  const ordered: NonNullable<Events["publishOrdered"]> = publishOrdered;
  if (outbox.project) ordered.project = async (ticket, entries) => {
    if (!entries.length || entries.length > 100 || entries.some(entry => entry.context.workspace !== entries[0].context.workspace)) {
      throw new Error("Invalid projected event batch.");
    }
    const batch = entries.map(({ context, type, subject, data, liveCandidates }) => ({
      ...prepare(context, type, data, { subject }), liveCandidates: liveCandidates && [...liveCandidates],
    }));
    // Enqueue before awaiting the database. A later fast connection may
    // return first. If the commit reply is lost, confirm by durable id.
    const committed = outbox.project!(ticket, batch);
    if (listeners.size || relay) {
      confirmLater(batch.map(({ event, liveCandidates }) => {
        const outcome = committed.then(kept => kept.has(event.id), () => undefined);
        // The terminal SQL is in flight. Prepare only disposable routing work.
        // Publication and the device's final authorization still follow COMMIT.
        if (liveCandidates?.length) {
          for (const select of selectors) {
            try { select(liveCandidates); } catch { /* Select again at delivery. */ }
          }
        }
        const encoded = relay ? JSON.stringify({ from: relay.node, event, liveCandidates } satisfies Relayed) : undefined;
        return { event, outcome, liveCandidates, encoded };
      }));
    }
    await committed;
  };

  return {
    declare(module, definitions) {
      for (const definition of definitions) {
        if (definition.flowSubjectRead && !definition.resource) throw new Error(`The event ${definition.type} needs a subject resource for Flow access checks.`);
        if (declared.has(definition.type)) throw new Error(`The event ${definition.type} is declared twice.`);
        declared.set(definition.type, { module, definition, valid: ajv.compile(definition.data) });
      }
    },
    definitions: () => [...declared.values()].map((entry) => entry.definition),
    definition: type => declared.get(type)?.definition,
    registerLiveView(type, lookup) {
      if (views.has(type)) throw new Error(`A live view is already registered for ${type}.`);
      views.set(type, lookup);
    },
    liveView: type => views.get(type),
    registerReplayAudience(type, lookup) {
      if (audiences.has(type)) throw new Error(`A replay audience is already registered for ${type}.`);
      audiences.set(type, lookup);
    },
    replayAudience: type => audiences.get(type),
    async publish(context, type, data, publishOptions = {}) {
      const { event, at } = prepare(context, type, data, publishOptions);
      if (publishOptions.id) {
        const previous = await outbox.atomically(async (store) => {
          const kept = await store.get(event.id);
          if (kept) {
            if (kept.workspace !== event.workspace || kept.type !== type || kept.subject !== event.subject || kept.actorid !== event.actorid) {
              throw new Error("That event id already belongs to another change.");
            }
            return kept;
          }
          await store.add(event, at);
        });
        if (previous) return previous as typeof event;
      } else {
        await outbox.add(event, at);
      }
      if (listeners.size || relay) {
        const candidates = publishOptions.liveCandidates;
        confirmLater([{ event, liveCandidates: candidates && [...candidates], outcome: outbox.commitOutcome?.() }]);
      }
      return event;
    },
    publishTogether, publishOrdered: ordered,
    publishBatch(context, type, entries) {
      return publishTogether(context, entries.map(entry => ({ ...entry, type })));
    },
    subscribe(subscriber) {
      if (subscribers.has(subscriber.name)) throw new Error(`Two subscribers are named ${subscriber.name}.`);
      subscribers.set(subscriber.name, subscriber);
    },
    listen(listener, types) {
      const matches = (type: string) => !types || types.some(pattern => pattern === type || pattern === "*"
        || (pattern.endsWith(".*") && type.startsWith(pattern.slice(0, -1))));
      const wrapped: LiveListener = (event, hints) => { if (matches(event.type)) listener(event, hints); };
      listeners.add(wrapped);
      if (relay && [...directed].some(matches)) {
        interestedObservers.add(wrapped);
        stopObservers ??= relay.bus.subscribe(observers, text => receive(text,
          (event, hints) => notify(interestedObservers, event, hints)));
      }
      return () => {
        listeners.delete(wrapped);
        if (interestedObservers.delete(wrapped) && !interestedObservers.size) {
          stopObservers?.();
          stopObservers = undefined;
        }
      };
    },
    prepareLive(select) {
      selectors.add(select);
      return () => { selectors.delete(select); };
    },
    ...(directed.size ? {
      reserveLive,
      listenLive(listener: LiveListener) {
        sockets.add(listener);
        return () => { sockets.delete(listener); };
      },
    } : {}),
    missed(listener) {
      if (relay) gaps.add(listener);
      return () => { gaps.delete(listener); };
    },
    async dispatch(limit = DISPATCH_PAGE) {
      // Who wants what is asked first, outside the transaction, since a subscriber may look in its own store. Two
      // processes handing on the same events make each delivery once: its key is the event and the subscriber.
      const events = await outbox.undispatched(Math.min(DISPATCH_PAGE, Math.max(1, limit)));
      if (!events.length) return 0;
      const deliveries: { event: EventEnvelope; subscriber: string; projection?: Projection }[] = [];
      // A subscriber whose module the event's organization turned off is not handed it.
      const off = new Map<string, Promise<ReadonlySet<string>>>();
      const offIn = (workspace: string) => off.get(workspace) ?? off.set(workspace, options.modulesOff?.(workspace) ?? Promise.resolve(new Set<string>())).get(workspace)!;
      const pageKey = (event: EventEnvelope) => JSON.stringify([event.workspace, event.type]);
      const pages = new Map<string, EventEnvelope[]>();
      const types = new Map<string, Set<string>>();
      for (const event of events) {
        const key = pageKey(event);
        if (!types.has(event.workspace)) types.set(event.workspace, new Set());
        types.get(event.workspace)!.add(event.type);
        const page = pages.get(key);
        if (page) page.push(event);
        else pages.set(key, [event]);
      }
      const selectors = new Map([...types].map(([workspace, names]) => [workspace, selection(workspace, names)]));
      const filters = new Map<Subscriber, Map<string, (event: EventEnvelope) => boolean | Promise<boolean>>>();
      for (const event of events) {
        const disabled = await offIn(event.workspace);
        const key = pageKey(event);
        for (const subscriber of subscribers.values()) {
          if (!wants(subscriber, event.type) || disabled.has(subscriber.name.split(".")[0])) continue;
          if (subscriber.select) {
            let workspaces = filters.get(subscriber);
            if (!workspaces) filters.set(subscriber, workspaces = new Map());
            let selected = workspaces.get(key);
            if (!selected) {
              selected = await subscriber.select(event.workspace, event.type, pages.get(key)!, selectors.get(event.workspace));
              workspaces.set(key, selected);
            }
            if (!await selected(event)) continue;
          }
          if (subscriber.wants && !await subscriber.wants(event)) continue;
          let projection: Projection | undefined;
          if (outbox.claim && tasks.enqueuePage && subscriber.project && events.length > 1) {
            try {
              const candidate = subscriber.project(event);
              if (candidate && candidate.kind.split(".")[0] === subscriber.name.split(".")[0]) projection = candidate;
            } catch {
              // The ordinary subscriber owns malformed events and their retries.
            }
          }
          deliveries.push({ event, subscriber: subscriber.name, projection });
        }
      }
      const ids = events.map(event => event.id);
      const handoff = (project: boolean) => outbox.atomically(async store => {
        const claimed = await store.claim?.(ids, now());
        const groups = new Map<string, Map<string, { event: EventEnvelope; task: Projection }>>();
        const ordinary = deliveries.filter(({ event, subscriber, projection }) => {
          if (claimed && !claimed.has(event.id)) return false;
          if (!project || !projection) return true;
          const scope = JSON.stringify([event.workspace, subscriber, projection.kind]);
          let group = groups.get(scope);
          if (!group) groups.set(scope, group = new Map());
          group.set(projection.replace === undefined ? "event:" + event.id : "state:" + projection.replace, { event, task: projection });
          return false;
        });
        const batch = ordinary.map(({ event, subscriber }) => {
          const context: ExecutionContext = {
            workspace: event.workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID(),
            correlationId: event.correlationid, causationId: event.id,
            ...(event.traceparent ? { traceparent: event.traceparent } : {}),
          };
          return { input: { event: event.id, subscriber }, context, key: `${event.id}:${subscriber}` };
        });
        if (tasks.enqueueDeliveries && batch.length > 1) await tasks.enqueueDeliveries(DELIVERY, batch);
        else for (const { input, context, key } of batch) {
          await tasks.enqueue(DELIVERY, input, context, { idempotencyKey: key });
        }
        // Stable order for transactions that admit to more than one queue. All access and
        // revision checks still run on the worker, against the current original.
        for (const scope of [...groups.keys()].sort()) {
          const page = [...groups.get(scope)!.values()];
          const { event, task } = page[0];
          const entries = page.map(({ event, task }) => ({ key: task.key, input: task.input, ...(task.replace !== undefined && { refresh: true }),
            trace: { requestId: event.requestid, correlationId: event.correlationid } }));
          await tasks.enqueuePage!(task.kind, entries, {
            workspace: event.workspace, actor: SYSTEM_ACTOR, scopes: ["read"], channel: "automation", requestId: event.requestid,
          }, "interactive");
        }
        if (!claimed) await store.dispatched(ids, now());
        return claimed?.size ?? events.length;
      });
      try {
        return await handoff(true);
      } catch (error) {
        // A full projection queue must never stop unrelated subscribers. The first transaction
        // rolled back, so hand off the entire page using the original durable deliveries.
        if (!isWorkspaceError(error) || error.code !== "rate_limited" || !deliveries.some(row => row.projection)) throw error;
        return handoff(false);
      }
    },
    get: (id) => outbox.get(id),
    position: (workspace, id) => outbox.position(workspace, id),
    list: (filter) => outbox.list(filter),
  };
}

