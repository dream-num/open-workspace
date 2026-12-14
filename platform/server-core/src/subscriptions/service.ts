import { randomUUID } from "node:crypto";
import type { Principal, User } from "@open-workspace/core/api";
import { translateSettings, type ConfigDefinition } from "@open-workspace/core/configuration";
import subscriptionSettingsZhCN from "../config/settings.zh-CN.ts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { eventForActor, type EventEnvelope } from "@open-workspace/core/event";
import { administers, type WorkspaceRole } from "@open-workspace/core/organization";
import type { ConfirmedAct } from "@open-workspace/core/request";
import {
  SUBSCRIPTION_RESOURCE, subscriptionEvents, TASK_RESOURCE, taskEnded, takesType, TEST_EVENT,
  type DeliveryView, type EventPage, type PauseReason, type SubscriptionView, type SubscriptionWithSecret,
} from "@open-workspace/core/subscription";
import type { TaskView } from "@open-workspace/core/task";
import { opaqueMemberRef, outboundAgentHeaders } from "../agents.ts";
import { CORRELATION_HEADER, createChildTraceparent, TRACE_REFS_DRIVERS_EVENTS, TRACEPARENT_HEADER } from "@open-workspace/core/trace-propagation";
import { recordCrossSystemSpan, type CrossSystemTracesRepository } from "../trace-propagation.ts";
import type { Authorization } from "../authorization.ts";
import { holdToConfirmed } from "../capabilities.ts";
import type { Sealer } from "../config/secrets.ts";
import type { Events } from "../events/bus.ts";
import type { OutboxRepository } from "../events/repository.ts";
import { turnedOffReason } from "../module.ts";
import { RetryLater, type Tasks, type TaskRun } from "../tasks/queue.ts";
import { ownerKey, type SubscriptionOwner, type SubscriptionPatch, type SubscriptionRecord, type SubscriptionRepository } from "./repository.ts";
import { addressForm, checkAddress, newSecret, send, signedHeaders, type AddressRules, type Answer, type Transport } from "./webhooks.ts";

/*
 * Outside subscriptions (X1; AGF-004, AGF-005, decision 0038). The bus hands each event to one subscriber of its own,
 * which makes a task on the queue `events.outside` for every active subscription that takes the event. Each task
 * delivers the event to its subscription's address, signed, as the subscription's owner may see it:
 *
 *   1. the subscription still there and active, the event still kept, its module on for the organization;
 *   2. the owner's access as it is now: the app's grant standing, or the administrator still administering; when it
 *      lapsed, the subscription is paused and says why;
 *   3. read access, as the owner, to the resource the subscription is narrowed to and to what the event is about;
 *   4. the request, signed with the subscription's secret (and the previous one, for a day after a rotation), and
 *      its answer in the subscription's log.
 *
 * A delivery that fails is tried again on a schedule that spreads its attempts over about a day, sooner when the
 * address says when to come back (Retry-After). One whose attempts are all used, or an address that answers 410
 * Gone, pauses the subscription and tells its owner with `workspace.subscription.paused`. Every attempt carries the
 * event's id as `webhook-id`, so a receiver deduplicates by it; a subscriber that was away reads what it missed
 * with `read`, from the last event it has.
 *
 * A callback is a subscription of the kind `callback`, made before its task exists, narrowed to that task's end.
 * It ends after its one delivery, whichever way that went.
 */

export const OUTSIDE_QUEUE = "events.outside";
/** The kind of task that delivers one event to one subscription. */
export const DELIVER = "workspace.subscription.deliver";
const SUBSCRIBER = "workspace.subscriptions";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/**
 * The pauses before each further attempt of a delivery: 5 seconds, 5 minutes, half an hour, 2, 5, 10 and 10 hours,
 * about a day and a half in all, the schedule receivers of Standard Webhooks senders know.
 */
export const retrySchedule = [5_000, 5 * MINUTE, 30 * MINUTE, 2 * HOUR, 5 * HOUR, 10 * HOUR, 10 * HOUR];
/** How long one attempt may take before it counts as failed. */
export const ATTEMPT_TIMEOUT = 15_000;
/** How many subscriptions one app, or one administrator, may have in an organization. */
export const MAX_SUBSCRIPTIONS = 100;
/** How long the previous secret signs as well, after a rotation. */
export const ROTATION_OVERLAP = DAY;
/** How long an organization keeps its events for readers by default, and at most (AGF-004). */
export const RETENTION_DAYS = { default: 7, most: 15 };

/**
 * The settings of outside subscriptions: whether deliveries may go to private networks, the deployment's alone, and
 * how long an organization's events can be read back from a cursor, which its administrators set (AGF-004).
 */
export const subscriptionSettings: ConfigDefinition[] = translateSettings([{
  key: "workspace.webhooks.privateAddresses", env: "WORKSPACE_WEBHOOKS_PRIVATE_ADDRESSES", version: 1, type: "boolean", label: "Deliveries to private networks",
  description: "Whether outside subscriptions and callbacks may deliver to addresses on private networks (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, fc00::/7), for receivers inside the company's network. Off, only addresses on the public internet are reached. Loopback and link-local addresses, where cloud metadata services answer, are never reached.",
  default: false, scopes: [], effect: "live",
}, {
  key: "workspace.events.retentionDays", env: "WORKSPACE_EVENTS_RETENTION_DAYS", version: 1, type: "integer", label: "Days events can be read back",
  description: "How many days an app or an administrator can read the organization's events back from a cursor, for what a subscription missed.",
  default: RETENTION_DAYS.default, minimum: 1, maximum: RETENTION_DAYS.most, scopes: ["organization"], effect: "live",
}], { "zh-CN": subscriptionSettingsZhCN });

export interface TestResult { delivered: boolean; status?: number; error?: string; durationMs: number; event: string }

export interface Subscriptions {
  create(context: ExecutionContext, input: { address: string; types: string[]; resource?: { type: string; id: string }; description?: string }): Promise<SubscriptionWithSecret>;
  list(context: ExecutionContext, input: { kind?: SubscriptionView["kind"]; state?: SubscriptionView["state"]; before?: string; limit?: number }): Promise<SubscriptionView[]>;
  get(context: ExecutionContext, id: string): Promise<SubscriptionView>;
  update(context: ExecutionContext, input: {
    id: string; address?: string; types?: string[]; resource?: { type: string; id: string } | null; description?: string | null; state?: "active" | "paused";
  }): Promise<SubscriptionView>;
  remove(context: ExecutionContext, id: string): Promise<{ id: string; deleted: true }>;
  rotate(context: ExecutionContext, id: string): Promise<SubscriptionWithSecret>;
  /** Sends one test delivery now and answers how it went. */
  test(context: ExecutionContext, id: string): Promise<TestResult>;
  /**
   * Where a test or an update of a subscription sends, as a confirmation shows and binds it (AGP-031): the address the
   * update names or the one it keeps, as the subscription will hold it, and, bound, the subscription and its address
   * now. The input names only the subscription, so an approval of the input alone would follow an address changed
   * after it.
   */
  reach(context: ExecutionContext, id: string, address?: string): Promise<ConfirmedAct>;
  deliveries(context: ExecutionContext, input: { subscription: string; before?: string; limit?: number }): Promise<DeliveryView[]>;
  /** The organization's events from a cursor, as the caller may read them (AGF-004). */
  read(context: ExecutionContext, input: { after?: string; subscription?: string; types?: string[]; limit?: number; newestFirst?: boolean }): Promise<EventPage>;
  /**
   * Makes a callback for a task about to be asked for (AGF-005): the callback first, then the task under the id it
   * waits for, so that the task cannot end before its callback exists. `enqueue` asks for the task with that id.
   */
  withCallback(context: ExecutionContext, address: string, enqueue: (task: string) => Promise<TaskView>): Promise<TaskView>;
}

export interface SubscriptionOptions {
  repository: SubscriptionRepository;
  outbox: Pick<OutboxRepository, "get" | "following" | "list">;
  events: Events;
  tasks: Tasks;
  /** Seals the secrets with the server's key. */
  sealer: Sealer;
  /** Who may read what. Without it, only the organization's administrators are delivered anything. */
  authorization?(): Authorization | undefined;
  /** What an app's grant lets it do now (`Identity.delegation`): `null` once the grant was taken back. */
  delegation?(grant: string, user: User): Promise<Principal | null>;
  /**
   * A person's role in an organization now, `undefined` when they are no longer an active member, `null` where
   * nothing keeps memberships, which leaves the role they subscribed with. Absent: the role they subscribed with.
   */
  roleOf?(workspace: string, user: string): Promise<WorkspaceRole | undefined | null>;
  /** The modules an organization turned off: their events are not delivered (AGF-009). */
  modulesOff?(workspace: string): Promise<ReadonlySet<string>>;
  /** Whether deliveries may go to private networks (`WORKSPACE_WEBHOOKS_PRIVATE_ADDRESSES`). */
  privateNetworks?(): Promise<boolean>;
  /** How many days an organization keeps its events for readers, from 1 to 15. */
  retentionDays?(workspace: string): Promise<number>;
  /** Lets deliveries reach this machine over plain HTTP, for the tests' receiver (`WORKSPACE_TESTING`). */
  testing?: boolean;
  transport?: Transport;
  schedule?: number[];
  timeoutMs?: number;
  /** Optional cross-system traces repository for recording outbound CloudEvents webhook delivery spans (BP78, Y.1). */
  traces?: CrossSystemTracesRepository;
  now?(): number;
  random?(): number;
}

/** Whether a subscription, or a reader's narrowing, takes an event: one of its kinds, about its resource or naming it. */
export function takes(narrowing: { types: string[]; resource?: { type: string; id: string } }, event: EventEnvelope) {
  if (!narrowing.types.some((pattern) => takesType(pattern, event.type))) return false;
  const resource = narrowing.resource;
  if (!resource) return true;
  if (event.subject === resource.id && (!event.resourcetype || event.resourcetype === resource.type)) return true;
  // An event about something else that names the resource in its data: a file made in the folder names it as its parent.
  const data = event.data;
  return Boolean(data && typeof data === "object" && Object.values(data).some((value) => value === resource.id || (Array.isArray(value) && value.includes(resource.id))));
}

const aboutOf = (event: EventEnvelope) => event.subject && event.resourcetype ? { type: event.resourcetype, id: event.subject } : undefined;


export function createSubscriptions(options: SubscriptionOptions): Subscriptions {
  const { repository, outbox, events, tasks, sealer } = options;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const transport = options.transport ?? send;
  const schedule = options.schedule ?? retrySchedule;
  const timeoutMs = options.timeoutMs ?? ATTEMPT_TIMEOUT;
  const rules = async (): Promise<AddressRules> => ({ privateNetworks: await options.privateNetworks?.() ?? false, loopback: options.testing ?? false });
  /** Where a subscription sends, as `reach` says it: an address given is shown as the subscription would keep it. */
  const reachOf = async (found: { id: string; address: string }, address?: string): Promise<ConfirmedAct> => ({
    shown: { recipients: [address === undefined || address === found.address ? found.address : addressForm(address, await rules()).toString()] },
    bound: { subscription: found.id, address: found.address },
  });
  const off = async (workspace: string) => await options.modulesOff?.(workspace) ?? new Set<string>();

  events.declare("workspace", subscriptionEvents);

  // ----- Who a subscription is for, and what they may read.

  /** The owner a caller subscribes as: their app, or themselves when they administer the organization. */
  function ownerOf(context: ExecutionContext): SubscriptionOwner {
    const user = { id: context.actor.id, name: context.actor.name };
    if (context.delegation) return { kind: "app", user, app: context.delegation };
    if (administers(context.role)) return { kind: "administrator", user, ...(context.role ? { role: context.role } : {}) };
    throw new WorkspaceError("forbidden", "People subscribe through an app they gave access to their account; without one, only the organization's administrators subscribe.");
  }
  const owns = (context: ExecutionContext, record: SubscriptionRecord) => record.owner.app
    ? context.delegation?.grant === record.owner.app.grant
    : !context.delegation && context.actor.id === record.owner.user.id;
  const sees = (context: ExecutionContext, record: SubscriptionRecord) =>
    record.workspace === context.workspace && (owns(context, record) || administers(context.role));

  /** The context the owner works in now, or `undefined` when their access lapsed. */
  async function ownerContext(record: SubscriptionRecord): Promise<ExecutionContext | undefined> {
    const { owner, workspace } = record;
    const base: ExecutionContext = { workspace, actor: { id: owner.user.id, name: owner.user.name, kind: "person" }, scopes: [], channel: "automation", requestId: randomUUID() };
    if (owner.app) {
      const principal = await options.delegation?.(owner.app.grant, owner.user);
      if (!principal?.via || principal.workspace?.id !== workspace || !principal.scopes.includes("read")) return undefined;
      return { ...base, actor: { ...base.actor, kind: principal.kind }, role: principal.workspace.role, scopes: principal.scopes, delegation: principal.via };
    }
    const current = options.roleOf ? await options.roleOf(workspace, owner.user.id) : null;
    const role = current === null ? owner.role : current;
    return administers(role) ? { ...base, role, scopes: ["read", "write"] } : undefined;
  }
  const lapsed = (record: SubscriptionRecord) => record.owner.app
    ? `The access of ${record.owner.app.name} was taken back, or ${record.owner.user.name} no longer belongs to the organization.`
    : `${record.owner.user.name} no longer administers the organization.`;

  /** Whether a context may read a resource. What nothing decides access to is for the organization's administrators. */
  async function reads(context: ExecutionContext, resource: { type: string; id: string } | undefined): Promise<boolean> {
    if (!resource) return administers(context.role);
    if (resource.type === TASK_RESOURCE) {
      if (context.delegation) {
        try {
          return Boolean(await tasks.ownedTask(resource.id, context));
        } catch (error) {
          if (isWorkspaceError(error) && ["forbidden", "not_found", "not_enabled"].includes(error.code)) return false;
          throw error;
        }
      }
      const task = await tasks.get(resource.id);
      return Boolean(task && task.workspace === context.workspace && (task.actor.id === context.actor.id || administers(context.role)));
    }
    if (resource.type === SUBSCRIPTION_RESOURCE) {
      const found = await repository.get(resource.id);
      return found ? sees(context, found) : administers(context.role);
    }
    const authorization = options.authorization?.();
    if (!authorization) return administers(context.role);
    try {
      await authorization.check(context, { workspace: context.workspace, type: resource.type, id: resource.id }, "read");
      return true;
    } catch (error) {
      if (!isWorkspaceError(error)) throw error;
      return error.code === "unsupported" ? administers(context.role) : false;
    }
  }

  // ----- Views and checks.

  function viewOf(record: SubscriptionRecord): SubscriptionView {
    const { workspace: _workspace, secret: _secret, previousSecret, previousUntil, owner, ...rest } = record;
    return {
      ...rest,
      owner: { kind: owner.kind, user: { id: owner.user.id, name: owner.user.name }, ...(owner.app ? { app: { client: owner.app.client, name: owner.app.name } } : {}) },
      ...(previousSecret && previousUntil && previousUntil > now() ? { previousSecretUntil: previousUntil } : {}),
    };
  }
  async function visible(context: ExecutionContext, id: string) {
    const found = await repository.get(id);
    if (!found || !sees(context, found)) throw new WorkspaceError("not_found", "There is no such subscription of yours.");
    return found;
  }
  function checkTypes(types: string[]) {
    const declared = events.definitions().map((definition) => definition.type);
    for (const pattern of types) {
      if (pattern === "*" || declared.some((type) => takesType(pattern, type))) continue;
      throw new WorkspaceError("invalid_input", `No kind of event is called ${pattern}. Name a type the workspace declares, such as files.file.created, or all of a module's, such as files.*.`);
    }
  }
  async function checkResource(context: ExecutionContext, resource: { type: string; id: string }) {
    if (!await reads(context, resource)) throw new WorkspaceError("not_found", `There is no ${resource.type} ${resource.id} you may read.`);
  }
  const system = (workspace: string): ExecutionContext => ({ workspace, actor: { id: "system", name: "Open Workspace", kind: "system" }, scopes: [], channel: "automation", requestId: randomUUID() });

  /** Pauses an active subscription, or ends a callback, and tells its owner; inside the caller's transaction. */
  async function stop(store: SubscriptionRepository, id: string, reason: Exclude<PauseReason, "asked">, message: string) {
    const current = await store.get(id);
    if (!current || current.state !== "active") return;
    const at = now();
    if (current.kind === "callback") {
      await store.change(id, { state: "ended", updatedAt: at });
      return;
    }
    await store.change(id, { state: "paused", paused: { reason, message, at }, updatedAt: at });
    await events.publish(system(current.workspace), "workspace.subscription.paused", { id, reason, message }, { subject: id });
  }

  // ----- Sending.

  /** The secrets a delivery is signed with now: the subscription's, and during a rotation's overlap the previous one too. */
  function secretsOf(record: SubscriptionRecord, at: number) {
    return [sealer.open(record.secret), ...(record.previousSecret && (record.previousUntil ?? 0) > at ? [sealer.open(record.previousSecret)] : [])];
  }
  function webhookAgentHeaders(event: EventEnvelope, context?: ExecutionContext): Record<string, string> {
    if (context) {
      const fromContext = outboundAgentHeaders(context);
      if (Object.keys(fromContext).length) return fromContext;
    }
    if (event.actorkind === "agent") {
      return {
        "X-Open-Workspace-Acted-By": "agent",
        "X-Open-Workspace-Agent-Kind": "workspace_agent",
      };
    }
    if (event.actorkind === "service") {
      return {
        "X-Open-Workspace-Acted-By": "agent",
        "X-Open-Workspace-Agent-Kind": "service_account",
      };
    }
    if (context?.delegation) {
      return {
        "X-Open-Workspace-Acted-By": "agent",
        "X-Open-Workspace-Agent-Kind": "delegated_app",
        ...(context.actor.kind === "person" ? { "X-Open-Workspace-On-Behalf-Of": opaqueMemberRef(context.workspace, context.actor.id) } : {}),
      };
    }
    return {};
  }
  async function post(record: SubscriptionRecord, event: EventEnvelope, context?: ExecutionContext): Promise<{ answer: Answer; at: number; delivered: boolean; error?: string }> {
    const at = now();
    const deliveryTrace = createChildTraceparent({
      ...(event.traceparent ? { traceparent: event.traceparent } : {}),
      ...(context?.traceparent && !event.traceparent ? { traceparent: context.traceparent } : {}),
      correlationId: event.correlationid,
      spanSeed: `ce:${record.id}:${event.id}`,
    });
    // Keep the serialized CloudEvents JSON payload byte-for-byte identical across retry attempts (AGT-04).
    const payloadEvent: EventEnvelope = event.traceparent
      ? event
      : { ...event, traceparent: deliveryTrace.traceparent };
    const body = JSON.stringify(payloadEvent);
    const trace = createChildTraceparent({
      traceparent: payloadEvent.traceparent ?? deliveryTrace.traceparent,
      correlationId: event.correlationid,
      spanSeed: `ce:${record.id}:${event.id}:${at}`,
    });
    const headers = {
      ...signedHeaders(secretsOf(record, at), event.id, Math.floor(at / 1000), body),
      ...webhookAgentHeaders(payloadEvent, context),
      [TRACEPARENT_HEADER]: trace.traceparent,
      [CORRELATION_HEADER]: trace.correlationId,
    };
    const answer = await transport({ address: record.address, headers, body, timeoutMs, rules: await rules() });
    const delivered = answer.status !== undefined && answer.status >= 200 && answer.status < 300;
    if (options.traces && event.type !== TRACE_REFS_DRIVERS_EVENTS.spanRecorded) {
      await recordCrossSystemSpan(options.traces, undefined, context ?? system(record.workspace), {
        traceId: trace.traceId,
        spanId: trace.spanId,
        ...(trace.parentSpanId ? { parentSpanId: trace.parentSpanId } : {}),
        correlationId: trace.correlationId,
        traceparent: trace.traceparent,
        direction: "outbound",
        channel: "cloudevents",
        operationName: `cloudevents.deliver:${event.type}`,
        stageTimeClass: "outside_call",
        ...(delivered ? {} : { failureClass: "outside_error" as const }),
        status: delivered ? "ok" : "error",
        startedAt: at,
        endedAt: at + Math.max(0, answer.durationMs),
        durationMs: Math.max(0, answer.durationMs),
        sourceResourceType: SUBSCRIPTION_RESOURCE,
        sourceResourceId: record.id,
        metadata: {
          subscriptionId: record.id,
          eventId: event.id,
          eventType: event.type,
          ...(answer.status !== undefined ? { httpStatus: answer.status } : {}),
        },
        emitEvent: false,
      }).catch(() => undefined);
    }
    return { answer, at, delivered, ...(delivered ? {} : { error: answer.error ?? `The address answered ${answer.status}.` }) };
  }
  /** The pause before the next attempt: what the address asked for, within a second and a day, or the schedule's. */
  function pauseAfter(attempt: number, asked: number | undefined) {
    if (asked !== undefined) return Math.min(DAY, Math.max(1000, asked));
    return Math.round(schedule[Math.min(attempt - 1, schedule.length - 1)] * (0.9 + random() * 0.2));
  }

  async function deliver(input: { event: string; subscription: string }, { task }: TaskRun) {
    const record = await repository.get(input.subscription);
    if (!record) return { skipped: "The subscription was deleted." };
    if (record.state !== "active") return { skipped: `The subscription is ${record.state}.` };
    const event = await outbox.get(input.event);
    if (!event) return { skipped: "The event is no longer kept." };
    if ((await off(event.workspace)).has(event.module)) return { skipped: turnedOffReason(event.module) };
    const owner = await ownerContext(record);
    if (!owner) {
      await repository.atomically((store) => stop(store, record.id, "lapsed", lapsed(record)));
      return { skipped: lapsed(record) };
    }
    // Nothing is said about an event the owner may not read: not even that there was one.
    if (record.resource && !await reads(owner, record.resource)) return { skipped: "Its owner may no longer read what it is narrowed to." };
    if (!eventForActor(event, owner.actor.id, owner.actor.kind) || !await reads(owner, aboutOf(event))) return { skipped: "Its owner may not read what the event is about." };

    const { answer, at, delivered, error } = await post(record, event, owner);
    const gone = answer.status === 410;
    const last = gone || task.attempts >= task.maxAttempts;
    const wait = delivered || last ? undefined : pauseAfter(task.attempts, answer.retryAfterMs);
    await repository.atomically(async (store) => {
      await store.addDelivery({
        id: randomUUID(), subscription: record.id, workspace: record.workspace, event: event.id, type: event.type, attempt: task.attempts, at,
        outcome: delivered ? "delivered" : last ? "failed" : "retrying", ...(answer.status !== undefined ? { status: answer.status } : {}),
        ...(error ? { error } : {}), durationMs: answer.durationMs, ...(wait !== undefined ? { retryAt: at + wait } : {}),
      });
      await store.attempted(record.id, { delivered, at });
      if (record.kind === "callback" && (delivered || last)) await store.change(record.id, { state: "ended", updatedAt: at });
      else if (last && !delivered) {
        await stop(store, record.id, gone ? "gone" : "failing", gone
          ? "Its address answered 410 Gone: the receiver asked for nothing more. Change the address, or resume it once the receiver wants deliveries again."
          : `A delivery to its address failed ${task.attempts} times over the last day or so (${error}). Resume it once the address answers again, and read what it missed from its last delivered event.`);
      }
    });
    if (delivered) return { delivered: true, status: answer.status };
    // A receiver that said Gone is not asked again; the last attempt fails the task.
    if (last) throw new WorkspaceError(gone ? "not_found" : "unavailable", error!);
    throw new RetryLater(error!, wait!);
  }

  tasks.defineQueue({ name: OUTSIDE_QUEUE, concurrency: 8, timeoutMs: timeoutMs * 2, maxWaiting: 1_000_000, maxWaitingPerOrganization: 100_000, organizationShare: 4 });
  tasks.define({ kind: DELIVER, queue: OUTSIDE_QUEUE, maxAttempts: schedule.length + 1, description: "Delivers one event to one outside subscription, signed.", run: deliver });

  const eventTime = (event: EventEnvelope) => Date.parse(event.time);
  /** The subscriptions that take an event: active, made before it, its kind, its resource. */
  const takers = async (event: EventEnvelope) =>
    (await repository.active(event.workspace)).filter((record) => record.createdAt <= eventTime(event) && takes(record, event));
  events.subscribe({
    name: SUBSCRIBER, types: ["*"],
    async select(workspace) {
      // Outbox events in this dispatch already committed. Refresh the
      // candidates on the next dispatch and again before enqueuing work.
      const active = await repository.active(workspace);
      return event => active.some(record => record.createdAt <= eventTime(event) && takes(record, event));
    },
    async handle(event) {
      const context: ExecutionContext = { ...system(event.workspace), correlationId: event.correlationid, causationId: event.id, ...(event.traceparent ? { traceparent: event.traceparent } : {}) };
      for (const record of await takers(event)) {
        await tasks.enqueue(DELIVER, { event: event.id, subscription: record.id }, context, { idempotencyKey: `${event.id}:${record.id}` });
      }
    },
  });

  const page = (limit: number | undefined) => Math.min(200, Math.max(1, limit ?? 50));

  return {
    async create(context, input) {
      const owner = ownerOf(context);
      const address = await checkAddress(input.address, await rules());
      checkTypes(input.types);
      if (input.resource) await checkResource(context, input.resource);
      if (await repository.count(context.workspace, ownerKey(owner), "subscription") >= MAX_SUBSCRIPTIONS) {
        throw new WorkspaceError("precondition_failed", `${owner.app ? owner.app.name : owner.user.name} has ${MAX_SUBSCRIPTIONS} subscriptions in this organization, as many as one may have. Delete one that is no longer needed.`);
      }
      const secret = newSecret();
      const at = now();
      const record: SubscriptionRecord = {
        id: randomUUID(), workspace: context.workspace, kind: "subscription", address, types: input.types,
        ...(input.resource ? { resource: { type: input.resource.type, id: input.resource.id } } : {}), ...(input.description ? { description: input.description } : {}),
        state: "active", owner, secret: sealer.seal(secret), failures: 0, createdAt: at, updatedAt: at,
      };
      await repository.atomically(async (store) => {
        await store.add(record);
        await events.publish(context, "workspace.subscription.created", { id: record.id }, { subject: record.id });
      });
      return { ...viewOf(record), secret };
    },

    async list(context, input) {
      const owner = administers(context.role) ? undefined : context.delegation ? `grant:${context.delegation.grant}` : `person:${context.actor.id}`;
      const found = await repository.list({
        workspace: context.workspace, ...(owner ? { owner } : {}), ...(input.kind ? { kind: input.kind } : {}), ...(input.state ? { state: input.state } : {}),
        ...(input.before ? { before: input.before } : {}), limit: page(input.limit),
      });
      return found.filter((record) => sees(context, record)).map(viewOf);
    },

    get: async (context, id) => viewOf(await visible(context, id)),

    async reach(context, id, address) {
      return reachOf(await visible(context, id), address);
    },

    async update(context, input) {
      const found = await visible(context, input.id);
      // Confirmed for where its deliveries go, it changes that subscription as it was then, or nothing (issue #479).
      holdToConfirmed(context, await reachOf(found, input.address));
      if (found.kind === "callback") throw new WorkspaceError("conflict", "A callback is not changed: it ends with its one delivery. Delete it, or rotate its secret.");
      const at = now();
      const patch: SubscriptionPatch = { updatedAt: at };
      const fields: string[] = [];
      if (input.address !== undefined && input.address !== found.address) { patch.address = await checkAddress(input.address, await rules()); fields.push("address"); }
      if (input.types) { checkTypes(input.types); patch.types = input.types; fields.push("types"); }
      if (input.resource !== undefined) {
        if (input.resource) await checkResource(context, input.resource);
        patch.resource = input.resource && { type: input.resource.type, id: input.resource.id };
        fields.push("resource");
      }
      if (input.description !== undefined) { patch.description = input.description || null; fields.push("description"); }
      if (input.state && input.state !== found.state) {
        if (input.state === "active") {
          if (!await ownerContext(found)) throw new WorkspaceError("forbidden", `It cannot be resumed: ${lapsed(found)}`);
          Object.assign(patch, { state: "active", paused: null, failures: 0 });
        } else Object.assign(patch, { state: "paused", paused: { reason: "asked", message: `Paused by ${context.actor.name}.`, at } });
        fields.push("state");
      }
      if (!fields.length) return viewOf(found);
      const after = await repository.atomically(async (store) => {
        const changed = await store.change(found.id, patch);
        await events.publish(context, "workspace.subscription.changed", { id: found.id, fields }, { subject: found.id });
        return changed;
      });
      return viewOf(after!);
    },

    async remove(context, id) {
      const found = await visible(context, id);
      await repository.atomically(async (store) => {
        await store.remove(id);
        if (found.kind === "subscription") await events.publish(context, "workspace.subscription.deleted", { id }, { subject: id });
      });
      return { id, deleted: true };
    },

    async rotate(context, id) {
      const found = await visible(context, id);
      const secret = newSecret();
      const at = now();
      const after = await repository.atomically(async (store) => {
        const changed = await store.change(id, { secret: sealer.seal(secret), previousSecret: found.secret, previousUntil: at + ROTATION_OVERLAP, updatedAt: at });
        if (found.kind === "subscription") await events.publish(context, "workspace.subscription.changed", { id, fields: ["secret"] }, { subject: id });
        return changed;
      });
      return { ...viewOf(after!), secret };
    },

    async test(context, id) {
      const found = await visible(context, id);
      // Confirmed for its address, the test goes there or nowhere: an address changed since asks again (issue #479).
      holdToConfirmed(context, await reachOf(found));
      const at = now();
      const event: EventEnvelope = {
        specversion: "1.0", id: randomUUID(), source: `/workspaces/${found.workspace}/modules/workspace`, type: TEST_EVENT, subject: found.id,
        time: new Date(at).toISOString(), datacontenttype: "application/json", data: { subscription: found.id }, typeversion: 1,
        workspace: found.workspace, module: "workspace", resourcetype: SUBSCRIPTION_RESOURCE, actorid: context.actor.id, actorkind: context.actor.kind,
        requestid: context.requestId, correlationid: context.correlationId ?? context.requestId, causationid: context.causationId ?? context.requestId,
      };
      const { answer, delivered, error } = await post(found, event, context);
      await repository.addDelivery({
        id: randomUUID(), subscription: found.id, workspace: found.workspace, event: event.id, type: event.type, attempt: 1, at: now(),
        outcome: delivered ? "delivered" : "failed", ...(answer.status !== undefined ? { status: answer.status } : {}), ...(error ? { error } : {}),
        durationMs: answer.durationMs, test: true,
      });
      return { delivered, ...(answer.status !== undefined ? { status: answer.status } : {}), ...(error ? { error } : {}), durationMs: answer.durationMs, event: event.id };
    },

    async deliveries(context, input) {
      await visible(context, input.subscription);
      return (await repository.deliveries({ subscription: input.subscription, ...(input.before ? { before: input.before } : {}), limit: page(input.limit) }))
        .map(({ workspace: _workspace, ...delivery }) => delivery);
    },

    async read(context, input) {
      const limit = page(input.limit);
      const days = Math.min(RETENTION_DAYS.most, Math.max(1, await options.retentionDays?.(context.workspace) ?? RETENTION_DAYS.default));
      const since = now() - days * DAY;
      let narrowing: { types: string[]; resource?: { type: string; id: string } } = { types: input.types ?? ["*"] };
      // A subscription's kinds and resource, and the kinds asked for besides, when there are both.
      let besides: string[] | undefined;
      if (input.subscription) {
        const found = await visible(context, input.subscription);
        narrowing = { types: found.types, ...(found.resource ? { resource: found.resource } : {}) };
        besides = input.types;
      }
      if (input.after) {
        const from = await outbox.get(input.after);
        if (!from || from.workspace !== context.workspace) {
          throw new WorkspaceError("precondition_failed", "The cursor names no event this organization keeps. Read again without after, from the start of what is kept.");
        }
        if (eventTime(from) < since) {
          throw new WorkspaceError("precondition_failed", `The cursor is older than the ${days} days this organization keeps events for. Read again without after, from the start of what is kept.`);
        }
      }
      // A resource the reader may no longer read narrows to nothing; the cursor still moves on.
      const allowed = !narrowing.resource || await reads(context, narrowing.resource);
      const turnedOff = await off(context.workspace);
      const found: EventEnvelope[] = [];
      let cursor = input.after;
      let more = false;
      let scanned = 0;
      const [onlyType] = narrowing.types;
      const exactType = narrowing.types.length === 1 && !onlyType.includes("*") ? onlyType : undefined;
      let batchSize = input.newestFirst ? limit : 200;
      reading: for (;;) {
        const batch = input.newestFirst
          ? await outbox.list({ workspace: context.workspace, type: exactType, before: cursor, since, limit: batchSize, reader: context.actor })
          : await outbox.following({ workspace: context.workspace, after: cursor, since, limit: 200 });
        for (const [index, event] of batch.entries()) {
          cursor = event.id;
          scanned++;
          const wanted = allowed && takes(narrowing, event) && (!besides || besides.some((pattern) => takesType(pattern, event.type)));
          if (wanted && !turnedOff.has(event.module) && eventForActor(event, context.actor.id, context.actor.kind) && await reads(context, aboutOf(event))) found.push(event);
          if (found.length >= limit) { more = index < batch.length - 1 || batch.length === batchSize; break reading; }
        }
        if (batch.length < batchSize) break;
        if (input.newestFirst) batchSize = Math.min(200, batchSize * 2);
        // A reader is answered in good time: what is left is read with the cursor.
        if (scanned >= 2000) { more = true; break; }
      }
      return { events: found, ...(cursor ? { cursor } : {}), more };
    },

    async withCallback(context, address, enqueue) {
      const owner = ownerOf(context);
      const checked = await checkAddress(address, await rules());
      const task = randomUUID();
      const secret = newSecret();
      const at = now();
      const record: SubscriptionRecord = {
        id: randomUUID(), workspace: context.workspace, kind: "callback", address: checked, types: [...taskEnded], resource: { type: TASK_RESOURCE, id: task },
        state: "active", owner, secret: sealer.seal(secret), failures: 0, createdAt: at, updatedAt: at,
      };
      await repository.add(record);
      let asked: TaskView;
      try {
        asked = await enqueue(task);
      } catch (error) {
        await repository.remove(record.id);
        throw error;
      }
      if (asked.id === task) return { ...asked, callback: { subscription: record.id, secret } };
      // The same call, asked again under its idempotency key, is answered with the task asked for first and its callback.
      await repository.remove(record.id);
      const first = await repository.byResource(context.workspace, "callback", { type: TASK_RESOURCE, id: asked.id });
      return { ...asked, ...(first ? { callback: { subscription: first.id } } : {}) };
    },
  };
}
