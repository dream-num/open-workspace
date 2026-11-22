import type { Delegation } from "@open-workspace/core/api";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import type { DeliveryView, PauseReason, SubscriptionKind, SubscriptionState } from "@open-workspace/core/subscription";
import { token } from "../module.ts";

/*
 * Where outside subscriptions and their logs of deliveries are kept (X1): in the workspace database, both kinds,
 * beside the outbox they deliver from. The repository joins a transaction it is called in, whichever repository
 * began it, so a subscription's change and the event that tells of it are kept together.
 */

/** Whose a subscription is: an app, for the person who gave it access, or an administrator of the organization. */
export interface SubscriptionOwner {
  kind: "app" | "administrator";
  user: { id: string; name: string };
  /** The app and its grant, for an app's: the grant taken back, its subscriptions stop. */
  app?: Delegation;
  /** The administrator's role when they made it; their role now is asked again before each delivery. */
  role?: WorkspaceRole;
}

/** The key subscriptions are found by their owner with: the app's grant, or the person. */
export const ownerKey = (owner: Pick<SubscriptionOwner, "app" | "user">) => owner.app ? `grant:${owner.app.grant}` : `person:${owner.user.id}`;

export interface SubscriptionRecord {
  id: string;
  workspace: string;
  kind: SubscriptionKind;
  address: string;
  types: string[];
  resource?: { type: string; id: string };
  description?: string;
  state: SubscriptionState;
  paused?: { reason: PauseReason; message: string; at: number };
  owner: SubscriptionOwner;
  /** The signing secret, sealed with the server's key. Never answered, logged or put in an event. */
  secret: string;
  /** After a rotation, the previous secret, sealed, which signs as well until `previousUntil`. */
  previousSecret?: string;
  previousUntil?: number;
  failures: number;
  deliveredAt?: number;
  failedAt?: number;
  createdAt: number;
  updatedAt: number;
}

/** What `change` may set; `null` takes an optional field away. */
export type SubscriptionPatch = Partial<Pick<SubscriptionRecord, "address" | "types" | "state" | "secret" | "failures" | "updatedAt">> & {
  resource?: SubscriptionRecord["resource"] | null;
  description?: string | null;
  paused?: SubscriptionRecord["paused"] | null;
  previousSecret?: string | null;
  previousUntil?: number | null;
};

export type DeliveryRecord = DeliveryView & { workspace: string };

export interface SubscriptionFilter {
  workspace: string;
  /** Only this owner's, by `ownerKey`. */
  owner?: string;
  kind?: SubscriptionKind;
  state?: SubscriptionState;
  /** Only those made before this one, for the next page. */
  before?: string;
  limit: number;
}

export interface SubscriptionRepository {
  add(subscription: SubscriptionRecord): Promise<void>;
  get(id: string): Promise<SubscriptionRecord | undefined>;
  /** Newest first. */
  list(filter: SubscriptionFilter): Promise<SubscriptionRecord[]>;
  /** An organization's active subscriptions, of both kinds, for handing on its events. */
  active(workspace: string): Promise<SubscriptionRecord[]>;
  /** A subscription narrowed to a resource, of a kind: the callback of a task, say. */
  byResource(workspace: string, kind: SubscriptionKind, resource: { type: string; id: string }): Promise<SubscriptionRecord | undefined>;
  /** How many subscriptions of a kind an owner has in an organization. */
  count(workspace: string, owner: string, kind: SubscriptionKind): Promise<number>;
  /** Changes what the patch names, and answers the subscription as it is after, or `undefined` when there is none. */
  change(id: string, patch: SubscriptionPatch): Promise<SubscriptionRecord | undefined>;
  /**
   * Counts an attempt in one statement, so that attempts ending together lose none: one that went through sets
   * `failures` to 0, one that failed adds 1. Answers the subscription as it is after.
   */
  attempted(id: string, outcome: { delivered: boolean; at: number }): Promise<SubscriptionRecord | undefined>;
  /** Deletes a subscription with its log. */
  remove(id: string): Promise<void>;
  addDelivery(delivery: DeliveryRecord): Promise<void>;
  /** A subscription's log, newest first. */
  deliveries(filter: { subscription: string; before?: string; limit: number }): Promise<DeliveryRecord[]>;
  /** Forgets attempts made before a time, and callbacks that ended before it. */
  purge(before: number): Promise<void>;
  atomically<T>(change: (store: SubscriptionRepository) => Promise<T>): Promise<T>;
}

export const SUBSCRIPTIONS_REPOSITORY = token<SubscriptionRepository>("workspace.subscriptions-repository", "the store of outside subscriptions");

/** Applies a patch to a record, as every store does. */
export function patched(record: SubscriptionRecord, patch: SubscriptionPatch): SubscriptionRecord {
  const next: Record<string, unknown> = { ...record };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next as unknown as SubscriptionRecord;
}

/** Subscriptions in memory, for tests and for the server without a database. */
export function memorySubscriptions(): SubscriptionRepository {
  let subscriptions = new Map<string, SubscriptionRecord>();
  let deliveries: DeliveryRecord[] = [];
  const copy = <T>(value: T): T => structuredClone(value);
  const newest = (left: SubscriptionRecord, right: SubscriptionRecord) => right.createdAt - left.createdAt || right.id.localeCompare(left.id);
  const store: SubscriptionRepository = {
    async add(subscription) {
      if (subscriptions.has(subscription.id)) throw new Error(`There is a subscription ${subscription.id} already.`);
      subscriptions.set(subscription.id, copy(subscription));
    },
    async get(id) { const found = subscriptions.get(id); return found && copy(found); },
    async list({ workspace, owner, kind, state, before, limit }) {
      const mine = [...subscriptions.values()].filter((entry) => entry.workspace === workspace && (!owner || ownerKey(entry.owner) === owner)
        && (!kind || entry.kind === kind) && (!state || entry.state === state)).sort(newest);
      const start = before === undefined ? 0 : mine.findIndex((entry) => entry.id === before) + 1;
      return (before !== undefined && start === 0 ? [] : mine.slice(start)).slice(0, limit).map(copy);
    },
    async active(workspace) {
      return [...subscriptions.values()].filter((entry) => entry.workspace === workspace && entry.state === "active").sort(newest).map(copy);
    },
    async byResource(workspace, kind, resource) {
      const found = [...subscriptions.values()].find((entry) => entry.workspace === workspace && entry.kind === kind
        && entry.resource?.type === resource.type && entry.resource.id === resource.id);
      return found && copy(found);
    },
    async count(workspace, owner, kind) {
      return [...subscriptions.values()].filter((entry) => entry.workspace === workspace && entry.kind === kind && ownerKey(entry.owner) === owner).length;
    },
    async change(id, patch) {
      const found = subscriptions.get(id);
      if (!found) return undefined;
      const next = patched(found, patch);
      subscriptions.set(id, next);
      return copy(next);
    },
    async attempted(id, { delivered, at }) {
      const found = subscriptions.get(id);
      if (!found) return undefined;
      if (delivered) Object.assign(found, { failures: 0, deliveredAt: at });
      else Object.assign(found, { failures: found.failures + 1, failedAt: at });
      return copy(found);
    },
    async remove(id) {
      subscriptions.delete(id);
      deliveries = deliveries.filter((entry) => entry.subscription !== id);
    },
    async addDelivery(delivery) { deliveries.push(copy(delivery)); },
    async deliveries({ subscription, before, limit }) {
      const mine = deliveries.filter((entry) => entry.subscription === subscription).reverse();
      const start = before === undefined ? 0 : mine.findIndex((entry) => entry.id === before) + 1;
      return (before !== undefined && start === 0 ? [] : mine.slice(start)).slice(0, limit).map(copy);
    },
    async purge(before) {
      deliveries = deliveries.filter((entry) => entry.at >= before);
      for (const [id, entry] of subscriptions) if (entry.kind === "callback" && entry.state === "ended" && entry.updatedAt < before) subscriptions.delete(id);
    },
    async atomically(change) {
      const before = { subscriptions: copy(subscriptions), deliveries: copy(deliveries) };
      try { return await change(store); } catch (error) {
        subscriptions = before.subscriptions;
        deliveries = before.deliveries;
        throw error;
      }
    },
  };
  return store;
}
