import { API } from "./api.ts";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import { departmentSettingIdSchema, groupSettingIdSchema } from "./configuration.ts";
import type { EventDefinition } from "./event.ts";

/*
 * Part O AIOps (BP63): Correlated operational incidents, 10 operations runbook skills,
 * daily patrol & resource predictions, rich Admin setting context explanation, privilege-based
 * operational routing (`whoCan`), and organization-wide Emergency Stop.
 */

export const ADMIN_INCIDENT_RESOURCE = "admin.incident";
export const ADMIN_PATROL_RESOURCE = "admin.patrol";
export const ADMIN_EMERGENCY_STOP_RESOURCE = "admin.emergencystop";

/** Authenticated GET route so the workspace shell can display the Emergency Stop banner to any signed-in member. */
export const EMERGENCY_STOP_ROUTE = `${API}/emergency-stop`;

/** Default incident correlation window: signals sharing component/root cause within 30 minutes merge into one incident. */
export const DEFAULT_CORRELATION_WINDOW_MS = 30 * 60 * 1000;

/** Threshold for flagging a runbook skill for revision when remediations repeatedly fail (Part O.4). */
export const RUNBOOK_REVISION_MIN_FAILURES = 2;
export const RUNBOOK_REVISION_FAILURE_RATIO = 0.5;

export const incidentSeverities = ["p0", "p1", "p2"] as const;
export type IncidentSeverity = (typeof incidentSeverities)[number];

export const incidentStates = ["open", "investigating", "mitigated", "resolved"] as const;
export type IncidentState = (typeof incidentStates)[number];

/** The operations runbook skills authored under `modules/admin/skills/` (Part O.4, Y.6). */
export const opsRunbookSkills = [
  "ops-certificates",
  "ops-backups",
  "ops-disk-and-storage",
  "ops-mail-delivery",
  "ops-queues-and-workers",
  "ops-data-sync",
  "ops-outside-connections",
  "ops-model-providers",
  "ops-sign-in-anomalies",
  "ops-collaboration",
  "ops-upgrades",
] as const;
export type OpsRunbookSkillId = (typeof opsRunbookSkills)[number];

export interface IncidentEvidenceItem {
  id: string;
  kind: string;
  title: string;
  summary: string;
  source: string;
  observedAt: number;
  alertId?: string;
  metrics?: Record<string, unknown>;
  details?: Record<string, unknown>;
}

export const incidentTimelineKinds = [
  "opened",
  "correlated",
  "acknowledged",
  "assigned",
  "diagnosed",
  "remediation_proposed",
  "remediation_executed",
  "verified",
  "mitigated",
  "resolved",
  "note",
] as const;
export type IncidentTimelineKind = (typeof incidentTimelineKinds)[number];

export interface IncidentTimelineEntry {
  id: string;
  at: number;
  kind: IncidentTimelineKind;
  actorId: string;
  summary: string;
  detail?: Record<string, unknown>;
}

export interface IncidentActionRecord {
  id: string;
  at: number;
  actorId: string;
  runbookSkill: OpsRunbookSkillId;
  stepId: string;
  title: string;
  confirmedBy?: string;
  status: "proposed" | "executed" | "verified" | "failed" | "blocked";
  effectPreview?: string;
  verified: boolean;
  verificationSummary?: string;
  fallbackNextStep?: string;
  error?: string;
}

export interface Incident {
  id: string;
  workspaceId: string;
  title: string;
  severity: IncidentSeverity;
  state: IncidentState;
  component: string;
  requiredPrivilege: string;
  ownerUserId?: string;
  routedUserIds?: string[];
  runbookSkill: OpsRunbookSkillId;
  correlationKey: string;
  diagnosisSummary?: string;
  timeline: IncidentTimelineEntry[];
  evidence: IncidentEvidenceItem[];
  actions: IncidentActionRecord[];
  linkedAlertIds: string[];
  createdAt: number;
  updatedAt: number;
  resolvedAt?: number;
  resolvedBy?: string;
}

export interface IncidentSignalInput {
  kind: string;
  component?: string;
  title: string;
  summary?: string;
  severity?: IncidentSeverity;
  occurredAt?: number;
  alertId?: string;
  source?: string;
  metrics?: Record<string, unknown>;
  details?: Record<string, unknown>;
  requiredPrivilege?: string;
  correlationKey?: string;
}

export interface RunbookEffectivenessStat {
  workspaceId: string;
  runbookSkill: OpsRunbookSkillId;
  attempts: number;
  successes: number;
  failures: number;
  successRate: number;
  revisionProposedAt?: number;
  updatedAt: number;
}

export interface DiagnosisCheckResult {
  id: string;
  title: string;
  status: "pass" | "warn" | "fail" | "skipped";
  summary: string;
  detail?: Record<string, unknown>;
}

export interface RemediationStepProposal {
  stepId: string;
  title: string;
  effectPreview: string;
  capability?: string;
  requiresConfirmation: true;
  verifyCheck: string;
  fallbackNextStep: string;
}

export interface IncidentDiagnosisResult {
  incident: Incident;
  runbookSkill: OpsRunbookSkillId;
  requiredPrivilege: string;
  readOnlyChecks: DiagnosisCheckResult[];
  likelyCauses: string[];
  proposedPlan: RemediationStepProposal[];
  /** Whether the organization has at least one configured AI model (BP70 / Part P.3). */
  modelConfigured?: boolean;
  /** Whether AI secretary-assisted diagnosis is available for this incident. */
  secretaryDiagnosisAvailable?: boolean;
  /** Deterministic notice shown when secretary diagnosis is absent because no model is configured. */
  secretaryDiagnosisNote?: string;
  runbookStats?: RunbookEffectivenessStat;
}

export interface IncidentRemediationResult {
  incident: Incident;
  action: IncidentActionRecord;
  verified: boolean;
  verificationSummary: string;
  fallbackNextStep?: string;
  runbookStats: RunbookEffectivenessStat;
  revisionProposed: boolean;
}

export interface PatrolCheckResult {
  id: string;
  area: string;
  status: "ok" | "warning" | "critical";
  title: string;
  summary: string;
  requiredPrivilege: string;
  runbookSkill: OpsRunbookSkillId;
  routedUserIds: string[];
  detail?: Record<string, unknown>;
}

export interface PatrolPrediction {
  id: string;
  kind: "disk_full" | "certificate_expiry" | "budget_exhaustion" | "queue_backlog";
  title: string;
  summary: string;
  daysRemaining: number;
  projectedAt: string;
  requiredPrivilege: string;
  runbookSkill: OpsRunbookSkillId;
  routedUserIds: string[];
  severity: IncidentSeverity;
  detail?: Record<string, unknown>;
}

export type PatrolRunStatus = "ok" | "warnings" | "incidents_opened" | "paused_emergency_stop";

export interface PatrolRun {
  id: string;
  workspaceId: string;
  ranAt: number;
  checks: PatrolCheckResult[];
  predictions: PatrolPrediction[];
  incidentsOpened: number;
  status: PatrolRunStatus;
}

export interface EmergencyStopState {
  workspaceId: string;
  active: boolean;
  reason?: string;
  activatedBy?: string;
  activatedAt?: number;
  liftedBy?: string;
  liftedAt?: number;
  updatedAt: number;
}

export interface SettingExplanationLayer {
  layer: string;
  scopeId?: string;
  value?: unknown;
  set?: boolean;
  lock?: string;
  active: boolean;
  note: string;
}

export interface SettingExplanation {
  key: string;
  label: string;
  description: string;
  module: string;
  scope: "organization" | "department" | "group" | "user";
  effectiveValue?: unknown;
  effectiveSet?: boolean;
  effectiveSource: string;
  sourceDepartment?: string;
  sourceGroups?: string[];
  sourceGroupRank?: number;
  locked: boolean;
  lockLayer?: string;
  lockReason?: string;
  lockDepartmentId?: string;
  lockGroupId?: string;
  floor: boolean;
  narrows: boolean;
  ownValue?: unknown;
  ownVersion?: number;
  overridden: boolean;
  reason: string;
  layers: SettingExplanationLayer[];
}

export interface CorrelateSignalsResult {
  incident: Incident;
  created: boolean;
  correlatedCount: number;
  routedUserIds: string[];
  notifiedUserIds: string[];
}

// JSON Schemas

const freeObject: JsonSchema = { type: "object", additionalProperties: true };
const anything: JsonSchema = { description: "Any JSON value." };

const evidenceItemSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "kind", "title", "summary", "source", "observedAt"],
  properties: {
    id: { type: "string" },
    kind: { type: "string" },
    title: { type: "string" },
    summary: { type: "string" },
    source: { type: "string" },
    observedAt: { type: "integer" },
    alertId: { type: "string" },
    metrics: freeObject,
    details: freeObject,
  },
};

const timelineEntrySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "at", "kind", "actorId", "summary"],
  properties: {
    id: { type: "string" },
    at: { type: "integer" },
    kind: { enum: [...incidentTimelineKinds] },
    actorId: { type: "string" },
    summary: { type: "string" },
    detail: freeObject,
  },
};

const actionRecordSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "at", "actorId", "runbookSkill", "stepId", "title", "status", "verified"],
  properties: {
    id: { type: "string" },
    at: { type: "integer" },
    actorId: { type: "string" },
    runbookSkill: { enum: [...opsRunbookSkills] },
    stepId: { type: "string" },
    title: { type: "string" },
    confirmedBy: { type: "string" },
    status: { enum: ["proposed", "executed", "verified", "failed", "blocked"] },
    effectPreview: { type: "string" },
    verified: { type: "boolean" },
    verificationSummary: { type: "string" },
    fallbackNextStep: { type: "string" },
    error: { type: "string" },
  },
};

export const incidentSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id", "workspaceId", "title", "severity", "state", "component",
    "requiredPrivilege", "runbookSkill", "correlationKey",
    "timeline", "evidence", "actions", "linkedAlertIds", "createdAt", "updatedAt",
  ],
  properties: {
    id: { type: "string" },
    workspaceId: { type: "string" },
    title: { type: "string" },
    severity: { enum: [...incidentSeverities] },
    state: { enum: [...incidentStates] },
    component: { type: "string" },
    requiredPrivilege: { type: "string" },
    ownerUserId: { type: "string" },
    routedUserIds: { type: "array", items: { type: "string" } },
    runbookSkill: { enum: [...opsRunbookSkills] },
    correlationKey: { type: "string" },
    diagnosisSummary: { type: "string" },
    timeline: { type: "array", items: timelineEntrySchema },
    evidence: { type: "array", items: evidenceItemSchema },
    actions: { type: "array", items: actionRecordSchema },
    linkedAlertIds: { type: "array", items: { type: "string" } },
    createdAt: { type: "integer" },
    updatedAt: { type: "integer" },
    resolvedAt: { type: "integer" },
    resolvedBy: { type: "string" },
  },
};

const runbookStatsSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["workspaceId", "runbookSkill", "attempts", "successes", "failures", "successRate", "updatedAt"],
  properties: {
    workspaceId: { type: "string" },
    runbookSkill: { enum: [...opsRunbookSkills] },
    attempts: { type: "integer" },
    successes: { type: "integer" },
    failures: { type: "integer" },
    successRate: { type: "number" },
    revisionProposedAt: { type: "integer" },
    updatedAt: { type: "integer" },
  },
};

const diagnosisCheckSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "title", "status", "summary"],
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    status: { enum: ["pass", "warn", "fail", "skipped"] },
    summary: { type: "string" },
    detail: freeObject,
  },
};

const remediationProposalSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["stepId", "title", "effectPreview", "requiresConfirmation", "verifyCheck", "fallbackNextStep"],
  properties: {
    stepId: { type: "string" },
    title: { type: "string" },
    effectPreview: { type: "string" },
    capability: { type: "string" },
    requiresConfirmation: { const: true },
    verifyCheck: { type: "string" },
    fallbackNextStep: { type: "string" },
  },
};

const signalInputSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "title"],
  properties: {
    kind: { type: "string", minLength: 1, maxLength: 120, description: "Signal kind, such as mail.bounce_spike, mail.tls_expiring, mail.dns_dkim_changed, disk.usage_high, certificate.expiring, backup.failed, queue.depth_high, data_sync.error, model.provider_error, signin.anomaly, collaboration.session_error, or upgrade.failed." },
    component: { type: "string", minLength: 1, maxLength: 120, description: "Optional workspace component name (inferred from signal kind when omitted)." },
    title: { type: "string", minLength: 1, maxLength: 240, description: "Short summary of the observed operational signal." },
    summary: { type: "string", maxLength: 2000, description: "Detailed observation for the incident evidence log." },
    severity: { enum: [...incidentSeverities], description: "Optional signal priority level (p0, p1, or p2)." },
    occurredAt: { type: "integer", minimum: 0, description: "Observation epoch timestamp in milliseconds." },
    alertId: { type: "string", maxLength: 120, description: "Optional linked Security Alert Center alert ID." },
    source: { type: "string", maxLength: 120, description: "Origin of the signal (monitoring, alert_center, patrol, mail, audit)." },
    metrics: { ...freeObject, description: "Structured numeric or operational measurements attached to the signal." },
    details: { ...freeObject, description: "Additional non-secret structured evidence fields." },
    requiredPrivilege: { type: "string", maxLength: 120, description: "Optional override of the declared privilege required to handle this incident." },
    correlationKey: { type: "string", maxLength: 200, description: "Optional explicit correlation key." },
  },
};

const patrolCheckSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "area", "status", "title", "summary", "requiredPrivilege", "runbookSkill", "routedUserIds"],
  properties: {
    id: { type: "string" },
    area: { type: "string" },
    status: { enum: ["ok", "warning", "critical"] },
    title: { type: "string" },
    summary: { type: "string" },
    requiredPrivilege: { type: "string" },
    runbookSkill: { enum: [...opsRunbookSkills] },
    routedUserIds: { type: "array", items: { type: "string" } },
    detail: freeObject,
  },
};

const patrolPredictionSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "kind", "title", "summary", "daysRemaining", "projectedAt", "requiredPrivilege", "runbookSkill", "routedUserIds", "severity"],
  properties: {
    id: { type: "string" },
    kind: { enum: ["disk_full", "certificate_expiry", "budget_exhaustion", "queue_backlog"] },
    title: { type: "string" },
    summary: { type: "string" },
    daysRemaining: { type: "number" },
    projectedAt: { type: "string" },
    requiredPrivilege: { type: "string" },
    runbookSkill: { enum: [...opsRunbookSkills] },
    routedUserIds: { type: "array", items: { type: "string" } },
    severity: { enum: [...incidentSeverities] },
    detail: freeObject,
  },
};

export const patrolRunSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "workspaceId", "ranAt", "checks", "predictions", "incidentsOpened", "status"],
  properties: {
    id: { type: "string" },
    workspaceId: { type: "string" },
    ranAt: { type: "integer" },
    checks: { type: "array", items: patrolCheckSchema },
    predictions: { type: "array", items: patrolPredictionSchema },
    incidentsOpened: { type: "integer" },
    status: { enum: ["ok", "warnings", "incidents_opened", "paused_emergency_stop"] },
  },
};

export const emergencyStopSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["workspaceId", "active", "updatedAt"],
  properties: {
    workspaceId: { type: "string" },
    active: { type: "boolean" },
    reason: { type: "string" },
    activatedBy: { type: "string" },
    activatedAt: { type: "integer" },
    liftedBy: { type: "string" },
    liftedAt: { type: "integer" },
    updatedAt: { type: "integer" },
  },
};

const settingExplanationSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["key", "label", "description", "module", "scope", "effectiveSource", "locked", "floor", "narrows", "overridden", "reason", "layers"],
  properties: {
    key: { type: "string" },
    label: { type: "string" },
    description: { type: "string" },
    module: { type: "string" },
    scope: { enum: ["organization", "department", "group", "user"] },
    effectiveValue: anything,
    effectiveSet: { type: "boolean" },
    effectiveSource: { type: "string" },
    sourceDepartment: { type: "string" },
    sourceGroups: { type: "array", items: { type: "string" } },
    sourceGroupRank: { type: "integer" },
    locked: { type: "boolean" },
    lockLayer: { type: "string" },
    lockReason: { type: "string" },
    lockDepartmentId: { type: "string" },
    lockGroupId: { type: "string" },
    floor: { type: "boolean" },
    narrows: { type: "boolean" },
    ownValue: anything,
    ownVersion: { type: "integer" },
    overridden: { type: "boolean" },
    reason: { type: "string" },
    layers: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["layer", "active", "note"],
        properties: {
          layer: { type: "string" },
          scopeId: { type: "string" },
          value: anything,
          set: { type: "boolean" },
          lock: { type: "string" },
          active: { type: "boolean" },
          note: { type: "string" },
        },
      },
    },
  },
};

const common = {
  version: 1,
  module: "admin",
  channels: ["http", "cli"] as const,
  leftOut: administrationLeftOut,
  openWorld: false,
  execution: "inline" as const,
  administrative: true as const,
};

/** All 14 AIOps administrative capabilities (Part O.3 to O.6). */
export const aiopsCapabilities = {
  incidentList: {
    ...common,
    id: "admin.incident.list",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: ADMIN_INCIDENT_RESOURCE }],
    description: "Lists correlated operational incidents in the caller's organization that match the caller's administrative privileges, optionally filtered by state, severity, component, or owner.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        state: { enum: [...incidentStates], description: "Filter by incident lifecycle state (open, investigating, mitigated, resolved)." },
        severity: { enum: [...incidentSeverities], description: "Filter by priority level (p0, p1, p2)." },
        component: { type: "string", maxLength: 120, description: "Filter by affected component." },
        ownerUserId: { type: "string", maxLength: 120, description: "Filter by assigned owner user ID." },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum number of incidents to return (default 50)." },
      },
    },
    output: { type: "array", items: incidentSchema },
  } satisfies CapabilityDefinition,

  incidentGet: {
    ...common,
    id: "admin.incident.get",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: ADMIN_INCIDENT_RESOURCE }],
    description: "Reads one correlated operational incident by ID, including its full timeline, correlated evidence, secretary diagnosis, remediation action history, and runbook effectiveness statistics.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "string", minLength: 1, maxLength: 120, description: "Incident identifier." },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["incident"],
      properties: {
        incident: incidentSchema,
        runbookStats: runbookStatsSchema,
      },
    },
  } satisfies CapabilityDefinition,

  incidentAcknowledge: {
    ...common,
    id: "admin.incident.acknowledge",
    kind: "command",
    effect: "write",
    idempotent: true,
    audited: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: ADMIN_INCIDENT_RESOURCE }],
    description: "Acknowledges an open operational incident, transitioning it to investigating, recording the caller on its timeline, and publishing admin.incident.changed.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "string", minLength: 1, maxLength: 120, description: "Incident identifier." },
        note: { type: "string", maxLength: 1000, description: "Optional acknowledgement note added to the incident timeline." },
      },
    },
    output: incidentSchema,
  } satisfies CapabilityDefinition,

  incidentAssign: {
    ...common,
    id: "admin.incident.assign",
    kind: "command",
    effect: "write",
    idempotent: true,
    audited: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "assign", resource: ADMIN_INCIDENT_RESOURCE }],
    description: "Assigns an operational incident to an active organization member who holds the incident's required administrative privilege, records the transfer on its timeline, and publishes admin.incident.changed.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["id", "ownerUserId"],
      properties: {
        id: { type: "string", minLength: 1, maxLength: 120, description: "Incident identifier." },
        ownerUserId: { type: "string", minLength: 1, maxLength: 120, description: "Active organization member user ID to assign as incident owner." },
        note: { type: "string", maxLength: 1000, description: "Optional hand-off note." },
      },
    },
    output: incidentSchema,
  } satisfies CapabilityDefinition,

  incidentResolve: {
    ...common,
    id: "admin.incident.resolve",
    kind: "command",
    effect: "write",
    idempotent: true,
    audited: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: ADMIN_INCIDENT_RESOURCE }],
    description: "Marks an operational incident as resolved (or mitigated when specified), records the resolution summary and resolver on its timeline, and publishes admin.incident.resolved or admin.incident.changed.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "string", minLength: 1, maxLength: 120, description: "Incident identifier." },
        state: { enum: ["mitigated", "resolved"], description: "Target state: resolved (default) or mitigated." },
        summary: { type: "string", maxLength: 2000, description: "Optional resolution or mitigation summary." },
      },
    },
    output: incidentSchema,
  } satisfies CapabilityDefinition,

  incidentCorrelate: {
    ...common,
    id: "admin.incident.correlate",
    kind: "command",
    effect: "write",
    idempotent: false,
    audited: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "create", resource: ADMIN_INCIDENT_RESOURCE }],
    description: "Ingests one or more operational signals and correlates related signals within the configured time window sharing a component or root cause into one unified incident routed strictly to holders of the required privilege via admin.whoCan.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["signals"],
      properties: {
        signals: { type: "array", minItems: 1, maxItems: 50, items: signalInputSchema, description: "One or more operational signals to ingest and correlate." },
        windowMinutes: { type: "integer", minimum: 1, maximum: 1440, description: "Correlation window in minutes (default 30)." },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["incident", "created", "correlatedCount", "routedUserIds", "notifiedUserIds"],
      properties: {
        incident: incidentSchema,
        created: { type: "boolean" },
        correlatedCount: { type: "integer" },
        routedUserIds: { type: "array", items: { type: "string" } },
        notifiedUserIds: { type: "array", items: { type: "string" } },
      },
    },
  } satisfies CapabilityDefinition,

  incidentDiagnose: {
    ...common,
    id: "admin.incident.diagnose",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: ADMIN_INCIDENT_RESOURCE }],
    description: "Runs the incident's operations runbook read-only diagnostic checks without asking, identifies likely root causes, and returns a human-confirmed remediation plan with effect previews and verification steps.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "string", minLength: 1, maxLength: 120, description: "Incident identifier to diagnose." },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["incident", "runbookSkill", "requiredPrivilege", "readOnlyChecks", "likelyCauses", "proposedPlan"],
      properties: {
        incident: incidentSchema,
        runbookSkill: { enum: [...opsRunbookSkills] },
        requiredPrivilege: { type: "string" },
        readOnlyChecks: { type: "array", items: diagnosisCheckSchema },
        likelyCauses: { type: "array", items: { type: "string" } },
        proposedPlan: { type: "array", items: remediationProposalSchema },
        modelConfigured: { type: "boolean" },
        secretaryDiagnosisAvailable: { type: "boolean" },
        secretaryDiagnosisNote: { type: "string" },
        runbookStats: runbookStatsSchema,
      },
    },
  } satisfies CapabilityDefinition,

  incidentRemediate: {
    ...common,
    id: "admin.incident.remediate",
    kind: "command",
    effect: "write",
    idempotent: false,
    audited: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: ADMIN_INCIDENT_RESOURCE }],
    description: "Executes a human-confirmed remediation step from the incident's runbook, runs post-action verification, updates runbook effectiveness statistics, proposes runbook revision on repeated failures, and refuses execution when Emergency Stop is active.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["id", "stepId", "confirmed"],
      properties: {
        id: { type: "string", minLength: 1, maxLength: 120, description: "Incident identifier." },
        stepId: { type: "string", minLength: 1, maxLength: 120, description: "Identifier of the proposed remediation step from admin.incident.diagnose." },
        confirmed: { type: "boolean", description: "Must be true after explicit human confirmation of the plan." },
        note: { type: "string", maxLength: 1000, description: "Optional confirmation note or operator remark." },
        stepInput: { ...freeObject, description: "Optional structured parameters passed to the runbook step's executable capability." },
        verificationOutcome: { enum: ["auto", "pass", "fail"], description: "Post-action recovery verification mode (default auto executes real capabilities and live probes; explicit pass/fail is honored only in testing mode)." },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["incident", "action", "verified", "verificationSummary", "runbookStats", "revisionProposed"],
      properties: {
        incident: incidentSchema,
        action: actionRecordSchema,
        verified: { type: "boolean" },
        verificationSummary: { type: "string" },
        fallbackNextStep: { type: "string" },
        runbookStats: runbookStatsSchema,
        revisionProposed: { type: "boolean" },
      },
    },
  } satisfies CapabilityDefinition,

  patrolRun: {
    ...common,
    id: "admin.patrol.run",
    kind: "command",
    effect: "write",
    idempotent: false,
    audited: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "run_once", resource: ADMIN_PATROL_RESOURCE }],
    description: "Runs the AIOps daily operational patrol checking backups, TLS certificates (>14 days), disk capacity and linear growth projections, queue depth, failed flows, data sync errors, and model spend against budgets; routes predictive items strictly by privilege and pauses when Emergency Stop is active.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        diskSamples: {
          type: "array",
          maxItems: 30,
          description: "Optional historical disk usage samples ({ at, usedBytes, totalBytes }) for linear full-disk date projection.",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["at", "usedBytes", "totalBytes"],
            properties: {
              at: { type: "integer", minimum: 0 },
              usedBytes: { type: "number", minimum: 0 },
              totalBytes: { type: "number", minimum: 1 },
            },
          },
        },
        certificateDaysRemaining: { type: "number", minimum: 0, description: "Optional observed TLS certificate days remaining for patrol evaluation." },
        backupAgeHours: { type: "number", minimum: 0, description: "Optional hours since last verified backup." },
        failedFlows: { type: "integer", minimum: 0, description: "Optional count of failed automation flow runs in the patrol window." },
        syncErrors: { type: "integer", minimum: 0, description: "Optional count of data sync errors in the patrol window." },
        budgetUsageRatio: { type: "number", minimum: 0, maximum: 10, description: "Optional model spend ratio against monthly budget (e.g. 0.92 for 92%)." },
        openIncidents: { type: "boolean", description: "Whether patrol warnings/predictions automatically open correlated incidents (default true when Emergency Stop is inactive)." },
      },
    },
    output: patrolRunSchema,
  } satisfies CapabilityDefinition,

  patrolList: {
    ...common,
    id: "admin.patrol.list",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: ADMIN_PATROL_RESOURCE }],
    description: "Lists recent AIOps daily patrol runs for the organization, newest first, including check statuses, resource exhaustion predictions, and opened incident counts.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Maximum number of patrol runs to return (default 20)." },
      },
    },
    output: { type: "array", items: patrolRunSchema },
  } satisfies CapabilityDefinition,

  emergencyStopGet: {
    ...common,
    id: "admin.emergencystop.get",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: ADMIN_EMERGENCY_STOP_RESOURCE }],
    description: "Reads the organization-wide Emergency Stop state showing whether all proactive Workspace Agent wakes and automatic AIOps remediations are currently paused, with actor, timestamp, and reason.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: emergencyStopSchema,
  } satisfies CapabilityDefinition,

  emergencyStopActivate: {
    ...common,
    id: "admin.emergencystop.activate",
    kind: "command",
    effect: "write",
    idempotent: true,
    audited: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "enable", resource: ADMIN_EMERGENCY_STOP_RESOURCE }],
    description: "Activates the organization-wide Emergency Stop, immediately pausing all proactive Workspace Agent wakes and blocking automatic AIOps patrol and remediation actions until lifted. Restricted strictly to Super administrators and the Security role.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["reason"],
      properties: {
        reason: { type: "string", minLength: 1, maxLength: 500, description: "Clear operational reason why Emergency Stop is being activated." },
      },
    },
    output: emergencyStopSchema,
  } satisfies CapabilityDefinition,

  emergencyStopLift: {
    ...common,
    id: "admin.emergencystop.lift",
    kind: "command",
    effect: "write",
    idempotent: true,
    audited: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "disable", resource: ADMIN_EMERGENCY_STOP_RESOURCE }],
    description: "Lifts the organization-wide Emergency Stop so proactive Workspace Agent wakes and AIOps patrol/remediation actions may resume. Restricted strictly to Super administrators and the Security role.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        note: { type: "string", maxLength: 500, description: "Optional note describing why normal autonomous operations are resuming." },
      },
    },
    output: emergencyStopSchema,
  } satisfies CapabilityDefinition,

  explainSetting: {
    ...common,
    id: "admin.context.explainSetting",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "admin.setting" }],
    description: "Explains why a specific workspace setting does or does not apply at the organization, department, group, or user layer, returning its exact effective value, source layer, lock state, lock reason, safety floor, and layer-by-layer trace.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["key"],
      properties: {
        key: { type: "string", minLength: 1, maxLength: 200, description: "Configuration setting key, such as files.maxUploadMegabytes or copilot.agentAutonomy." },
        scope: { enum: ["organization", "department", "group", "user"], description: "Target layer being inspected (defaults to department if departmentId is set, group if groupId is set, user if userId is set, else organization)." },
        departmentId: departmentSettingIdSchema,
        groupId: groupSettingIdSchema,
        userId: { type: "string", minLength: 1, maxLength: 120, description: "Optional member user ID to inspect effective user-level policy resolution." },
      },
    },
    output: settingExplanationSchema,
  } satisfies CapabilityDefinition,
} as const;

/** The 3 exact declared AIOps incident events published via outbox inside `atomically(...)` (Part O.3). */
export const aiopsEvents = {
  opened: {
    type: "admin.incident.opened",
    version: 1,
    resource: ADMIN_INCIDENT_RESOURCE,
    description: "A new correlated operational incident was opened and routed to holders of its required administrative privilege.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["id", "title", "severity", "component", "requiredPrivilege", "runbookSkill", "correlationKey"],
      properties: {
        id: { type: "string", description: "Incident ID." },
        title: { type: "string", description: "Incident title." },
        severity: { enum: [...incidentSeverities], description: "Incident priority (p0, p1, p2)." },
        component: { type: "string", description: "Affected workspace component." },
        requiredPrivilege: { type: "string", description: "Declared privilege governing routing and handling." },
        ownerUserId: { type: "string", description: "Assigned incident owner user ID, when resolved." },
        runbookSkill: { enum: [...opsRunbookSkills], description: "Associated operations runbook skill." },
        correlationKey: { type: "string", description: "Correlation key grouping signals." },
        signalCount: { type: "integer", description: "Number of correlated evidence signals." },
      },
    },
  } satisfies EventDefinition,

  changed: {
    type: "admin.incident.changed",
    version: 1,
    resource: ADMIN_INCIDENT_RESOURCE,
    description: "An operational incident was updated with correlated evidence, acknowledgement, reassignment, diagnosis, mitigation, or a remediation action.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["id", "change", "state", "severity"],
      properties: {
        id: { type: "string", description: "Incident ID." },
        change: { enum: ["correlated", "acknowledged", "assigned", "diagnosed", "remediated", "mitigated"], description: "What changed on the incident." },
        state: { enum: [...incidentStates], description: "Current incident state." },
        severity: { enum: [...incidentSeverities], description: "Current incident priority." },
        ownerUserId: { type: "string", description: "Current assigned incident owner user ID." },
        actorId: { type: "string", description: "Actor who triggered the change." },
        summary: { type: "string", description: "Human-readable change summary." },
      },
    },
  } satisfies EventDefinition,

  resolved: {
    type: "admin.incident.resolved",
    version: 1,
    resource: ADMIN_INCIDENT_RESOURCE,
    description: "An operational incident was resolved after recovery or operator confirmation.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["id", "component", "runbookSkill", "resolvedBy", "resolvedAt"],
      properties: {
        id: { type: "string", description: "Incident ID." },
        component: { type: "string", description: "Affected workspace component." },
        runbookSkill: { enum: [...opsRunbookSkills], description: "Associated operations runbook skill." },
        resolvedBy: { type: "string", description: "User ID of the administrator who resolved the incident." },
        resolvedAt: { type: "integer", description: "Resolution epoch timestamp in milliseconds." },
        summary: { type: "string", description: "Resolution summary." },
      },
    },
  } satisfies EventDefinition,

  emergencyStopChanged: {
    type: "admin.emergencystop.changed",
    version: 1,
    resource: ADMIN_EMERGENCY_STOP_RESOURCE,
    description: "Organization-wide Emergency Stop was activated or lifted by an authorized administrator.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["active", "at"],
      properties: {
        active: { type: "boolean", description: "Whether Emergency Stop is now active." },
        at: { type: "integer", description: "Change epoch timestamp in milliseconds." },
      },
    },
  } satisfies EventDefinition,
} as const;
