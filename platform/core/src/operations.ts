import type { AccessExplanation, Role, SettingInEffect } from "./access.ts";
import type { CapabilityDefinition, JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * Operations the customer's IT runs alone (EN3; ENT-041 to ENT-045, decision 0045). What the page, the server and the
 * command line share about them:
 *
 * - The journal kept outside the machine (ENT-042): every revocation, and the audit record of the call that made it,
 *   as numbered entries each signed with a key kept with the deployment's secrets and chained to the one before, so
 *   that a missing number, a changed entry or a reordered one shows.
 * - A restore (ENT-043, ENT-044): what it did, which entries of the journal it applied again and which it passed over,
 *   and whether the restored server is still held. Held, nobody but the deployment's administrators signs in, nothing
 *   is changed and nothing is delivered until one of them releases it.
 * - Why someone can or cannot (ENT-045): for a person and a file, each of the four things people ask about, allowed or
 *   not, with every reason.
 */

/** The form of the journal's entries; raised when an entry's fields change in a way a reader would notice. */
export const JOURNAL_VERSION = 1;

/** An event as the journal keeps it: enough to apply the revocation again, nothing of any file's content. */
export interface JournalEvent {
  id: string;
  type: string;
  subject?: string;
  /** When the change was committed, as RFC 3339. */
  time: string;
  actor: string;
  request: string;
  data: Record<string, unknown>;
}

/** One entry of the journal. */
export interface JournalEntry {
  v: typeof JOURNAL_VERSION;
  /** 1, 2, 3, … with no gap: a missing number is an entry taken away. */
  seq: number;
  /** When it was written, in milliseconds since 1970. */
  at: number;
  /** `revocation`: an event that took access away. `audit`: the audit record of the call that made one. */
  kind: "revocation" | "audit";
  workspace: string;
  event?: JournalEvent;
  /** The audit record, as the audit log keeps it (platform/server-core/src/audit.ts). */
  audit?: Record<string, unknown>;
  /** The signature of the entry before it, so that an entry changed, removed or moved breaks the chain. Empty for the first. */
  previous: string;
  /** HMAC-SHA256 of the entry without this field, in base64url, with the journal's key. */
  signature: string;
}

/** What reading the journal back found wrong. */
export interface JournalProblem {
  /** `gap`: numbers missing; `signature`: an entry not signed with this deployment's key; `chain`: an entry that does not follow the one before; `unreadable`: a line that is not an entry. */
  kind: "gap" | "signature" | "chain" | "unreadable";
  seq?: number;
  /** For a gap: the first and last numbers missing. */
  from?: number;
  to?: number;
  message: string;
}

/** The journal as read back: how many entries, the last, and what is wrong. */
export interface JournalCheck {
  /** Where the deployment writes it, in words that name no secret; none when it writes none. */
  target?: string;
  /** Whether it can be read back here: syslog is written to and read elsewhere. */
  readable: boolean;
  entries: number;
  last?: { seq: number; at: number };
  problems: JournalProblem[];
}

/**
 * Whether an event took access away, and so goes into the journal: something removed (a grant taken back, a member
 * removed), someone suspended, or anything revoked (an app's grant, a browser's approval). Decided from the event
 * alone, so that a module that publishes a new kind of revocation needs nothing added here when it names it so.
 */
export function isRevocation(event: { type: string; data?: unknown }): boolean {
  const data = (event.data ?? {}) as Record<string, unknown>;
  if (/\.(revoked|suspended)$/.test(event.type) || /\.member\.removed$/.test(event.type)) return true;
  return data.removed === true || data.state === "suspended" || data.revoked === true;
}

/** An entry of the journal as a restore applied it again, or passed over it with the reason. */
export interface RestoreStep {
  seq: number;
  at: number;
  type: string;
  workspace: string;
  /** What it did, or would have done, in words an administrator reads. */
  summary: string;
  /** Why it was passed over: what it is about is not in the backup, or a restore takes it away anyway. */
  reason?: string;
}

/** A restore, as the restored server and Admin show it (ENT-043, ENT-044). */
export interface RestoreReport {
  id: string;
  /** `held` until one of the deployment's administrators releases it. */
  state: "held" | "released";
  restoredAt: number;
  backup: { id: string; takenAt: number; database: "sqlite" | "postgres" };
  /** A restore apart, for a drill (ENT-044): under another address, with outside deliveries off, and no journal written. */
  apart?: { address?: string };
  journal: {
    /** Where the entries were read from, in words that name no secret; none when there was no journal. */
    source?: string;
    /** How many entries newer than the backup were read. */
    read: number;
    problems: JournalProblem[];
  };
  applied: RestoreStep[];
  passedOver: RestoreStep[];
  /** What a restore takes away from everyone: sessions, apps' tokens, the codes waiting to become tokens, embedded sessions. */
  invalidated: Record<string, number>;
  /** Outside subscriptions paused by a restore apart, so that a drill calls none of the customer's systems. */
  paused: number;
  releasedBy?: string;
  releasedAt?: number;
}

const stepSchema: JsonSchema = {
  type: "object", required: ["seq", "at", "type", "workspace", "summary"],
  properties: { seq: { type: "integer" }, at: { type: "number" }, type: { type: "string" }, workspace: { type: "string" }, summary: { type: "string" }, reason: { type: "string" } },
};
const problemSchema: JsonSchema = {
  type: "object", required: ["kind", "message"],
  properties: { kind: { enum: ["gap", "signature", "chain", "unreadable"] }, seq: { type: "integer" }, from: { type: "integer" }, to: { type: "integer" }, message: { type: "string" } },
};
export const restoreReportSchema: JsonSchema = {
  type: "object", required: ["id", "state", "restoredAt", "backup", "journal", "applied", "passedOver", "invalidated", "paused"],
  properties: {
    id: { type: "string" }, state: { enum: ["held", "released"] }, restoredAt: { type: "number" },
    backup: { type: "object", required: ["id", "takenAt", "database"], properties: { id: { type: "string" }, takenAt: { type: "number" }, database: { enum: ["sqlite", "postgres"] } } },
    apart: { type: "object", properties: { address: { type: "string" } } },
    journal: { type: "object", required: ["read", "problems"], properties: { source: { type: "string" }, read: { type: "integer" }, problems: { type: "array", items: problemSchema } } },
    applied: { type: "array", items: stepSchema }, passedOver: { type: "array", items: stepSchema },
    invalidated: { type: "object", additionalProperties: { type: "integer" } }, paused: { type: "integer" },
    releasedBy: { type: "string" }, releasedAt: { type: "number" },
  },
};
const journalCheckSchema: JsonSchema = {
  type: "object", required: ["readable", "entries", "problems"],
  properties: {
    target: { type: "string" }, readable: { type: "boolean" }, entries: { type: "integer" },
    last: { type: "object", required: ["seq", "at"], properties: { seq: { type: "integer" }, at: { type: "number" } } },
    problems: { type: "array", items: problemSchema },
  },
};

/**
 * The deployment's own operations are not steps of flows and not for apps over MCP: they act on the machine's data,
 * not an organization's, and are for the people who run it.
 */
const operationsLeftOut = {
  mcp: "The deployment's operations are for its administrators in Admin and on the command line of the server's machine; apps over MCP administer organizations, not the deployment (decision 0045).",
  automation: "Not a step of flows: a flow works on an organization's content, and this acts on the whole deployment.",
} as const;
const base = { version: 1, module: "workspace", channels: ["http", "cli"], leftOut: operationsLeftOut, openWorld: false, execution: "inline" } as const;

export const operationsCapabilities = {
  restoreGet: {
    ...base, id: "workspace.restore.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "workspace.restore" }],
    description: "The last restore of this deployment from a backup, for its administrators: whether the server is still held, which revocations of the journal it applied again and which it passed over and why, what it invalidated, and whether it was restored apart for a drill. Answers null when this deployment was never restored.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: { oneOf: [{ type: "null" }, restoreReportSchema] },
  },
  restoreRelease: {
    ...base, id: "workspace.restore.release", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "resume", resource: "workspace.restore" }],
    description: "Releases a restored server's hold, once its administrators checked what the restore applied: people may sign in again, changes are accepted, and waiting deliveries, mail and flows go out. A restore apart keeps its outside subscriptions paused. Needs the deployment's administrators.",
    input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string", description: "The restore's id, as workspace.restore.get answers it." } } },
    output: restoreReportSchema,
  },
  journalCheck: {
    ...base, id: "workspace.journal.check", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "workspace.journal" }],
    description: "Reads back the journal of revocations this deployment writes outside the machine (WORKSPACE_JOURNAL) and reports how many entries it has, the last, and every gap, bad signature or broken chain. Syslog is written to and read where it is collected, so it is reported as not readable here.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: journalCheckSchema,
  },
} as const satisfies Record<string, CapabilityDefinition>;

export const operationsEvents = {
  released: {
    type: "workspace.restore.released", version: 1,
    description: "One of the deployment's administrators released a restored server's hold: people may sign in again and waiting deliveries go out.",
    data: { type: "object", required: ["id"], properties: { id: { type: "string" }, apart: { type: "boolean" } } },
  },
} as const satisfies Record<string, EventDefinition>;

/** The four things ENT-045 asks about, and the actions of the authorization service each stands for. */
export const explainedActions = {
  open: "read",
  change: "edit",
  download: "download",
  share: "share",
} as const;
export type ExplainedAction = keyof typeof explainedActions;

/** One reason in an explanation, as data the page words and a program reads. */
export interface AccessReason {
  /**
   * What the reason is about: `membership` (an active member or not, and with which role), `role` (their role on the
   * file and where it comes from), `setting` (a file's setting draws the line), `policy` (the organization's), `drive`,
   * `agent`, `protection` and `browser` (protected files and approved browsers), `revocation` (access taken away, from
   * the audit).
   */
  kind: "membership" | "role" | "setting" | "policy" | "drive" | "agent" | "protection" | "browser" | "revocation" | "part";
  /** Whether this reason allows or refuses; absent when it only informs. */
  allows?: boolean;
  /** In English, for a program and for a person reading the command line. The page words it from the fields. */
  message: string;
  role?: Role;
  setting?: string;
  where?: string;
  at?: number;
  by?: string;
}

/** Why a person can or cannot do each of the four things to a file (ENT-045). */
export interface PersonAccessExplanation {
  person: { id: string; name?: string; member: boolean; role?: string };
  file: { id: string; name?: string };
  /** Their role on the file and its sources, as the authorization service decides it for them; null without one. */
  role: Role | null;
  owner: boolean;
  sources: AccessExplanation["sources"];
  actions: Record<ExplainedAction, { allowed: boolean; reasons: AccessReason[] }>;
  /** The file's settings in effect, with what limits them. */
  settings: SettingInEffect[];
  /** What other modules say about it: protection and approved browsers once they are built (EN2), and any other. */
  more: AccessReason[];
  /** Access taken away from this file, newest first, from the audit. */
  revocations: AccessReason[];
}
