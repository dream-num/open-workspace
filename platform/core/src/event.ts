import type { JsonSchema } from "./capability.ts";

/** Physical retention of dispatched events, separate from the outside subscription replay window. */
export const EVENT_STORAGE_DAYS = { default: 90, options: [30, 90, 180, 365] } as const;
export type EventStorageDays = typeof EVENT_STORAGE_DAYS.options[number];

/*
 * Events: what a module tells the rest of the workspace has happened (architecture.md, section 16). A module
 * declares the kinds of event it publishes in its manifest, beside its capabilities and settings, so that the
 * starters of flows, subscriptions and the catalog know them before any is published (EVT-05). Publishing them
 * through an outbox, in the transaction of the change, and delivering them are work package W7's; until then a
 * declaration is checked when the server starts and listed by `workspace.module.list`, and nothing is published.
 */

/** The kind of an event, as a module declares it. */
export interface EventDefinition {
  /**
   * `<module>.<noun>.<verb in the past>` in lower case, such as `drive.file.created`. The module's id comes first.
   * Stable: a new meaning gets a new type or a new version.
   */
  type: string;
  /** Raised when `data` changes in a way an existing subscriber would notice. */
  version: number;
  /** What happened, written for a person choosing a starter and for a model. */
  description: string;
  /** The type of resource the event is about, such as `drive.file`, when it is about one. */
  resource?: string;
  /** Flow starters, waits and agent judgments must recheck read access to this subject as their runner. */
  flowSubjectRead?: true;
  /** Restricts delivery, replay and administrator event reports to the person who made the change. Pair with a private Flow subject. */
  audience?: "actor";
  /** For private inboxes keyed by user id, narrow live candidates before the normal resource read check. */
  liveRecipient?: "subject";
  /** Personal secretaries may follow the named recipients. Read the subject through this product query with the employee's current permissions. */
  attention?: { people: string[]; read: { capability: string; argument: string; /** Current recipient fields in the query result, when membership can change. */ people?: string[] } };
  /**
   * The JSON Schema of the event's data. An event refers to what changed instead of carrying it: ids, a version,
   * the names of the fields that changed. Whoever needs the content reads it with their own permission.
   */
  data: JsonSchema & { type: "object" };
}

/** The form of an event's type: the same as a capability's id (plus spec-defined admin.featureSuites.updated, copilot.feedbackRequest.started/ended, calendar.externalAccount.synced, authorization.decisionRights.updated/deleted, automation.trace.spanRecorded, automation.externalRef.observed, automation.driver.handoverCompleted, and projects.policy.inForce, projects.agentDecision.*, and projects.outcome.stepRecorded/stepWithdrawn). */
export const EVENT_TYPE = /^(?:admin\.featureSuites\.updated|copilot\.feedbackRequest\.(?:started|ended)|calendar\.externalAccount\.synced|authorization\.decisionRights\.(?:updated|deleted)|automation\.(?:trace\.spanRecorded|externalRef\.observed|driver\.handoverCompleted)|projects\.(?:policy\.inForce|agentDecision\.(?:proposed|decided|reopened)|outcome\.(?:stepRecorded|stepWithdrawn))|[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*){2,})$/;

/**
 * An event as it is published: the attributes of CloudEvents 1.0 and, as CloudEvents extensions (lower-case
 * letters and digits), where it happened, who caused it and what chain of work it belongs to. Delivery is at least
 * once, so a subscriber deduplicates by `id`.
 */
export interface EventEnvelope<Data = unknown> {
  specversion: "1.0";
  /** Unique for each event; the key a subscriber deduplicates by. */
  id: string;
  /** `/workspaces/<workspace>/modules/<module>`. */
  source: string;
  /** The definition's `type`. */
  type: string;
  /** The id of the resource the event is about, when it is about one. */
  subject?: string;
  /** When the change was committed, as RFC 3339. */
  time: string;
  datacontenttype: "application/json";
  data: Data;
  /** The definition's `version`. */
  typeversion: number;
  workspace: string;
  module: string;
  /** The definition's `resource`. */
  resourcetype?: string;
  /** Recorded at publication and kept on replay. */
  audience?: "actor";
  /** Who caused it, and as what: a person, a program, or the workspace itself. */
  actorid: string;
  actorkind: string;
  /** The request whose work committed it. */
  requestid: string;
  /** The chain it belongs to: the run of a flow, or else the first request. Starters ignore their own chain (EVT-06). */
  correlationid: string;
  /** The event or request that caused it directly. */
  causationid?: string;
  /** W3C Trace Context distributed-tracing extension attribute (`00-<32hex>-<16hex>-<2hex>`, BP78 Y.1). */
  traceparent?: string;
}

/** Personal event metadata follows the same audience through subscriptions, event reports and browser replay. */
export function eventForActor(event: EventEnvelope, id: string, kind = "person"): boolean {
  return event.audience !== "actor" || (event.actorkind === "person" && kind === "person" && event.actorid === id);
}
