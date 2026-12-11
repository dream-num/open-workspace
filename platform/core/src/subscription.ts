import type { CapabilityDefinition, JsonSchema } from "./capability.ts";
import type { EventDefinition, EventEnvelope } from "./event.ts";

/*
 * Outside subscriptions (X1; AGF-004, AGF-005, decision 0028). An app with a grant, or an organization's
 * administrator, subscribes an address to kinds of event, narrowed by a resource. Each event is delivered to it as
 * an HTTP request in the CloudEvents envelope the outbox keeps, in structured mode, signed by the Standard Webhooks
 * scheme with a secret of the subscription's own. A capability that runs as a task, called with a `callback`
 * address, gets one such delivery when its task ends: a subscription of the kind `callback`, made for that task.
 *
 * The capabilities are the host's, like a person's tasks (`workspace.task.*`): served over HTTP, MCP, the command
 * line and flows. What the subscriber reads is the envelope it would have been delivered, from a cursor.
 */

/** The headers of a delivery, as the Standard Webhooks specification names them. */
export const webhookHeaders = { id: "webhook-id", timestamp: "webhook-timestamp", signature: "webhook-signature" } as const;
/** A delivery's body: one event in the CloudEvents envelope, structured mode. */
export const CLOUDEVENTS_JSON = "application/cloudevents+json; charset=utf-8";
/** A subscription's secret starts with this, then 32 random bytes in base64, as Standard Webhooks writes secrets. */
export const SECRET_PREFIX = "whsec_";
/** The type of the event a test delivery carries. It is sent to that one subscription only, and never kept in the outbox. */
export const TEST_EVENT = "workspace.subscription.tested";
/** The events a callback waits for: its task's end, whichever way it ended. */
export const taskEnded = ["workspace.task.completed", "workspace.task.failed", "workspace.task.cancelled"] as const;
/** What a subscription may be narrowed to, and what a callback is narrowed to: the task it waits for. */
export const TASK_RESOURCE = "workspace.task";
export const SUBSCRIPTION_RESOURCE = "workspace.subscription";

export type SubscriptionKind = "subscription" | "callback";
/** `active` delivers; `paused` delivers nothing until its owner resumes it; `ended` is a callback that has had its delivery. */
export type SubscriptionState = "active" | "paused" | "ended";
/**
 * Why a subscription was paused: its deliveries kept failing for the whole of their attempts, its address answered
 * 410 Gone, the access of whoever owns it lapsed (a grant taken back, a person who left or no longer administers),
 * or someone paused it.
 */
export type PauseReason = "failing" | "gone" | "lapsed" | "asked";

/** A kind of event, a module's every kind (`files.*`), or every kind (`*`). */
export const EVENT_PATTERN = "^(\\*|[a-z][a-z0-9]*(\\.[a-z][a-z0-9]*)*\\.\\*|[a-z][a-z0-9]*(\\.[a-z][a-z0-9]*){2,})$";

/** Whether a pattern of a subscription takes an event's type. */
export const takesType = (pattern: string, type: string) =>
  pattern === "*" || pattern === type || (pattern.endsWith(".*") && type.startsWith(pattern.slice(0, -1)));

export interface SubscriptionView {
  id: string;
  kind: SubscriptionKind;
  /** Where deliveries go. */
  address: string;
  /** The kinds of event it wants, as patterns. */
  types: string[];
  /**
   * Narrows it to events about this resource or that name it in their data: a folder's new files name the folder
   * as their parent, say. A callback's is its task.
   */
  resource?: { type: string; id: string };
  description?: string;
  state: SubscriptionState;
  paused?: { reason: PauseReason; message: string; at: number };
  /** Whose it is: an app, acting for the person who gave it access, or an administrator of the organization. */
  owner: { kind: "app" | "administrator"; user: { id: string; name: string }; app?: { client: string; name: string } };
  /** Attempts that failed since the last delivery that went through. */
  failures: number;
  deliveredAt?: number;
  failedAt?: number;
  /** After a rotation: until when deliveries are signed with the previous secret as well. */
  previousSecretUntil?: number;
  createdAt: number;
  updatedAt: number;
}

/** What creating a subscription, or rotating its secret, answers: the secret, shown this once. */
export type SubscriptionWithSecret = SubscriptionView & { secret: string };

/** One attempt to deliver an event, as the subscription's log keeps it. */
export interface DeliveryView {
  id: string;
  subscription: string;
  /** The event's id, which is also the delivery's `webhook-id` on every attempt. */
  event: string;
  type: string;
  attempt: number;
  at: number;
  /** `retrying`: it failed and is tried again at `retryAt`; `failed`: it failed and is not tried again. */
  outcome: "delivered" | "retrying" | "failed";
  /** The HTTP status the address answered with, when it answered. */
  status?: number;
  /** Why it failed, in words: never what the address answered in its body. */
  error?: string;
  durationMs: number;
  retryAt?: number;
  /** A test delivery, asked for with `workspace.subscription.test`. */
  test?: boolean;
}

/** A page in the requested event order, with the cursor to continue in that order. */
export interface EventPage {
  events: EventEnvelope[];
  /** The last event read, whether or not it was given: pass it as `after` to read on. Absent when nothing was read. */
  cursor?: string;
  /** Whether there may be more to read now: read on from `cursor` until it is false. */
  more: boolean;
}

/** What a task that was called with a `callback` answers besides itself: the callback, and its secret, once. */
export interface CallbackAnswer {
  subscription: string;
  /** Shown when the callback is made; a call answered again under the same idempotency key does not show it again. */
  secret?: string;
}

const resourceSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["type", "id"],
  description: "A resource, such as a folder ({ type: \"drive.file\", id }): only events about it, or that name it in their data, such as the files made in that folder.",
  properties: { type: { type: "string", pattern: "^[a-z][a-z0-9]*\\.[a-z][a-z0-9]*$" }, id: { type: "string", minLength: 1, maxLength: 200 } },
};
const typesSchema: JsonSchema = {
  type: "array", minItems: 1, maxItems: 50, uniqueItems: true, items: { type: "string", pattern: EVENT_PATTERN, examples: ["workspace.subscription.changed"] },
  description: "The kinds of event to deliver: a type (files.file.created), all of a module's (files.*), or every kind (*). Each must be a kind the workspace declares.",
};
const address: JsonSchema = {
  type: "string", minLength: 8, maxLength: 2000, examples: ["https://hooks.example.test/workspace"],
  description: "Where deliveries go: an https address the workspace server can reach on the public internet, or on a private network where the deployment allows it.",
};
const id = { type: "string", minLength: 1, maxLength: 100 } as const;
const limit = { type: "integer", minimum: 1, maximum: 200 } as const;
const states = ["active", "paused", "ended"];

export const subscriptionSchema: JsonSchema = {
  type: "object", required: ["id", "kind", "address", "types", "state", "owner", "failures", "createdAt", "updatedAt"],
  properties: {
    id: { type: "string" }, kind: { enum: ["subscription", "callback"] }, address: { type: "string" }, types: { type: "array", items: { type: "string" } },
    resource: { type: "object", required: ["type", "id"], properties: { type: { type: "string" }, id: { type: "string" } } },
    description: { type: "string" }, state: { enum: states },
    paused: {
      type: "object", required: ["reason", "message", "at"],
      properties: { reason: { enum: ["failing", "gone", "lapsed", "asked"] }, message: { type: "string" }, at: { type: "number" } },
    },
    owner: {
      type: "object", required: ["kind", "user"],
      properties: {
        kind: { enum: ["app", "administrator"] },
        user: { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } } },
        app: { type: "object", required: ["client", "name"], properties: { client: { type: "string" }, name: { type: "string" } } },
      },
    },
    failures: { type: "integer", description: "Attempts that failed since the last delivery that went through." },
    deliveredAt: { type: "number" }, failedAt: { type: "number" },
    previousSecretUntil: { type: "number", description: "After a rotation: until when deliveries carry a signature with the previous secret as well." },
    createdAt: { type: "number" }, updatedAt: { type: "number" },
  },
};
const withSecret: JsonSchema = {
  ...subscriptionSchema, required: [...subscriptionSchema.required as string[], "secret"],
  properties: {
    ...subscriptionSchema.properties as Record<string, JsonSchema>,
    secret: { type: "string", description: "The secret deliveries are signed with (whsec_…). Shown this once: keep it where the receiver can read it." },
  },
};
export const deliverySchema: JsonSchema = {
  type: "object", required: ["id", "subscription", "event", "type", "attempt", "at", "outcome", "durationMs"],
  properties: {
    id: { type: "string" }, subscription: { type: "string" }, event: { type: "string", description: "The event's id, sent as webhook-id on every attempt." },
    type: { type: "string" }, attempt: { type: "integer" }, at: { type: "number" }, outcome: { enum: ["delivered", "retrying", "failed"] },
    status: { type: "integer" }, error: { type: "string" }, durationMs: { type: "number" }, retryAt: { type: "number" }, test: { type: "boolean" },
  },
};
export const envelopeSchema: JsonSchema = {
  type: "object", required: ["specversion", "id", "source", "type", "time", "data", "workspace", "module", "actorid", "correlationid"],
  description: "An event in the CloudEvents 1.0 envelope, as a delivery carries it.",
  properties: {
    specversion: { type: "string" }, id: { type: "string" }, source: { type: "string" }, type: { type: "string" }, subject: { type: "string" },
    time: { type: "string" }, datacontenttype: { type: "string" }, data: {}, typeversion: { type: "integer" }, workspace: { type: "string" },
    module: { type: "string" }, resourcetype: { type: "string" }, audience: { const: "actor" }, actorid: { type: "string" }, actorkind: { type: "string" },
    requestid: { type: "string" }, correlationid: { type: "string" }, causationid: { type: "string" },
  },
};

/** The input a capability that runs as a task takes besides its own, added to its schema when it is registered. */
export const callbackSchema: JsonSchema = {
  type: "string", minLength: 8, maxLength: 2000, examples: ["https://hooks.example.test/workspace"],
  description: "An https address to send one signed delivery to when the task ends: workspace.task.completed, failed or cancelled, signed like a subscription's deliveries. The answer carries the callback and the secret it is signed with, once.",
};

const common = { version: 1, module: "workspace", channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false } as const;
const query = { ...common, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
const command = { ...common, kind: "command", requires: { scopes: ["write"] } } as const;
const byId = { type: "object", additionalProperties: false, required: ["id"], properties: { id } } as const;

export const subscriptionCapabilities = {
  create: {
    ...command, id: "workspace.subscription.create", oneTimeResult: true, effect: "external", idempotent: false, openWorld: true,
    acts: [{ act: "create", resource: "workspace.subscription", reaches: ["outside"], undo: "workspace.subscription.delete" }],
    description: "Subscribes an address to kinds of event, optionally only those about one resource, such as the files made in a folder. Each event is POSTed to the address in the CloudEvents envelope, signed by Standard Webhooks (webhook-id, webhook-timestamp, webhook-signature), at least once, as long as the subscriber may read what it is about. Apps subscribe for the person who gave them access; otherwise only the organization's administrators subscribe. Answers the subscription with its secret, shown this once.",
    input: {
      type: "object", additionalProperties: false, required: ["address", "types"],
      properties: { address, types: typesSchema, resource: resourceSchema, description: { type: "string", maxLength: 200, description: "What it is for, for whoever reads the list." } },
    },
    output: withSecret,
  },
  list: {
    ...query, id: "workspace.subscription.list", acts: [{ act: "read", resource: "workspace.subscription" }],
    description: "The subscriptions the caller may see, newest first: an app's own, or every one of the organization for its administrators, each with where it stands. Callbacks are subscriptions of the kind callback. The response is an array. Omit before on the first call, then use the last subscription's id as before.",
    input: {
      type: "object", additionalProperties: false,
      properties: { kind: { enum: ["subscription", "callback"] }, state: { enum: states }, before: { ...id, description: "The last subscription of the page before." }, limit },
      examples: [{ limit: 2 }, { limit: 2, before: "subscription-2" }],
    },
    output: { type: "array", items: subscriptionSchema },
  },
  get: {
    ...query, id: "workspace.subscription.get", acts: [{ act: "read", resource: "workspace.subscription" }],
    description: "One subscription: its address, its kinds of event and resource, whether it is active or paused and why, and how its last deliveries went.",
    input: byId, output: subscriptionSchema,
  },
  update: {
    ...command, id: "workspace.subscription.update", effect: "external", idempotent: true, openWorld: true,
    acts: [{ act: "edit", resource: "workspace.subscription", reaches: ["outside"] }],
    description: "Changes a subscription's address, kinds of event, resource or description, or pauses and resumes it. Resuming one that was paused delivers what happens from then on; read what it missed with workspace.event.list from its last delivered event.",
    input: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: {
        id, address, types: typesSchema, resource: { anyOf: [resourceSchema, { type: "null" }] },
        description: { anyOf: [{ type: "string", maxLength: 200 }, { type: "null" }] }, state: { enum: ["active", "paused"] },
      },
    },
    output: subscriptionSchema,
  },
  delete: {
    ...command, id: "workspace.subscription.delete", effect: "destructive", idempotent: true,
    acts: [{ act: "delete", resource: "workspace.subscription" }],
    description: "Deletes a subscription and its log of deliveries. What it had not been delivered yet is not sent.",
    input: byId,
    output: { type: "object", required: ["id", "deleted"], properties: { id: { type: "string" }, deleted: { type: "boolean" } } },
  },
  rotate: {
    ...command, id: "workspace.subscription.rotate", oneTimeResult: true, effect: "write", idempotent: false,
    acts: [{ act: "rotate", resource: "workspace.subscription" }],
    description: "Gives a subscription a new secret and answers it, this once. For a day afterwards deliveries carry a signature with the previous secret as well, so the receiver can change over.",
    input: byId, output: withSecret,
  },
  test: {
    ...command, id: "workspace.subscription.test", effect: "external", idempotent: false, execution: "task", openWorld: true,
    acts: [{ act: "test_connection", resource: "workspace.subscription", reaches: ["outside"] }],
    description: `Sends one test delivery to a subscription's address, signed like the others, with an event of the type ${TEST_EVENT} that no other subscriber receives. Runs as a task: its output says whether the address took it, with the HTTP status. The log of deliveries keeps it too.`,
    input: byId,
    output: {
      type: "object", required: ["delivered", "durationMs", "event"],
      properties: { delivered: { type: "boolean" }, status: { type: "integer" }, error: { type: "string" }, durationMs: { type: "number" }, event: { type: "string" } },
    },
  },
  deliveries: {
    ...query, id: "workspace.delivery.list", acts: [{ act: "read", resource: "workspace.delivery" }],
    description: "A subscription's log of delivery attempts, newest first: which event, which attempt, when, the HTTP status, how long it took, and when it is tried again. Kept for 30 days. The response is an array. Omit before on the first call, then use the last attempt's id as before.",
    input: {
      type: "object", additionalProperties: false, required: ["subscription"],
      properties: { subscription: id, before: { ...id, description: "The last attempt of the page before." }, limit },
      examples: [{ subscription: "subscription-1", limit: 2 }, { subscription: "subscription-1", limit: 2, before: "delivery-2" }],
    },
    output: { type: "array", items: deliverySchema },
  },
  events: {
    ...query, id: "workspace.event.list", acts: [{ act: "read", resource: "workspace.event" }],
    description: "Reads the organization's events from a cursor, oldest first by default or newest first when requested, as the caller may read them: after the event named, or from the start of what the organization keeps (7 days unless its administrators set otherwise, at most 15). Narrow it to a subscription's kinds and resource, or to kinds of event. When more is true, keep the order and filters and send the response's cursor as after, even if events is empty. An expired cursor returns precondition_failed. Omit after to read again from the beginning of retained events.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        after: { ...id, description: "The id of the last event the caller has: the page starts after it." },
        subscription: { ...id, description: "Only the events this subscription takes." },
        types: typesSchema, limit, newestFirst: { type: "boolean", description: "Start with the newest events. Keep the same order when continuing with after." },
      },
      examples: [{ limit: 1 }, { limit: 1, after: "event-1" }],
    },
    output: {
      type: "object", required: ["events", "more"],
      properties: { events: { type: "array", items: envelopeSchema }, cursor: { type: "string" }, more: { type: "boolean" } },
      examples: [{
        events: [{
          specversion: "1.0", id: "event-1", source: "/workspaces/workspace-1/modules/workspace", type: "workspace.subscription.changed",
          subject: "subscription-1", time: "2026-01-01T00:00:00.000Z", datacontenttype: "application/json", typeversion: 1,
          data: { id: "subscription-1", fields: ["description"] }, workspace: "workspace-1", module: "workspace", resourcetype: SUBSCRIPTION_RESOURCE,
          actorid: "user-1", actorkind: "person", requestid: "request-1", correlationid: "request-1", causationid: "request-1",
        }],
        cursor: "event-1", more: true,
      }, { events: [], cursor: "event-2", more: false }],
    },
  },
} as const satisfies Record<string, CapabilityDefinition>;

const subscriptionEvent = (verb: string, description: string, properties: Record<string, JsonSchema> = {}): EventDefinition => ({
  type: `workspace.subscription.${verb}`, version: 1, description, resource: SUBSCRIPTION_RESOURCE,
  data: { type: "object", required: ["id", ...Object.keys(properties)], properties: { id: { type: "string" }, ...properties } },
});

/** What happens to subscriptions. Their owner, and the organization's administrators, may read them. */
export const subscriptionEvents: EventDefinition[] = [
  subscriptionEvent("created", "A subscription was made: an address now receives the kinds of event it names."),
  subscriptionEvent("changed", "A subscription was changed, paused, resumed or given a new secret. `fields` names what changed.", { fields: { type: "array", items: { type: "string" } } }),
  subscriptionEvent("deleted", "A subscription was deleted, with its log: its address receives nothing more."),
  subscriptionEvent("paused", "A subscription stopped delivering: its deliveries kept failing, its address answered 410 Gone, or the access of whoever owns it lapsed. It delivers again once resumed.", {
    reason: { enum: ["failing", "gone", "lapsed"] }, message: { type: "string" },
  }),
];
