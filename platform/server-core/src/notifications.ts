import type { ExecutionContext } from "@open-workspace/core/context";
import type { LocaleTag } from "@open-workspace/core/localization";
import type { CommentNotificationLevel, EditNotificationLevel, NotificationRequest } from "@open-workspace/core/notification";
import { token } from "./module.ts";

/*
 * Telling people (K3). A module that has something to tell someone names this port under `optional` and hands it what
 * happened: a message id of its own catalog with typed parameters, the recipients, and a key that is the same however
 * often it asks. The notifications module keeps it, shows it in each recipient's list in their language and time zone,
 * and sends it to their phones. A module that only publishes events is listened to instead where the notifications
 * module knows the event (`<module>.mention.created`, PEO-006); the port is for everything else.
 *
 * Called inside a repository's `atomically`, a notification is kept with that change or not at all, as an event is:
 * nothing here reads another module's store.
 */
export type HandoverCheck = (workspace: string, resource: { type: string; id: string }, delegate: string) => Promise<boolean>;

export interface Notifications {
  /** The owner of a decision kind may require more than read access to take it over. */
  registerHandoverCheck?(kind: string, check: HandoverCheck): void;
  /** Whether this workspace can receive notifications from the installed provider. */
  available?(workspace: string): Promise<boolean>;
  /**
   * The texts a module's notifications are rendered from, by language: ICU messages under ids in the module's
   * namespace, English (`en-US`) complete and the other languages beside it. Called once, while the module starts.
   */
  catalog(module: string, messages: Record<LocaleTag, Record<string, string>>): void;
  /**
   * Tells each recipient once per `key`. Answers the people a notification was kept for now: not those told under
   * this key before, and not those who turned the app's notifications off.
   */
  notify(context: ExecutionContext, request: NotificationRequest): Promise<{ told: string[] }>;
  /** Takes back what was told under `key` and not read yet, as when a message is removed: gone from the lists, nothing more sent. */
  withdraw(context: ExecutionContext, key: string): Promise<void>;
  /** Records a K.3 priority reaction signal (for example, an ignored/expired pending change) so personal attention priority adapts over time. */
  recordAttentionReaction?(workspace: string, userId: string, kind: string, reaction: "ignore" | "snooze" | "quick_act"): Promise<void>;
  /** Lists user IDs subscribed to all comments or all edits on a specific workspace resource. */
  resourceSubscribers?(workspace: string, resource: { type: string; id: string }, kind: "comments" | "edits"): Promise<string[]>;
  /** Reads a user's effective comment and edit notification levels for a specific resource. */
  resourceSubscription?(workspace: string, user: string, resource: { type: string; id: string }): Promise<{ comments: CommentNotificationLevel; edits: EditNotificationLevel }>;
}

/** The notifications module provides it. */
export const NOTIFICATIONS = token<Notifications>("workspace.notifications", "telling people, in their list and on their phones");

/**
 * How long the organization holds a mention before its person is told (MN1, decision 0094). The notifications module
 * keeps the delay and answers it here, 0 where it tells at once or is off, for a module that has marks of its own for
 * a mention and holds them back until `notifications.mention.told` says the person was told, as Chat does.
 */
export interface MentionDelay {
  seconds(workspace: string): Promise<number>;
}
export const MENTION_DELAY = token<MentionDelay>("workspace.mention-delay", "how long a mention is held before its person is told");

/**
 * Whether a mention's own alert tells its person anything when its delay ends (MN1). A module that asks for an alert
 * apart from its mention events, as Chat does, answers by that person's own choices in the place as they are then:
 * one who muted it, chose to be told of nothing there or paused notifications is told nothing, and the module only
 * raises its own marks. The notifications module asks on the server when the delay ends, so that what a person chose
 * is carried by no event others may read. A place the provider does not know about tells, as asked.
 */
export interface MentionAlerts {
  /** Reconcile delivered alerts with the person's actual read positions, including replies in separate threads. */
  readMessages?(workspace: string, person: string, conversation: string, messages: string[]): Promise<string[]>;
  tells(workspace: string, person: string, place: { resource: { type: string; id: string }; anchor?: { kind: string; id: string } }): Promise<boolean>;
}
export const MENTION_ALERTS = token<MentionAlerts>("workspace.mention-alerts", "whether a mention's own alert tells its person anything, by their own choices", "on-use");

/** Aggregate K.9 attention measures returned for release rollout guardrails (Part K.9 + M.5). */
export interface AttentionGuardrailSummary {
  p0PerPersonPerDay: number;
  discardRate: number;
  avgTimeToDecisionMs: number | null;
  cardConfirmRate: number | null;
  escalationRate: number;
  detailOpenRate: number | null;
  sampleCount: number;
}

/**
 * Cross-module port exposing strictly aggregate K.9 attention metrics (never per-person, L.6;
 * respects S.1 minimum group size) so M.5 release guardrails can inspect live attention health.
 */
export interface AttentionMetricsPort {
  guardrailSummary(input: {
    workspace: string;
    from: number;
    to: number;
    departmentIds?: readonly string[];
  }): Promise<AttentionGuardrailSummary | undefined>;
}

export const ATTENTION_METRICS_PORT = token<AttentionMetricsPort>(
  "workspace.attention-metrics",
  "aggregate K.9 attention metrics summary (P0/person/day and discard rate) for M.5 release guardrails",
);
