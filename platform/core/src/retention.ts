import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * Retention rules and legal holds contracts (BP21; RET-001 to RET-006):
 *   - Organization retention rules per app (`chat`, `mail`, `drive`, `calendar`, `meet`, `all`), specifying days,
 *     action (`expire` or `keep`), enabled state and an optional scope.
 *   - Organization legal holds over an app (`all` or one app), optionally narrowed to target users and/or target
 *     resources, with active/released lifecycle and required reason.
 *   - Policy deletion checks (`RetentionCheckInput` -> `RetentionDecision`) where active legal holds always take
 *     precedence over retention rules.
 */

/** The resource kind for retention rules, legal holds and policy deletion checks in grants, events and the audit. */
export const RETENTION_RESOURCE = "admin.retention";

/** Apps governed by retention rules and legal holds; `all` covers every app in the organization. */
export const retentionApps = ["chat", "mail", "drive", "calendar", "meet", "approvals", "forms", "decisions", "all"] as const;
export type RetentionApp = typeof retentionApps[number];

/** Concrete apps evaluated when checking whether a resource may be deleted by policy. */
export const retentionCheckApps = ["chat", "mail", "drive", "calendar", "meet", "approvals", "forms", "decisions"] as const;
export type RetentionCheckApp = typeof retentionCheckApps[number];

/** Actions a retention rule performs: `expire` allows policy deletion after `retentionDays`; `keep` prevents deletion. */
export const retentionActions = ["expire", "keep"] as const;
export type RetentionAction = typeof retentionActions[number];

/** Lifecycle states of an organization legal hold. */
export const legalHoldStates = ["active", "released"] as const;
export type LegalHoldState = typeof legalHoldStates[number];

/** Safe identifier format for retention rules and legal holds. */
export const RETENTION_ID = /^[A-Za-z0-9_-]{1,80}$/;

/** Maximum retention period in days (100 years). */
export const RETENTION_MAX_DAYS = 36_500;

export interface RetentionRule {
  id: string;
  workspace: string;
  app: RetentionApp;
  name: string;
  /** Number of days to retain before expiry (`expire`, >= 1) or minimum days to keep (`keep`, 0 means indefinitely). */
  retentionDays: number;
  action: RetentionAction;
  enabled: boolean;
  /** Optional app-defined scope (such as a space id, folder id or mailbox label); omitted applies to the whole app. */
  scope?: string;
  createdBy: string;
  createdAt: number;
  updatedBy: string;
  updatedAt: number;
}

export interface LegalHold {
  id: string;
  workspace: string;
  name: string;
  app: RetentionApp;
  /** Optional target member user ids covered by this hold; empty or omitted covers all users in the scope. */
  targetUsers?: string[];
  /** Optional target resource ids (conversations, files, mailboxes, events) covered by this hold. */
  targetResources?: string[];
  reason: string;
  state: LegalHoldState;
  createdBy: string;
  createdAt: number;
  releasedBy?: string;
  releasedAt?: number;
  releaseReason?: string;
}

export interface RetentionCheckInput {
  /** Concrete app whose resource is being evaluated for policy-driven deletion. */
  app: RetentionCheckApp;
  /** Identifier of the resource being evaluated (such as a message, thread, file or event id). */
  resourceId: string;
  /** Optional container or parent identifier (such as a conversation or folder id) matched against holds and scopes. */
  containerId?: string;
  /** Optional app-defined scope string matched against retention rules' `scope`. */
  scope?: string;
  /** Optional owner, author or participant user ids matched against legal hold `targetUsers`. */
  userIds?: string[];
  /** Resource creation timestamp in milliseconds since the epoch, used to compare age against `retentionDays`. */
  createdAt?: number;
  /** Evaluation timestamp in milliseconds since the epoch; defaults to the server clock. */
  asOf?: number;
}

export interface RetentionDecision {
  allowed: boolean;
  blockedBy: "hold" | "rule" | null;
  holdId?: string;
  ruleId?: string;
  reason?: string;
}

export interface RetentionDeletionInput {
  app: RetentionCheckApp;
  resourceType: string;
  resourceId: string;
  ruleId?: string;
  reason?: string;
  count?: number;
}

/** Trims and normalizes an optional rule scope, returning undefined when blank. */
export function normalizeRetentionScope(scope: string | undefined): string | undefined {
  if (scope === undefined) return undefined;
  const trimmed = scope.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Deduplicates and trims a list of target user or resource ids, returning undefined when empty. */
export function normalizeTargetList(ids: readonly string[] | undefined): string[] | undefined {
  if (!ids || ids.length === 0) return undefined;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of ids) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result.length > 0 ? result : undefined;
}

const common = {
  version: 1, module: "admin", execution: "inline", openWorld: false, administrative: true,
  channels: ["http", "cli"], leftOut: administrationLeftOut,
} as const;

const idSchema: JsonSchema = {
  type: "string", minLength: 1, maxLength: 80, pattern: RETENTION_ID.source,
  description: "Stable identifier of the retention rule or legal hold.",
};

const targetIdsSchema: JsonSchema = {
  type: "array", maxItems: 500, uniqueItems: true,
  items: { type: "string", minLength: 1, maxLength: 128 },
};

export const retentionRuleSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "workspace", "app", "name", "retentionDays", "action", "enabled", "createdBy", "createdAt", "updatedBy", "updatedAt"],
  properties: {
    id: idSchema,
    workspace: { type: "string", description: "Organization id owning this retention rule." },
    app: { type: "string", enum: [...retentionApps], description: "App governed by this rule, or all." },
    name: { type: "string", description: "Human-readable name of the retention rule." },
    retentionDays: { type: "integer", minimum: 0, maximum: RETENTION_MAX_DAYS, description: "Retention period in days (0 means keep indefinitely for keep rules)." },
    action: { type: "string", enum: [...retentionActions], description: "Whether items expire after retentionDays or are kept against policy deletion." },
    enabled: { type: "boolean", description: "Whether this retention rule is currently active." },
    scope: { type: "string", description: "Optional app-defined scope such as a conversation, folder or mailbox label." },
    createdBy: { type: "string", description: "User id of the administrator who created this rule." },
    createdAt: { type: "number", description: "Creation timestamp in milliseconds since the epoch." },
    updatedBy: { type: "string", description: "User id of the administrator who last updated this rule." },
    updatedAt: { type: "number", description: "Last update timestamp in milliseconds since the epoch." },
  },
};

export const legalHoldSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "workspace", "name", "app", "reason", "state", "createdBy", "createdAt"],
  properties: {
    id: idSchema,
    workspace: { type: "string", description: "Organization id owning this legal hold." },
    name: { type: "string", description: "Short matter or hold name." },
    app: { type: "string", enum: [...retentionApps], description: "App covered by this hold, or all." },
    targetUsers: { ...targetIdsSchema, description: "Optional member user ids covered by this hold." },
    targetResources: { ...targetIdsSchema, description: "Optional resource ids covered by this hold." },
    reason: { type: "string", description: "Legal or compliance reason for preserving covered data." },
    state: { type: "string", enum: [...legalHoldStates], description: "Whether this hold is active or released." },
    createdBy: { type: "string", description: "User id of the administrator who placed this hold." },
    createdAt: { type: "number", description: "Timestamp in milliseconds when this hold was placed." },
    releasedBy: { type: "string", description: "User id of the administrator who released this hold." },
    releasedAt: { type: "number", description: "Timestamp in milliseconds when this hold was released." },
    releaseReason: { type: "string", description: "Optional explanation recorded when the hold was released." },
  },
};

export const retentionCheckInputSchema: JsonSchema & { type: "object" } = {
  type: "object", additionalProperties: false, required: ["app", "resourceId"],
  properties: {
    app: { type: "string", enum: [...retentionCheckApps], description: "App whose resource is being checked for policy deletion." },
    resourceId: { type: "string", minLength: 1, maxLength: 256, description: "Resource id being evaluated for policy deletion." },
    containerId: { type: "string", minLength: 1, maxLength: 256, description: "Optional parent container id such as a conversation or folder id." },
    scope: { type: "string", minLength: 1, maxLength: 256, description: "Optional app-defined scope matched against retention rules." },
    userIds: { ...targetIdsSchema, description: "Optional owner, author or participant user ids matched against legal hold targetUsers." },
    createdAt: { type: "number", minimum: 0, description: "Optional resource creation timestamp in milliseconds since the epoch." },
    asOf: { type: "number", minimum: 0, description: "Optional evaluation timestamp in milliseconds since the epoch; defaults to now." },
  },
};

export const retentionDecisionSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["allowed", "blockedBy"],
  properties: {
    allowed: { type: "boolean", description: "True when policy deletion may proceed; false when blocked by a legal hold or retention rule." },
    blockedBy: { enum: ["hold", "rule", null], description: "What blocked deletion: hold, rule, or null when allowed." },
    holdId: { type: "string", description: "Identifier of the active legal hold that blocked deletion, when blockedBy is hold." },
    ruleId: { type: "string", description: "Identifier of the retention rule that governed this decision." },
    reason: { type: "string", description: "Human-readable explanation of the retention decision." },
  },
};

export const retentionCapabilities = {
  ruleList: {
    ...common, id: "admin.retention.rule.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: RETENTION_RESOURCE }],
    description: "Lists the organization's retention rules, optionally filtered by app or enabled state, ordered by app and name. For the organization's administrators.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        app: { type: "string", enum: [...retentionApps], description: "Optional app filter (chat, mail, drive, calendar, meet or all)." },
        enabled: { type: "boolean", description: "Optional filter for enabled or disabled rules." },
      },
    },
    output: { type: "array", items: retentionRuleSchema },
  },
  ruleSave: {
    ...common, id: "admin.retention.rule.save", kind: "command", effect: "write", idempotent: true, audited: true, requires: { scopes: ["write"] },
    acts: [{ act: "set_policy", resource: RETENTION_RESOURCE }],
    description: "Creates or updates an organization retention rule for one app or all apps, setting its name, retention period in days, action (expire or keep), enabled flag and optional scope. Publishes admin.retention.rule.changed. For the organization's administrators.",
    input: {
      type: "object", additionalProperties: false, required: ["app", "name", "retentionDays", "action"],
      properties: {
        id: idSchema,
        app: { type: "string", enum: [...retentionApps], description: "App governed by this rule, or all." },
        name: { type: "string", minLength: 1, maxLength: 120, description: "Human-readable name of the retention rule." },
        retentionDays: { type: "integer", minimum: 0, maximum: RETENTION_MAX_DAYS, description: "Retention period in days (minimum 1 for expire; 0 means keep indefinitely for keep)." },
        action: { type: "string", enum: [...retentionActions], description: "Rule action: expire allows deletion once past retentionDays; keep blocks policy deletion." },
        enabled: { type: "boolean", description: "Whether the rule is active immediately (defaults to true)." },
        scope: { type: "string", maxLength: 256, description: "Optional app-defined scope (such as a space id or folder id). Omit or leave blank for the entire app." },
        expectedWorkspace: { type: "string", minLength: 1, maxLength: 128, description: "The organization shown when the page was loaded." },
      },
    },
    output: retentionRuleSchema,
  },
  ruleDelete: {
    ...common, id: "admin.retention.rule.delete", kind: "command", effect: "destructive", idempotent: true, audited: true, requires: { scopes: ["write"] },
    acts: [{ act: "delete", resource: RETENTION_RESOURCE, target: "id" }],
    description: "Deletes an organization retention rule by id and publishes admin.retention.rule.changed. Does not alter active legal holds. For the organization's administrators.",
    input: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: {
        id: idSchema,
        expectedWorkspace: { type: "string", minLength: 1, maxLength: 128, description: "The organization shown when the page was loaded." },
      },
    },
    output: {
      type: "object", additionalProperties: false, required: ["deleted"],
      properties: { deleted: idSchema },
    },
  },
  holdList: {
    ...common, id: "admin.retention.hold.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: RETENTION_RESOURCE }],
    description: "Lists the organization's legal holds (active and released), optionally filtered by app or state, newest first. For the organization's administrators.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        app: { type: "string", enum: [...retentionApps], description: "Optional app filter (chat, mail, drive, calendar, meet or all)." },
        state: { type: "string", enum: [...legalHoldStates], description: "Optional hold state filter (active or released)." },
      },
    },
    output: { type: "array", items: legalHoldSchema },
  },
  holdCreate: {
    ...common, id: "admin.retention.hold.create", kind: "command", effect: "write", idempotent: false, audited: true, requires: { scopes: ["write"] },
    acts: [{ act: "set_policy", resource: RETENTION_RESOURCE }],
    description: "Places an active legal hold on an organization's app (or all apps), optionally narrowed to target user ids and/or target resource ids, with a required reason. Active holds always block policy-driven deletion over any retention rule and publish admin.retention.hold.changed. For the organization's administrators.",
    input: {
      type: "object", additionalProperties: false, required: ["name", "app", "reason"],
      properties: {
        name: { type: "string", minLength: 1, maxLength: 120, description: "Short matter or legal hold title." },
        app: { type: "string", enum: [...retentionApps], description: "App covered by this hold, or all." },
        targetUsers: { ...targetIdsSchema, description: "Optional member user ids covered by this hold. Omit to cover all users." },
        targetResources: { ...targetIdsSchema, description: "Optional resource ids covered by this hold. Omit to cover all resources." },
        reason: { type: "string", minLength: 1, maxLength: 500, description: "Required legal or compliance reason for placing this hold." },
        expectedWorkspace: { type: "string", minLength: 1, maxLength: 128, description: "The organization shown when the page was loaded." },
      },
    },
    output: legalHoldSchema,
  },
  holdRelease: {
    ...common, id: "admin.retention.hold.release", kind: "command", effect: "write", idempotent: true, audited: true, requires: { scopes: ["write"] },
    acts: [{ act: "set_policy", resource: RETENTION_RESOURCE, target: "id" }],
    description: "Releases an active organization legal hold by id, recording who released it, when and an optional release reason, while preserving the hold record and publishing admin.retention.hold.changed. For the organization's administrators.",
    input: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: {
        id: idSchema,
        reason: { type: "string", maxLength: 500, description: "Optional reason for releasing the legal hold." },
        expectedWorkspace: { type: "string", minLength: 1, maxLength: 128, description: "The organization shown when the page was loaded." },
      },
    },
    output: legalHoldSchema,
  },
  check: {
    ...common, id: "admin.retention.check", kind: "query", effect: "none", idempotent: true, audited: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: RETENTION_RESOURCE }],
    description: "Evaluates whether policy-driven deletion is currently allowed for a resource in the caller's organization. Checks active legal holds first (which always win) and then active retention rules, returning allowed, blockedBy, holdId, ruleId and reason. For the organization's administrators.",
    input: retentionCheckInputSchema,
    output: retentionDecisionSchema,
  },
} satisfies Record<string, CapabilityDefinition>;

export const retentionEvents = {
  ruleChanged: {
    type: "admin.retention.rule.changed", version: 1, resource: RETENTION_RESOURCE,
    description: "An administrator created, updated or deleted an organization retention rule.",
    data: {
      type: "object", additionalProperties: false, required: ["id", "app", "action", "retentionDays", "enabled", "change"],
      properties: {
        id: idSchema,
        app: { type: "string", enum: [...retentionApps], description: "App governed by the rule." },
        action: { type: "string", enum: [...retentionActions], description: "Rule action (expire or keep)." },
        retentionDays: { type: "integer", minimum: 0, description: "Retention period in days." },
        enabled: { type: "boolean", description: "Whether the rule is enabled." },
        change: { type: "string", enum: ["created", "updated", "deleted"], description: "Whether the rule was created, updated or deleted." },
      },
    },
  },
  holdChanged: {
    type: "admin.retention.hold.changed", version: 1, resource: RETENTION_RESOURCE,
    description: "An administrator created or released an organization legal hold.",
    data: {
      type: "object", additionalProperties: false, required: ["id", "app", "name", "state", "change"],
      properties: {
        id: idSchema,
        app: { type: "string", enum: [...retentionApps], description: "App covered by the legal hold." },
        name: { type: "string", description: "Matter or legal hold name." },
        state: { type: "string", enum: [...legalHoldStates], description: "Current state of the legal hold (active or released)." },
        change: { type: "string", enum: ["created", "released"], description: "Whether the hold was created or released." },
      },
    },
  },
  deleted: {
    type: "admin.retention.deleted", version: 1, resource: RETENTION_RESOURCE,
    description: "A workspace module deleted one or more resources under an organization retention policy.",
    data: {
      type: "object", additionalProperties: false, required: ["app", "resourceType", "resourceId", "count"],
      properties: {
        app: { type: "string", enum: [...retentionCheckApps], description: "App that executed the policy deletion." },
        resourceType: { type: "string", description: "Resource kind of the deleted item (for example chat.message)." },
        resourceId: { type: "string", description: "Identifier of the deleted resource." },
        ruleId: { type: "string", description: "Identifier of the retention rule that governed the deletion, if any." },
        reason: { type: "string", description: "Short summary of why the deletion occurred, without content." },
        count: { type: "integer", minimum: 1, description: "Number of items deleted in this policy action." },
      },
    },
  },
} satisfies Record<string, EventDefinition>;
