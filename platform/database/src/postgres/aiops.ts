import type { AiopsRepository } from "@open-workspace/server-core/aiops";
import {
  emergencyStopColumns,
  emergencyStopFromRow,
  emergencyStopValues,
  incidentColumns,
  incidentFromRow,
  incidentValues,
  patrolRunColumns,
  patrolRunFromRow,
  patrolRunValues,
  runbookStatColumns,
  runbookStatFromRow,
  runbookStatValues,
  type EmergencyStopRow,
  type IncidentRow,
  type PatrolRunRow,
  type RunbookStatRow,
} from "../schema/aiops.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

const incidentPlaceholders = incidentColumns.map((_, i) => `$${i + 1}`).join(", ");
const upsertIncidentSql = `
  INSERT INTO admin_incidents (${incidentColumns.join(", ")})
  VALUES (${incidentPlaceholders})
  ON CONFLICT (workspace_id, id) DO UPDATE SET
    title = EXCLUDED.title,
    severity = EXCLUDED.severity,
    state = EXCLUDED.state,
    component = EXCLUDED.component,
    required_privilege = EXCLUDED.required_privilege,
    owner_user_id = EXCLUDED.owner_user_id,
    routed_user_ids_json = EXCLUDED.routed_user_ids_json,
    runbook_skill = EXCLUDED.runbook_skill,
    correlation_key = EXCLUDED.correlation_key,
    diagnosis_summary = EXCLUDED.diagnosis_summary,
    timeline_json = EXCLUDED.timeline_json,
    evidence_json = EXCLUDED.evidence_json,
    actions_json = EXCLUDED.actions_json,
    linked_alert_ids_json = EXCLUDED.linked_alert_ids_json,
    updated_at = EXCLUDED.updated_at,
    resolved_at = EXCLUDED.resolved_at,
    resolved_by = EXCLUDED.resolved_by
  RETURNING *
`;

const runbookStatPlaceholders = runbookStatColumns.map((_, i) => `$${i + 1}`).join(", ");
const upsertRunbookStatSql = `
  INSERT INTO admin_incident_runbook_stats (${runbookStatColumns.join(", ")})
  VALUES (${runbookStatPlaceholders})
  ON CONFLICT (workspace_id, runbook_skill) DO UPDATE SET
    attempts = EXCLUDED.attempts,
    successes = EXCLUDED.successes,
    failures = EXCLUDED.failures,
    revision_proposed_at = EXCLUDED.revision_proposed_at,
    updated_at = EXCLUDED.updated_at
  RETURNING *
`;

const patrolRunPlaceholders = patrolRunColumns.map((_, i) => `$${i + 1}`).join(", ");
const upsertPatrolRunSql = `
  INSERT INTO admin_patrol_runs (${patrolRunColumns.join(", ")})
  VALUES (${patrolRunPlaceholders})
  ON CONFLICT (workspace_id, id) DO UPDATE SET
    ran_at = EXCLUDED.ran_at,
    checks_json = EXCLUDED.checks_json,
    predictions_json = EXCLUDED.predictions_json,
    incidents_opened = EXCLUDED.incidents_opened,
    status = EXCLUDED.status
  RETURNING *
`;

const emergencyStopPlaceholders = emergencyStopColumns.map((_, i) => `$${i + 1}`).join(", ");
const upsertEmergencyStopSql = `
  INSERT INTO admin_emergency_stops (${emergencyStopColumns.join(", ")})
  VALUES (${emergencyStopPlaceholders})
  ON CONFLICT (workspace_id) DO UPDATE SET
    active = EXCLUDED.active,
    reason = EXCLUDED.reason,
    activated_by = EXCLUDED.activated_by,
    activated_at = EXCLUDED.activated_at,
    lifted_by = EXCLUDED.lifted_by,
    lifted_at = EXCLUDED.lifted_at,
    updated_at = EXCLUDED.updated_at
  RETURNING *
`;

export function postgresAiops(database: PostgresDatabase): AiopsRepository {
  return repositoryOf<AiopsRepository>(database, {
    async getIncident(on, workspaceId, id) {
      const row = (await on.query<IncidentRow>(
        "SELECT * FROM admin_incidents WHERE workspace_id = $1 AND id = $2",
        [workspaceId, id],
      )).rows[0];
      return row ? incidentFromRow(row) : undefined;
    },
    async listIncidents(on, workspaceId, filter = {}) {
      if (filter.requiredPrivileges !== undefined && filter.requiredPrivileges.length === 0) return [];
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      if (filter.state) { params.push(filter.state); where.push(`state = $${params.length}`); }
      if (filter.severity) { params.push(filter.severity); where.push(`severity = $${params.length}`); }
      if (filter.component) { params.push(filter.component); where.push(`component = $${params.length}`); }
      if (filter.ownerUserId) { params.push(filter.ownerUserId); where.push(`owner_user_id = $${params.length}`); }
      if (filter.requiredPrivileges && filter.requiredPrivileges.length > 0) {
        params.push([...filter.requiredPrivileges]);
        where.push(`required_privilege = ANY($${params.length}::text[])`);
      }
      const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
      params.push(limit);
      const { rows } = await on.query<IncidentRow>(
        `SELECT * FROM admin_incidents WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id COLLATE "C" ASC LIMIT $${params.length}`,
        params,
      );
      return rows.map(incidentFromRow);
    },
    async findCorrelatableIncident(on, workspaceId, correlationKey, sinceMs) {
      const row = (await on.query<IncidentRow>(
        `SELECT * FROM admin_incidents
         WHERE workspace_id = $1 AND correlation_key = $2 AND state <> 'resolved' AND updated_at >= $3
         ORDER BY updated_at DESC, id COLLATE "C" ASC
         LIMIT 1`,
        [workspaceId, correlationKey, sinceMs],
      )).rows[0];
      return row ? incidentFromRow(row) : undefined;
    },
    async saveIncident(on, incident) {
      const row = (await on.query<IncidentRow>(upsertIncidentSql, incidentValues(incident))).rows[0];
      return incidentFromRow(row);
    },
    async getRunbookStat(on, workspaceId, runbookSkill) {
      const row = (await on.query<RunbookStatRow>(
        "SELECT * FROM admin_incident_runbook_stats WHERE workspace_id = $1 AND runbook_skill = $2",
        [workspaceId, runbookSkill],
      )).rows[0];
      return row ? runbookStatFromRow(row) : undefined;
    },
    async listRunbookStats(on, workspaceId) {
      const { rows } = await on.query<RunbookStatRow>(
        `SELECT * FROM admin_incident_runbook_stats WHERE workspace_id = $1 ORDER BY runbook_skill COLLATE "C" ASC`,
        [workspaceId],
      );
      return rows.map(runbookStatFromRow);
    },
    async saveRunbookStat(on, stat) {
      const row = (await on.query<RunbookStatRow>(upsertRunbookStatSql, runbookStatValues(stat))).rows[0];
      return runbookStatFromRow(row);
    },
    async savePatrolRun(on, run) {
      const row = (await on.query<PatrolRunRow>(upsertPatrolRunSql, patrolRunValues(run))).rows[0];
      return patrolRunFromRow(row);
    },
    async listPatrolRuns(on, workspaceId, limit = 20) {
      const clamped = Math.max(1, Math.min(100, limit));
      const { rows } = await on.query<PatrolRunRow>(
        `SELECT * FROM admin_patrol_runs WHERE workspace_id = $1 ORDER BY ran_at DESC, id COLLATE "C" ASC LIMIT $2`,
        [workspaceId, clamped],
      );
      return rows.map(patrolRunFromRow);
    },
    async getEmergencyStop(on, workspaceId) {
      const row = (await on.query<EmergencyStopRow>(
        "SELECT * FROM admin_emergency_stops WHERE workspace_id = $1",
        [workspaceId],
      )).rows[0];
      return row ? emergencyStopFromRow(row) : undefined;
    },
    async saveEmergencyStop(on, state) {
      const row = (await on.query<EmergencyStopRow>(upsertEmergencyStopSql, emergencyStopValues(state))).rows[0];
      return emergencyStopFromRow(row);
    },
  }, { joinMethods: ["getEmergencyStop"] });
}
