import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { Ajv, type ValidateFunction } from "ajv";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import type { EventDefinition, EventEnvelope } from "@open-workspace/core/event";
import { token } from "../module.ts";
import type { Tasks } from "../tasks/queue.ts";
import type { OutboxRepository } from "./repository.ts";

/*
 * Events (W7, decision 0021). A module publishes the kinds of event its manifest declares, in the transaction of
 * the change: `publish` writes to the outbox, which joins that transaction. The worker then hands each event to
 * every subscriber that wants its type, each handing as a task of the `events` queue: tried again with backoff,
 * failed in the open when it keeps failing, and tried again from Admin (AT-21). Delivery is at least once, and a
 * subscriber deduplicates by the event's id.
 *
 * Listeners are the other way out (K2): told of each event as soon as its change has committed, in this process,
 * with no task and no retry. The live channel is one; what one misses, it reads from the outbox.
 */

export interface Subscriber {
  /** `<module>.<what>`, unique: the key a delivery is kept under. */
  name: string;
  /** The types it wants: a type, `<module>.*`, or `*` for every one. */
  types: string[];
  /** Whether it wants this event after all, asked before a delivery is made: a flow's starters, say. Default: yes. */
  wants?(event: EventEnvelope): boolean | Promise<boolean>;
  handle(event: EventEnvelope): Promise<void>;
}

export interface Events {
  /** The kinds of event the modules declare, as the server reads them from the manifests. */
  declare(module: string, definitions: EventDefinition[]): void;
  /** Every declared kind of event. */
  definitions(): EventDefinition[];
  /**
   * Publishes an event of a declared type, for the context's organization and actor, in the chain of work the
   * context belongs to. A producer replaying a durable change may give its stable event id. Called inside a repository's `atomically`, it is kept with that change or not at all.
   */
  publish<Data>(context: ExecutionContext, type: string, data: Data, options?: { subject?: string; id?: string }): Promise<EventEnvelope<Data>>;
  subscribe(subscriber: Subscriber): void;
  /**
   * Calls `listener` with each event published in this process once the transaction it was published in has
   * committed, in the order they committed, and never with one whose transaction failed. Best effort: nothing is
   * tried again, and a listener that needs what it missed reads `list`. Answers the function that stops it.
   */
  listen(listener: (event: EventEnvelope) => void): () => void;
  /** Hands what was published to its subscribers, as tasks. Answers how many events it handed on. */
  dispatch(): Promise<number>;
  get(id: string): Promise<EventEnvelope | undefined>;
  list(filter: { workspace: string; type?: string; before?: string; limit: number }): Promise<EventEnvelope[]>;
}

export const EVENTS = token<Events>("workspace.events", "events and their delivery");

/** The kind of task that hands one event to one subscriber. */
export const DELIVERY = "workspace.event.deliver";

const wants = (subscriber: Subscriber, type: string) => subscriber.types.some((pattern) =>
  pattern === "*" || pattern === type || (pattern.endsWith(".*") && type.startsWith(pattern.slice(0, -1))));

export function createEvents(options: {
  outbox: OutboxRepository; tasks: Tasks; now?: () => number;
  /** The modules an organization turned off: their subscribers are not handed its events (EXT-11). */
  modulesOff?(workspace: string): Promise<ReadonlySet<string>>;
}): Events {
  const { outbox, tasks } = options;
  const now = options.now ?? Date.now;
  const ajv = new Ajv({ allErrors: true, allowUnionTypes: true });
  const declared = new Map<string, { module: string; definition: EventDefinition; valid: ValidateFunction }>();
  const subscribers = new Map<string, Subscriber>();
  const listeners = new Set<(event: EventEnvelope) => void>();

  // Events published while someone listens, waiting to be confirmed as committed.
  let unconfirmed: EventEnvelope[] = [];
  let confirming = false;
  /**
   * Confirms what was published, outside the transaction it was published in: bound here, where the bus is made,
   * the work does not join the publisher's transaction but waits its turn behind it, since the transactions of the
   * database take turns. A transaction of the outbox's own therefore begins only once the publisher's has ended;
   * an event it finds was committed, and one it does not find was not.
   */
  const confirmLater = AsyncResource.bind(() => {
    if (confirming) return;
    confirming = true;
    void (async () => {
      try {
        while (unconfirmed.length) {
          const committed = await outbox.atomically(async (store) => {
            const waiting = unconfirmed;
            unconfirmed = [];
            const found: EventEnvelope[] = [];
            for (const event of waiting) if (await store.get(event.id)) found.push(event);
            return found;
          });
          for (const event of committed) {
            for (const listener of listeners) {
              try { listener(event); } catch { /* A listener's trouble is its own. */ }
            }
          }
        }
      } catch {
        // Best effort: what could not be confirmed is left to the outbox, where a listener reads what it missed.
        unconfirmed = [];
      } finally {
        confirming = false;
      }
    })();
  });

  tasks.defineQueue({ name: "events", concurrency: 8, timeoutMs: 60_000, maxWaiting: 1_000_000, maxWaitingPerOrganization: 1_000_000, organizationShare: 4 });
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

  return {
    declare(module, definitions) {
      for (const definition of definitions) {
        if (declared.has(definition.type)) throw new Error(`The event ${definition.type} is declared twice.`);
        declared.set(definition.type, { module, definition, valid: ajv.compile(definition.data) });
      }
    },
    definitions: () => [...declared.values()].map((entry) => entry.definition),
    async publish(context, type, data, publishOptions = {}) {
      const found = declared.get(type);
      if (!found) throw new Error(`${type} is not a declared event: a module declares what it publishes in its manifest.`);
      if (!found.valid(data)) throw new Error(`${type}: its data does not fit its declaration: ${ajv.errorsText(found.valid.errors)}`);
      const at = now();
      const event: EventEnvelope<typeof data> = {
        specversion: "1.0", id: publishOptions.id ?? randomUUID(), source: `/workspaces/${context.workspace}/modules/${found.module}`, type,
        ...(publishOptions.subject ? { subject: publishOptions.subject } : {}), time: new Date(at).toISOString(),
        datacontenttype: "application/json", data: JSON.parse(JSON.stringify(data)), typeversion: found.definition.version,
        workspace: context.workspace, module: found.module, ...(found.definition.resource ? { resourcetype: found.definition.resource } : {}),
        actorid: context.actor.id, actorkind: context.actor.kind, requestid: context.requestId,
        correlationid: context.correlationId ?? context.requestId, causationid: context.causationId ?? context.requestId,
      };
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
      if (listeners.size) {
        unconfirmed.push(event);
        confirmLater();
      }
      return event;
    },
    subscribe(subscriber) {
      if (subscribers.has(subscriber.name)) throw new Error(`Two subscribers are named ${subscriber.name}.`);
      subscribers.set(subscriber.name, subscriber);
    },
    listen(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async dispatch() {
      // Who wants what is asked first, outside the transaction, since a subscriber may look in its own store. Two
      // processes handing on the same events make each delivery once: its key is the event and the subscriber.
      const events = await outbox.undispatched(200);
      if (!events.length) return 0;
      const deliveries: { event: EventEnvelope; subscriber: string }[] = [];
      // A subscriber whose module the event's organization turned off is not handed it.
      const off = new Map<string, Promise<ReadonlySet<string>>>();
      const offIn = (workspace: string) => off.get(workspace) ?? off.set(workspace, options.modulesOff?.(workspace) ?? Promise.resolve(new Set<string>())).get(workspace)!;
      for (const event of events) {
        for (const subscriber of subscribers.values()) {
          if ((await offIn(event.workspace)).has(subscriber.name.split(".")[0])) continue;
          if (wants(subscriber, event.type) && (await subscriber.wants?.(event) ?? true)) deliveries.push({ event, subscriber: subscriber.name });
        }
      }
      return outbox.atomically(async (store) => {
        for (const { event, subscriber } of deliveries) {
          const context: ExecutionContext = {
            workspace: event.workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID(),
            correlationId: event.correlationid, causationId: event.id,
          };
          await tasks.enqueue(DELIVERY, { event: event.id, subscriber }, context, { idempotencyKey: `${event.id}:${subscriber}` });
        }
        await store.dispatched(events.map((event) => event.id), now());
        return events.length;
      });
    },
    get: (id) => outbox.get(id),
    list: (filter) => outbox.list(filter),
  };
}

