import type {
  EmergencyStopState,
  Incident,
  IncidentActionRecord,
  IncidentEvidenceItem,
  IncidentSeverity,
  IncidentState,
  IncidentTimelineEntry,
  OpsRunbookSkillId,
  PatrolCheckResult,
  PatrolPrediction,
  PatrolRun,
  PatrolRunStatus,
  RunbookEffectivenessStat,
} from "@open-workspace/core/aiops";
import type { Migration } from "./migration.ts";

/*
 * BP63: Part O AIOps (migrations 660–664, strictly additive).
 * Every table carries transitive ON DELETE CASCADE from `workspaces(id)`.
 */

const migration660 = (big: string) => `
  CREATE TABLE admin_incidents (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('p0', 'p1', 'p2')),
    state TEXT NOT NULL CHECK (state IN ('open', 'investigating', 'mitigated', 'resolved')),
    component TEXT NOT NULL,
    required_privilege TEXT NOT NULL,
    owner_user_id TEXT,
    runbook_skill TEXT NOT NULL,
    correlation_key TEXT NOT NULL,
    diagnosis_summary TEXT,
    timeline_json TEXT NOT NULL,
    evidence_json TEXT NOT NULL,
    actions_json TEXT NOT NULL,
    linked_alert_ids_json TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    resolved_at ${big},
    resolved_by TEXT,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX idx_admin_incidents_workspace_state ON admin_incidents (workspace_id, state, updated_at DESC, id ASC);
  CREATE INDEX idx_admin_incidents_workspace_corr ON admin_incidents (workspace_id, correlation_key, updated_at DESC);
`;

const migration661 = (big: string) => `
  CREATE TABLE admin_incident_runbook_stats (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    runbook_skill TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    successes INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0,
    revision_proposed_at ${big},
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, runbook_skill)
  );
`;

const migration662 = (big: string) => `
  CREATE TABLE admin_patrol_runs (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    ran_at ${big} NOT NULL,
    checks_json TEXT NOT NULL,
    predictions_json TEXT NOT NULL,
    incidents_opened INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN ('ok', 'warnings', 'incidents_opened', 'paused_emergency_stop')),
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX idx_admin_patrol_runs_workspace_ran ON admin_patrol_runs (workspace_id, ran_at DESC, id ASC);
`;

const migration663 = (big: string) => `
  CREATE TABLE admin_emergency_stops (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    active INTEGER NOT NULL DEFAULT 0,
    reason TEXT,
    activated_by TEXT,
    activated_at ${big},
    lifted_by TEXT,
    lifted_at ${big},
    updated_at ${big} NOT NULL
  );
`;

const migration664 = () => `
  ALTER TABLE admin_incidents ADD COLUMN routed_user_ids_json TEXT NOT NULL DEFAULT '[]';
  CREATE INDEX idx_admin_incidents_workspace_priv ON admin_incidents (workspace_id, required_privilege, state);
`;

export const aiopsMigrations: Migration[] = [
  { id: 660, name: "admin: correlated operational incidents (BP63 Part O)", sqlite: migration660("INTEGER"), postgres: migration660("BIGINT") },
  { id: 661, name: "admin: operations runbook effectiveness stats (BP63 Part O)", sqlite: migration661("INTEGER"), postgres: migration661("BIGINT") },
  { id: 662, name: "admin: daily patrol runs and predictions (BP63 Part O)", sqlite: migration662("INTEGER"), postgres: migration662("BIGINT") },
  { id: 663, name: "admin: organization-wide emergency stop state (BP63 Part O)", sqlite: migration663("INTEGER"), postgres: migration663("BIGINT") },
  { id: 664, name: "admin: incident privilege routing recipients and index (BP63 Part O)", sqlite: migration664(), postgres: migration664() },
];

export const aiopsTables = [
  "admin_incidents",
  "admin_incident_runbook_stats",
  "admin_patrol_runs",
  "admin_emergency_stops",
] as const;

export interface IncidentRow {
  id: string;
  workspace_id: string;
  title: string;
  severity: string;
  state: string;
  component: string;
  required_privilege: string;
  owner_user_id: string | null;
  routed_user_ids_json: string;
  runbook_skill: string;
  correlation_key: string;
  diagnosis_summary: string | null;
  timeline_json: string;
  evidence_json: string;
  actions_json: string;
  linked_alert_ids_json: string;
  created_at: number | string;
  updated_at: number | string;
  resolved_at: number | string | null;
  resolved_by: string | null;
}

export const incidentColumns = [
  "id",
  "workspace_id",
  "title",
  "severity",
  "state",
  "component",
  "required_privilege",
  "owner_user_id",
  "routed_user_ids_json",
  "runbook_skill",
  "correlation_key",
  "diagnosis_summary",
  "timeline_json",
  "evidence_json",
  "actions_json",
  "linked_alert_ids_json",
  "created_at",
  "updated_at",
  "resolved_at",
  "resolved_by",
] as const;

export function incidentFromRow(row: IncidentRow): Incident {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    title: row.title,
    severity: row.severity as IncidentSeverity,
    state: row.state as IncidentState,
    component: row.component,
    requiredPrivilege: row.required_privilege,
    ...(row.owner_user_id ? { ownerUserId: row.owner_user_id } : {}),
    routedUserIds: JSON.parse(row.routed_user_ids_json || "[]") as string[],
    runbookSkill: row.runbook_skill as OpsRunbookSkillId,
    correlationKey: row.correlation_key,
    ...(row.diagnosis_summary ? { diagnosisSummary: row.diagnosis_summary } : {}),
    timeline: JSON.parse(row.timeline_json) as IncidentTimelineEntry[],
    evidence: JSON.parse(row.evidence_json) as IncidentEvidenceItem[],
    actions: JSON.parse(row.actions_json) as IncidentActionRecord[],
    linkedAlertIds: JSON.parse(row.linked_alert_ids_json) as string[],
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    ...(row.resolved_at !== null && row.resolved_at !== undefined ? { resolvedAt: Number(row.resolved_at) } : {}),
    ...(row.resolved_by ? { resolvedBy: row.resolved_by } : {}),
  };
}

export function incidentValues(incident: Incident): unknown[] {
  return [
    incident.id,
    incident.workspaceId,
    incident.title,
    incident.severity,
    incident.state,
    incident.component,
    incident.requiredPrivilege,
    incident.ownerUserId ?? null,
    JSON.stringify(incident.routedUserIds ?? []),
    incident.runbookSkill,
    incident.correlationKey,
    incident.diagnosisSummary ?? null,
    JSON.stringify(incident.timeline),
    JSON.stringify(incident.evidence),
    JSON.stringify(incident.actions),
    JSON.stringify(incident.linkedAlertIds),
    incident.createdAt,
    incident.updatedAt,
    incident.resolvedAt ?? null,
    incident.resolvedBy ?? null,
  ];
}

export interface RunbookStatRow {
  workspace_id: string;
  runbook_skill: string;
  attempts: number | string;
  successes: number | string;
  failures: number | string;
  revision_proposed_at: number | string | null;
  updated_at: number | string;
}

export const runbookStatColumns = [
  "workspace_id",
  "runbook_skill",
  "attempts",
  "successes",
  "failures",
  "revision_proposed_at",
  "updated_at",
] as const;

export function runbookStatFromRow(row: RunbookStatRow): RunbookEffectivenessStat {
  const attempts = Number(row.attempts);
  const successes = Number(row.successes);
  const failures = Number(row.failures);
  return {
    workspaceId: row.workspace_id,
    runbookSkill: row.runbook_skill as OpsRunbookSkillId,
    attempts,
    successes,
    failures,
    successRate: attempts > 0 ? Number((successes / attempts).toFixed(4)) : 1,
    ...(row.revision_proposed_at !== null && row.revision_proposed_at !== undefined
      ? { revisionProposedAt: Number(row.revision_proposed_at) }
      : {}),
    updatedAt: Number(row.updated_at),
  };
}

export function runbookStatValues(stat: RunbookEffectivenessStat): unknown[] {
  return [
    stat.workspaceId,
    stat.runbookSkill,
    stat.attempts,
    stat.successes,
    stat.failures,
    stat.revisionProposedAt ?? null,
    stat.updatedAt,
  ];
}

export interface PatrolRunRow {
  id: string;
  workspace_id: string;
  ran_at: number | string;
  checks_json: string;
  predictions_json: string;
  incidents_opened: number | string;
  status: string;
}

export const patrolRunColumns = [
  "id",
  "workspace_id",
  "ran_at",
  "checks_json",
  "predictions_json",
  "incidents_opened",
  "status",
] as const;

export function patrolRunFromRow(row: PatrolRunRow): PatrolRun {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    ranAt: Number(row.ran_at),
    checks: JSON.parse(row.checks_json) as PatrolCheckResult[],
    predictions: JSON.parse(row.predictions_json) as PatrolPrediction[],
    incidentsOpened: Number(row.incidents_opened),
    status: row.status as PatrolRunStatus,
  };
}

export function patrolRunValues(run: PatrolRun): unknown[] {
  return [
    run.id,
    run.workspaceId,
    run.ranAt,
    JSON.stringify(run.checks),
    JSON.stringify(run.predictions),
    run.incidentsOpened,
    run.status,
  ];
}

export interface EmergencyStopRow {
  workspace_id: string;
  active: number | string;
  reason: string | null;
  activated_by: string | null;
  activated_at: number | string | null;
  lifted_by: string | null;
  lifted_at: number | string | null;
  updated_at: number | string;
}

export const emergencyStopColumns = [
  "workspace_id",
  "active",
  "reason",
  "activated_by",
  "activated_at",
  "lifted_by",
  "lifted_at",
  "updated_at",
] as const;

export function emergencyStopFromRow(row: EmergencyStopRow): EmergencyStopState {
  return {
    workspaceId: row.workspace_id,
    active: Number(row.active) === 1,
    ...(row.reason ? { reason: row.reason } : {}),
    ...(row.activated_by ? { activatedBy: row.activated_by } : {}),
    ...(row.activated_at !== null && row.activated_at !== undefined ? { activatedAt: Number(row.activated_at) } : {}),
    ...(row.lifted_by ? { liftedBy: row.lifted_by } : {}),
    ...(row.lifted_at !== null && row.lifted_at !== undefined ? { liftedAt: Number(row.lifted_at) } : {}),
    updatedAt: Number(row.updated_at),
  };
}

export function emergencyStopValues(state: EmergencyStopState): unknown[] {
  return [
    state.workspaceId,
    state.active ? 1 : 0,
    state.reason ?? null,
    state.activatedBy ?? null,
    state.activatedAt ?? null,
    state.liftedBy ?? null,
    state.liftedAt ?? null,
    state.updatedAt,
  ];
}
