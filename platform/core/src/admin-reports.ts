import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * Organization reporting and security alert contracts (BP16):
 *   - Organization trend summary (`admin.report.trends`)
 *   - Organization-level app adoption (`admin.report.apps`)
 *   - Member and administrator activity reports with OWASP-safe CSV export (`admin.report.activity`)
 *   - Security alerts and Alert Center triage (`admin.alert.list`, `.get`, `.update`, `.evaluate`)
 *
 * All capabilities are administrative, flat-schema, strictly scoped to the caller's workspace,
 * and served over HTTP/CLI (and MCP where the organization opened `workspace.mcpAdministration`).
 */

export const ADMIN_REPORT_RESOURCE = "admin.report";
export const ADMIN_ALERT_RESOURCE = "admin.alert";

export const ALERT_ID = /^[A-Za-z0-9_-]{1,80}$/;

/** Workspace application families tracked in organization-level app adoption reports. */
export const reportApps = [
  "drive",
  "office",
  "chat",
  "meet",
  "calendar",
  "contacts",
  "mail",
  "sites",
  "automation",
  "copilot",
  "admin",
] as const;
export type ReportAppId = typeof reportApps[number];

/** Maps a capability id to its workspace app family for reporting and investigation. */
export function appOfCapability(capability: string): ReportAppId {
  const prefix = capability.split(".")[0] ?? "";
  switch (prefix) {
    case "drive":
    case "files":
      return "drive";
    case "office":
      return "office";
    case "chat":
      return "chat";
    case "meet":
    case "rtc":
    case "recording":
    case "transcription":
    case "minutes":
      return "meet";
    case "calendar":
    case "todos":
      return "calendar";
    case "contacts":
      return "contacts";
    case "mail":
    case "outbound":
      return "mail";
    case "sites":
      return "sites";
    case "automation":
      return "automation";
    case "copilot":
    case "models":
    case "knowledge":
    case "translation":
      return "copilot";
    default:
      return "admin";
  }
}

export const activityRoleFilters = ["all", "admins", "members"] as const;
export type ActivityRoleFilter = typeof activityRoleFilters[number];

export interface TrendMetrics {
  totalEvents: number;
  activeUsers: number;
  filesCreated: number;
  filesShared: number;
  filesDownloaded: number;
  meetingsHeld: number;
  messagesSent: number;
  signIns: number;
  failedSignIns: number;
  aiRuns: number;
  adminActions: number;
}

export interface TrendBucket extends TrendMetrics {
  /** UTC calendar date (YYYY-MM-DD). */
  date: string;
}

export interface ReportCohortFilter {
  departmentId?: string;
  includeDescendants?: boolean;
  groupId?: string;
  role?: ActivityRoleFilter;
}

export interface OrganizationTrendReport {
  workspace: string;
  from: number;
  to: number;
  days: number;
  truncated: boolean;
  cohort?: ReportCohortFilter;
  headcount?: number;
  suppressed?: boolean;
  minimumGroupSize?: number;
  message?: string;
  totals?: TrendMetrics;
  series?: TrendBucket[];
}

export interface DepartmentAiAdoptionRow {
  departmentId: string;
  departmentName: string;
  headcount: number;
  suppressed: boolean;
  minimumGroupSize?: number;
  message?: string;
  aiActiveUsers?: number;
  aiAdoptionRate?: number;
  aiActions?: number;
  totalActiveUsers?: number;
  totalAdoptionRate?: number;
}

export interface AppAdoptionRow {
  app: ReportAppId;
  activeUsers: number;
  /** Fraction of active workspace members using this app in the period (0..1, rounded to 4 decimals). */
  adoptionRate: number;
  totalActions: number;
  succeededActions: number;
  refusedActions: number;
  lastActivityAt?: number;
}

export interface AppAdoptionReport {
  workspace: string;
  from: number;
  to: number;
  totalMembers: number;
  activeMembers?: number;
  truncated: boolean;
  cohort?: ReportCohortFilter;
  headcount?: number;
  suppressed?: boolean;
  minimumGroupSize?: number;
  message?: string;
  apps?: AppAdoptionRow[];
  byDepartment?: DepartmentAiAdoptionRow[];
}

export interface ActorActivityRow {
  actorId: string;
  actorName: string;
  actorKind: string;
  role: string;
  totalActions: number;
  succeededActions: number;
  refusedActions: number;
  adminActions: number;
  appsUsed: ReportAppId[];
  lastActiveAt: number;
  topCapabilities: { capability: string; count: number }[];
}

export interface MemberActivityReport {
  workspace: string;
  from: number;
  to: number;
  role: ActivityRoleFilter;
  truncated: boolean;
  rows: ActorActivityRow[];
  csv?: string;
  filename?: string;
  mediaType?: string;
}

export const securityAlertKinds = [
  "brute_force_signin",
  "saml_sso_failure",
  "admin_privilege_granted",
  "untrusted_domain_sharing_refused",
  "mass_download",
  "data_export_requested",
] as const;
export type SecurityAlertKind = typeof securityAlertKinds[number];

export const securityAlertSeverities = ["low", "medium", "high", "critical"] as const;
export type SecurityAlertSeverity = typeof securityAlertSeverities[number];

export const securityAlertStatuses = ["open", "acknowledged", "resolved", "dismissed"] as const;
export type SecurityAlertStatus = typeof securityAlertStatuses[number];

export interface SecurityAlertAuditFilter {
  kind?: string;
  actor?: string;
  resource?: string;
  outcome?: string;
  from?: number;
  to?: number;
}

export interface SecurityAlert {
  id: string;
  workspace: string;
  kind: SecurityAlertKind;
  severity: SecurityAlertSeverity;
  status: SecurityAlertStatus;
  title: string;
  summary: string;
  dedupeKey: string;
  actorId?: string;
  actorName?: string;
  resourceType?: string;
  resourceId?: string;
  eventCount: number;
  firstSeenAt: number;
  lastSeenAt: number;
  assignee?: string;
  resolutionNote?: string;
  updatedBy?: string;
  updatedAt: number;
  auditFilter: SecurityAlertAuditFilter;
}

export interface AlertEvaluationResult {
  evaluatedAt: number;
  windowMinutes: number;
  raised: SecurityAlert[];
  totalOpen: number;
}

/**
 * Escapes a single CSV field (RFC 4180 + OWASP CSV injection mitigation).
 * Any value starting with `=`, `+`, `-`, `@`, tab or carriage return — even after leading
 * whitespace or ASCII control characters — or starting with a tab, CR, or LF is prefixed with
 * an apostrophe so spreadsheet applications treat user-controlled strings as literal text rather than formulas.
 */
export function escapeCsvCell(value: string | number | undefined): string {
  let text = value === undefined ? "" : String(value);
  if (/^[\s\u0000-\u001f]*[=+\-@\t\r]|^[\t\r\n]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

const common = {
  version: 1, module: "admin", execution: "inline", openWorld: false, administrative: true,
  channels: ["http", "cli"], leftOut: administrationLeftOut,
} as const;

const trendMetricsSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: [
    "totalEvents", "activeUsers", "filesCreated", "filesShared", "filesDownloaded",
    "meetingsHeld", "messagesSent", "signIns", "failedSignIns", "aiRuns", "adminActions",
  ],
  properties: {
    totalEvents: { type: "integer", minimum: 0 },
    activeUsers: { type: "integer", minimum: 0 },
    filesCreated: { type: "integer", minimum: 0 },
    filesShared: { type: "integer", minimum: 0 },
    filesDownloaded: { type: "integer", minimum: 0 },
    meetingsHeld: { type: "integer", minimum: 0 },
    messagesSent: { type: "integer", minimum: 0 },
    signIns: { type: "integer", minimum: 0 },
    failedSignIns: { type: "integer", minimum: 0 },
    aiRuns: { type: "integer", minimum: 0 },
    adminActions: { type: "integer", minimum: 0 },
  },
};

const trendBucketSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["date", ...(trendMetricsSchema.required as string[])],
  properties: {
    date: { type: "string", description: "UTC calendar day formatted as YYYY-MM-DD." },
    ...(trendMetricsSchema.properties as Record<string, JsonSchema>),
  },
};

const appAdoptionRowSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["app", "activeUsers", "adoptionRate", "totalActions", "succeededActions", "refusedActions"],
  properties: {
    app: { type: "string", enum: [...reportApps] },
    activeUsers: { type: "integer", minimum: 0 },
    adoptionRate: { type: "number", minimum: 0, maximum: 1 },
    totalActions: { type: "integer", minimum: 0 },
    succeededActions: { type: "integer", minimum: 0 },
    refusedActions: { type: "integer", minimum: 0 },
    lastActivityAt: { type: "number" },
  },
};

const actorActivityRowSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: [
    "actorId", "actorName", "actorKind", "role", "totalActions",
    "succeededActions", "refusedActions", "adminActions", "appsUsed", "lastActiveAt", "topCapabilities",
  ],
  properties: {
    actorId: { type: "string" },
    actorName: { type: "string" },
    actorKind: { type: "string" },
    role: { type: "string" },
    totalActions: { type: "integer", minimum: 0 },
    succeededActions: { type: "integer", minimum: 0 },
    refusedActions: { type: "integer", minimum: 0 },
    adminActions: { type: "integer", minimum: 0 },
    appsUsed: { type: "array", items: { type: "string", enum: [...reportApps] } },
    lastActiveAt: { type: "number" },
    topCapabilities: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["capability", "count"],
        properties: { capability: { type: "string" }, count: { type: "integer", minimum: 1 } },
      },
    },
  },
};

const alertIdSchema: JsonSchema = {
  type: "string", minLength: 1, maxLength: 80, pattern: ALERT_ID.source,
  description: "The security alert id.",
};

const securityAlertSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: [
    "id", "workspace", "kind", "severity", "status", "title", "summary",
    "dedupeKey", "eventCount", "firstSeenAt", "lastSeenAt", "updatedAt", "auditFilter",
  ],
  properties: {
    id: alertIdSchema,
    workspace: { type: "string" },
    kind: { type: "string", enum: [...securityAlertKinds] },
    severity: { type: "string", enum: [...securityAlertSeverities] },
    status: { type: "string", enum: [...securityAlertStatuses] },
    title: { type: "string" },
    summary: { type: "string" },
    dedupeKey: { type: "string" },
    actorId: { type: "string" },
    actorName: { type: "string" },
    resourceType: { type: "string" },
    resourceId: { type: "string" },
    eventCount: { type: "integer", minimum: 1 },
    firstSeenAt: { type: "number" },
    lastSeenAt: { type: "number" },
    assignee: { type: "string" },
    resolutionNote: { type: "string" },
    updatedBy: { type: "string" },
    updatedAt: { type: "number" },
    auditFilter: {
      type: "object", additionalProperties: false,
      properties: {
        kind: { type: "string" },
        actor: { type: "string" },
        resource: { type: "string" },
        outcome: { type: "string" },
        from: { type: "number" },
        to: { type: "number" },
      },
    },
  },
};

const reportCohortFilterSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  properties: {
    departmentId: { type: "string" },
    includeDescendants: { type: "boolean" },
    groupId: { type: "string" },
    role: { type: "string", enum: [...activityRoleFilters] },
  },
};

const departmentAiAdoptionRowSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["departmentId", "departmentName", "headcount", "suppressed"],
  properties: {
    departmentId: { type: "string" },
    departmentName: { type: "string" },
    headcount: { type: "integer", minimum: 0 },
    suppressed: { type: "boolean" },
    minimumGroupSize: { type: "integer", minimum: 1 },
    message: { type: "string" },
    aiActiveUsers: { type: "integer", minimum: 0 },
    aiAdoptionRate: { type: "number", minimum: 0, maximum: 1 },
    aiActions: { type: "integer", minimum: 0 },
    totalActiveUsers: { type: "integer", minimum: 0 },
    totalAdoptionRate: { type: "number", minimum: 0, maximum: 1 },
  },
};

export const adminReportCapabilities = {
  trends: {
    ...common, id: "admin.report.trends", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: ADMIN_REPORT_RESOURCE }],
    description: "Aggregates daily and period-wide organization trend metrics from the workspace audit log: active users, files created, shared and downloaded, meetings held, messages sent, sign-ins, failed sign-ins, AI runs and administrative actions. Supports optional departmentId, groupId and role cohort filters; filtered cohorts smaller than organization.privacy.minimumGroupSize are suppressed with no figures returned. Scoped to the caller's organization and administrators only.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        days: { type: "integer", minimum: 1, maximum: 90, description: "Number of trailing UTC days to aggregate when from/to are omitted (default 7, maximum 90)." },
        from: { type: "number", description: "Start of the reporting period in epoch milliseconds, inclusive." },
        to: { type: "number", description: "End of the reporting period in epoch milliseconds, exclusive." },
        departmentId: { type: "string", minLength: 1, description: "Optional department id cohort filter; enforces minimum group size privacy threshold." },
        includeDescendants: { type: "boolean", description: "When filtering by departmentId, include descendant departments (defaults to true)." },
        groupId: { type: "string", minLength: 1, description: "Optional group id cohort filter; enforces minimum group size privacy threshold." },
        role: { type: "string", enum: [...activityRoleFilters], description: "Optional role cohort filter (all, admins, members); enforces minimum group size privacy threshold when narrowed." },
      },
    },
    output: {
      type: "object", additionalProperties: false,
      required: ["workspace", "from", "to", "days", "truncated"],
      properties: {
        workspace: { type: "string" },
        from: { type: "number" },
        to: { type: "number" },
        days: { type: "integer", minimum: 1 },
        truncated: { type: "boolean" },
        cohort: reportCohortFilterSchema,
        headcount: { type: "integer", minimum: 0 },
        suppressed: { type: "boolean" },
        minimumGroupSize: { type: "integer", minimum: 1 },
        message: { type: "string" },
        totals: trendMetricsSchema,
        series: { type: "array", items: trendBucketSchema },
      },
    },
  },
  apps: {
    ...common, id: "admin.report.apps", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: ADMIN_REPORT_RESOURCE }],
    description: "Computes organization-level app and AI feature adoption across Drive, Office, Chat, Meet, Calendar, Contacts, Mail, Sites, Flows, Copilot and Admin: active users, adoption rate against organization members, succeeded and refused actions, latest activity timestamp per app, and optional department breakdown. Supports departmentId, groupId, role and byDepartment filters; any filtered cohort or department bucket smaller than organization.privacy.minimumGroupSize is suppressed with no figures returned. Administrators only.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        days: { type: "integer", minimum: 1, maximum: 90, description: "Number of trailing UTC days to evaluate when from/to are omitted (default 30, maximum 90)." },
        from: { type: "number", description: "Start of the reporting period in epoch milliseconds, inclusive." },
        to: { type: "number", description: "End of the reporting period in epoch milliseconds, exclusive." },
        departmentId: { type: "string", minLength: 1, description: "Optional department id cohort filter; enforces minimum group size privacy threshold." },
        includeDescendants: { type: "boolean", description: "When filtering by departmentId, include descendant departments (defaults to true)." },
        groupId: { type: "string", minLength: 1, description: "Optional group id cohort filter; enforces minimum group size privacy threshold." },
        role: { type: "string", enum: [...activityRoleFilters], description: "Optional role cohort filter (all, admins, members); enforces minimum group size privacy threshold when narrowed." },
        byDepartment: { type: "boolean", description: "When true, includes per-department AI feature adoption rows with minimum group size privacy suppression." },
      },
    },
    output: {
      type: "object", additionalProperties: false,
      required: ["workspace", "from", "to", "totalMembers", "truncated"],
      properties: {
        workspace: { type: "string" },
        from: { type: "number" },
        to: { type: "number" },
        totalMembers: { type: "integer", minimum: 0 },
        activeMembers: { type: "integer", minimum: 0 },
        truncated: { type: "boolean" },
        cohort: reportCohortFilterSchema,
        headcount: { type: "integer", minimum: 0 },
        suppressed: { type: "boolean" },
        minimumGroupSize: { type: "integer", minimum: 1 },
        message: { type: "string" },
        apps: { type: "array", items: appAdoptionRowSchema },
        byDepartment: { type: "array", items: departmentAiAdoptionRowSchema },
      },
    },
  },
  activity: {
    ...common, id: "admin.report.activity", kind: "query", effect: "none", idempotent: true, audited: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: ADMIN_REPORT_RESOURCE }],
    description: "Generates an activity report grouped by member or administrator for the caller's organization, filterable by actor id, role (all, admins, members), capability prefix kind, and date range, with optional OWASP CSV-injection-safe CSV export. Administrators only.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        days: { type: "integer", minimum: 1, maximum: 90, description: "Number of trailing UTC days when from/to are omitted (default 30, maximum 90)." },
        from: { type: "number", description: "Start of the reporting period in epoch milliseconds, inclusive." },
        to: { type: "number", description: "End of the reporting period in epoch milliseconds, exclusive." },
        actor: { type: "string", maxLength: 128, description: "Restrict the report to one actor id." },
        role: { type: "string", enum: [...activityRoleFilters], description: "Filter by organization role: all, admins (owners/administrators), or members (non-admin members)." },
        kind: { type: "string", maxLength: 128, description: "Filter to capabilities starting with this prefix, such as drive. or admin." },
        format: { type: "string", enum: ["json", "csv"], description: "Output format: json (default) or csv to include an OWASP-escaped CSV export." },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Maximum number of actor rows to return (default 100)." },
      },
    },
    output: {
      type: "object", additionalProperties: false,
      required: ["workspace", "from", "to", "role", "truncated", "rows"],
      properties: {
        workspace: { type: "string" },
        from: { type: "number" },
        to: { type: "number" },
        role: { type: "string", enum: [...activityRoleFilters] },
        truncated: { type: "boolean" },
        rows: { type: "array", items: actorActivityRowSchema },
        csv: { type: "string" },
        filename: { type: "string" },
        mediaType: { type: "string" },
      },
    },
  },
} satisfies Record<string, CapabilityDefinition>;

export const securityAlertCapabilities = {
  list: {
    ...common, id: "admin.alert.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: ADMIN_ALERT_RESOURCE }],
    description: "Lists security alerts raised for the caller's organization in Alert Center, newest activity first, filterable by status, severity, alert kind and actor id, each carrying pre-computed audit investigation filters. Administrators only.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        status: { type: "string", enum: [...securityAlertStatuses], description: "Filter alerts by triage status: open, acknowledged, resolved or dismissed." },
        severity: { type: "string", enum: [...securityAlertSeverities], description: "Filter alerts by severity: low, medium, high or critical." },
        kind: { type: "string", enum: [...securityAlertKinds], description: "Filter alerts by detection kind." },
        actor: { type: "string", maxLength: 128, description: "Filter alerts associated with a specific actor id." },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum number of alerts to return (default 50)." },
      },
    },
    output: { type: "array", items: securityAlertSchema },
  },
  get: {
    ...common, id: "admin.alert.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: ADMIN_ALERT_RESOURCE, target: "id" }],
    description: "Reads one security alert in the caller's organization by id, including its triage status, assignee, resolution note, event count and direct audit investigation filters. Administrators only.",
    input: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: { id: alertIdSchema },
    },
    output: securityAlertSchema,
  },
  update: {
    ...common, id: "admin.alert.update", kind: "command", effect: "write", idempotent: false, audited: true, requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: ADMIN_ALERT_RESOURCE, target: "id" }],
    description: "Triages a security alert in the caller's organization by updating its status (open, acknowledged, resolved or dismissed), optional assignee and resolution note. Must be performed in person by a signed-in organization administrator, never by a delegated app or agent, and is audited and published as an event.",
    input: {
      type: "object", additionalProperties: false, required: ["id", "status"],
      properties: {
        id: alertIdSchema,
        status: { type: "string", enum: [...securityAlertStatuses], description: "New triage status for the alert." },
        assignee: { type: "string", maxLength: 128, description: "Optional assignee user id or display identifier; pass an empty string to clear." },
        resolutionNote: { type: "string", maxLength: 1000, description: "Optional administrator triage or resolution note." },
      },
    },
    output: securityAlertSchema,
  },
  evaluate: {
    ...common, id: "admin.alert.evaluate", kind: "command", effect: "write", idempotent: true, audited: true, requires: { scopes: ["write"] },
    acts: [{ act: "run_once", resource: ADMIN_ALERT_RESOURCE }],
    description: "Evaluates security detection rules against recent workspace audit records (repeated failed sign-ins, SAML/SSO failures, admin privilege grants, untrusted-domain sharing refusals, mass downloads and data export requests), deduplicating and raising security alerts for the caller's organization. Administrators only.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        windowMinutes: { type: "integer", minimum: 5, maximum: 10080, description: "Lookback window in minutes from the current clock time (default 60, max 10080 for 7 days)." },
      },
    },
    output: {
      type: "object", additionalProperties: false,
      required: ["evaluatedAt", "windowMinutes", "raised", "totalOpen"],
      properties: {
        evaluatedAt: { type: "number" },
        windowMinutes: { type: "integer", minimum: 5 },
        raised: { type: "array", items: securityAlertSchema },
        totalOpen: { type: "integer", minimum: 0 },
      },
    },
  },
} satisfies Record<string, CapabilityDefinition>;

export const securityAlertEvents = {
  raised: {
    type: "admin.alert.raised", version: 1, resource: ADMIN_ALERT_RESOURCE,
    description: "A security alert was raised in Alert Center for the organization.",
    data: {
      type: "object", additionalProperties: false,
      required: ["id", "kind", "severity", "title", "eventCount"],
      properties: {
        id: alertIdSchema,
        kind: { type: "string", enum: [...securityAlertKinds] },
        severity: { type: "string", enum: [...securityAlertSeverities] },
        title: { type: "string" },
        actorId: { type: "string" },
        resourceId: { type: "string" },
        eventCount: { type: "integer", minimum: 1 },
      },
    },
  },
  updated: {
    type: "admin.alert.updated", version: 1, resource: ADMIN_ALERT_RESOURCE,
    description: "An administrator updated the triage status, assignee or resolution note of a security alert.",
    data: {
      type: "object", additionalProperties: false,
      required: ["id", "kind", "status", "previousStatus", "updatedBy"],
      properties: {
        id: alertIdSchema,
        kind: { type: "string", enum: [...securityAlertKinds] },
        status: { type: "string", enum: [...securityAlertStatuses] },
        previousStatus: { type: "string", enum: [...securityAlertStatuses] },
        assignee: { type: "string" },
        updatedBy: { type: "string" },
      },
    },
  },
} satisfies Record<string, EventDefinition>;
