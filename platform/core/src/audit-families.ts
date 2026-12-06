/*
 * Structured audit event families (BP37; AUD-BP-001 to AUD-BP-006): shared family identifiers, structured
 * operation metadata shapes, privacy-safe search query redaction, and family matching rules shared across
 * platform/server-core, platform/database, modules/admin, modules/mail, modules/organization and modules/knowledge.
 */

export const auditFamilies = ["email", "groups", "search", "profile", "rules", "takeout"] as const;
export type AuditFamily = typeof auditFamilies[number];

export const mailDeliveryStatuses = [
  "queued",
  "sent",
  "delivered",
  "retrying",
  "bounced",
  "rejected",
  "quarantined",
  "spam",
  "blocked",
  "received",
  "imported",
] as const;
export type AuditMailDeliveryStatus = typeof mailDeliveryStatuses[number];

export const takeoutAuditStages = [
  "requested",
  "started",
  "completed",
  "downloaded",
  "failed",
  "expired",
  "cancelled",
  "deleted",
] as const;
export type AuditTakeoutStage = typeof takeoutAuditStages[number];

export const takeoutScopes = ["organization", "personal"] as const;
export type AuditTakeoutScope = typeof takeoutScopes[number];

export const ruleEngines = ["mail_rule", "retention_rule", "security_alert", "automation_flow"] as const;
export type AuditRuleEngine = typeof ruleEngines[number];

export const groupChangeActions = [
  "create",
  "update",
  "delete",
  "member_add",
  "member_remove",
  "role_change",
  "nesting_add",
  "nesting_remove",
  "join",
  "leave",
  "join_request",
  "join_decision",
  "moderation",
  "settings_change",
  "topic_create",
  "post_create",
  "topic_manage",
  "department_sync",
  "audience_change",
] as const;
export type AuditGroupChangeAction = typeof groupChangeActions[number];

export const profileChangeKinds = [
  "profile_fields",
  "departments",
  "manager",
  "directory_visibility",
  "scim_sync",
  "csv_import",
  "member_role",
  "department_structure",
  "directory_export",
  "admin_scope",
] as const;
export type AuditProfileChangeKind = typeof profileChangeKinds[number];

/** Safe Mail audit metadata (AUD-BP-001): never includes raw message body, subject text or credentials. */
export interface AuditMailOperation {
  sender?: string;
  recipients?: string[];
  messageId?: string;
  deliveryStatus?: string;
  direction?: "inbound" | "outbound" | "internal";
  folder?: string;
  ruleId?: string;
  reason?: string;
}

/** Safe enterprise group & department auto-group audit metadata (AUD-BP-002). */
export interface AuditGroupChangeOperation {
  groupId: string;
  groupName?: string;
  groupKind?: string;
  action: string;
  memberId?: string;
  memberKind?: "user" | "group";
  role?: string;
  fields?: string[];
  memberCount?: number;
}

/** Safe organization search & notebook query audit metadata (AUD-BP-003): never includes snippets or secrets. */
export interface AuditSearchOperation {
  queryPreview?: string;
  queryHash: string;
  redacted?: boolean;
  scope: string[];
  resultCount: number;
  notebookId?: string;
  ranking?: string;
}

/** Safe profile & directory change audit metadata (AUD-BP-004): never includes credentials or secrets. */
export interface AuditProfileChangeOperation {
  targetUserId?: string;
  departmentId?: string;
  changeKind: string;
  fields?: string[];
  source?: "admin" | "scim" | "csv" | "self";
  affectedCount?: number;
}

/** Safe rules & automation execution audit metadata (AUD-BP-005): never includes content or secret values. */
export interface AuditRuleExecutionOperation {
  engine: AuditRuleEngine;
  ruleId: string;
  ruleName?: string;
  trigger: string;
  targetType?: string;
  targetId?: string;
  action: string;
  outcome: string;
}

/** Safe Takeout / Data Export lifecycle audit metadata (AUD-BP-006). */
export interface AuditTakeoutOperation {
  exportId: string;
  scope: AuditTakeoutScope;
  stage: AuditTakeoutStage;
  apps: string[];
  usersCount?: number;
  fileCount?: number;
  archiveSize?: number;
  reason?: string;
}

export const auditFamilyPrefixes: Record<AuditFamily, readonly string[]> = {
  email: ["mail."],
  groups: ["organization.group.", "organization.audience.", "identity.scim.group."],
  search: ["knowledge."],
  profile: [
    "organization.member.",
    "organization.department.",
    "organization.directory.",
    "organization.adminscope.",
    "organization.role.",
    "admin.role.",
    "identity.scim.user.",
  ],
  rules: ["mail.org.rule.", "admin.retention.", "admin.alert.", "automation."],
  takeout: ["admin.export."],
};

/** Organization settings whose mutations belong to the profile & directory changes audit family. */
export const directoryProfileSettingKeys = [
  "organization.directoryVisibility",
  "organization.directoryVisibleDepartments",
] as const;

const SEARCH_PREVIEW_MAX = 120;

const SENSITIVE_QUERY_PATTERNS: readonly RegExp[] = [
  /\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(password|passwd|pwd|secret|token|apikey|api_key|access_key|private_key)\s*[:=]\s*\S+/gi,
  /\b(sk-[A-Za-z0-9_-]{12,}|owscim_[A-Za-z0-9._-]{8,}|ghp_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,})\b/g,
  /\b(?:\d[ -]?){12,18}\d\b/g,
];

/**
 * Sanitizes and redacts a search query string for audit storage: strips control characters, replaces credential,
 * token, or payment-card patterns with `[REDACTED]`, and caps length at 120 characters.
 */
export function redactSearchQuery(raw: string): { queryPreview: string; redacted: boolean } {
  let cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  let redacted = false;
  for (const pattern of SENSITIVE_QUERY_PATTERNS) {
    pattern.lastIndex = 0;
    const next = cleaned.replace(pattern, "[REDACTED]");
    if (next !== cleaned) {
      redacted = true;
      cleaned = next;
    }
  }
  if (cleaned.length > SEARCH_PREVIEW_MAX) {
    cleaned = `${cleaned.slice(0, SEARCH_PREVIEW_MAX - 1)}…`;
  }
  return { queryPreview: cleaned, redacted };
}

/** Matches an audit record against one of the six S15 audit event families. */
export function matchesAuditFamily(
  record: {
    capability: string;
    operation?: {
      mail?: unknown;
      groupChange?: unknown;
      search?: unknown;
      profileChange?: unknown;
      ruleExecution?: unknown;
      takeout?: unknown;
    };
  },
  family: AuditFamily,
): boolean {
  const cap = record.capability;
  const op = record.operation;
  if (auditFamilyPrefixes[family].some((prefix) => cap.startsWith(prefix))) return true;
  if (family === "email") return Boolean(op?.mail);
  if (family === "groups") return Boolean(op?.groupChange);
  if (family === "search") return Boolean(op?.search);
  if (family === "profile") return Boolean(op?.profileChange);
  if (family === "rules") return Boolean(op?.ruleExecution);
  if (family === "takeout") return Boolean(op?.takeout);
  return false;
}
