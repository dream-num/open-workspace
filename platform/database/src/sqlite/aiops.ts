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
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteAiops(database: SqliteDatabase): AiopsRepository {
  const sql = (text: string) => database.prepare(text);

  const selectIncident = sql("SELECT * FROM admin_incidents WHERE workspace_id = ? AND id = ?");
  const selectCorrelatable = sql(`
    SELECT * FROM admin_incidents
    WHERE workspace_id = ? AND correlation_key = ? AND state <> 'resolved' AND updated_at >= ?
    ORDER BY updated_at DESC, id ASC
    LIMIT 1
  `);
  const upsertIncident = sql(`
    INSERT INTO admin_incidents (${incidentColumns.join(", ")})
    VALUES (${incidentColumns.map(() => "?").join(", ")})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      title = excluded.title,
      severity = excluded.severity,
      state = excluded.state,
      component = excluded.component,
      required_privilege = excluded.required_privilege,
      owner_user_id = excluded.owner_user_id,
      routed_user_ids_json = excluded.routed_user_ids_json,
      runbook_skill = excluded.runbook_skill,
      correlation_key = excluded.correlation_key,
      diagnosis_summary = excluded.diagnosis_summary,
      timeline_json = excluded.timeline_json,
      evidence_json = excluded.evidence_json,
      actions_json = excluded.actions_json,
      linked_alert_ids_json = excluded.linked_alert_ids_json,
      updated_at = excluded.updated_at,
      resolved_at = excluded.resolved_at,
      resolved_by = excluded.resolved_by
    RETURNING *
  `);

  const selectRunbookStat = sql("SELECT * FROM admin_incident_runbook_stats WHERE workspace_id = ? AND runbook_skill = ?");
  const selectRunbookStats = sql("SELECT * FROM admin_incident_runbook_stats WHERE workspace_id = ? ORDER BY runbook_skill ASC");
  const upsertRunbookStat = sql(`
    INSERT INTO admin_incident_runbook_stats (${runbookStatColumns.join(", ")})
    VALUES (${runbookStatColumns.map(() => "?").join(", ")})
    ON CONFLICT (workspace_id, runbook_skill) DO UPDATE SET
      attempts = excluded.attempts,
      successes = excluded.successes,
      failures = excluded.failures,
      revision_proposed_at = excluded.revision_proposed_at,
      updated_at = excluded.updated_at
    RETURNING *
  `);

  const upsertPatrolRun = sql(`
    INSERT INTO admin_patrol_runs (${patrolRunColumns.join(", ")})
    VALUES (${patrolRunColumns.map(() => "?").join(", ")})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      ran_at = excluded.ran_at,
      checks_json = excluded.checks_json,
      predictions_json = excluded.predictions_json,
      incidents_opened = excluded.incidents_opened,
      status = excluded.status
    RETURNING *
  `);
  const selectPatrolRuns = sql("SELECT * FROM admin_patrol_runs WHERE workspace_id = ? ORDER BY ran_at DESC, id ASC LIMIT ?");

  const selectEmergencyStop = sql("SELECT * FROM admin_emergency_stops WHERE workspace_id = ?");
  const upsertEmergencyStop = sql(`
    INSERT INTO admin_emergency_stops (${emergencyStopColumns.join(", ")})
    VALUES (${emergencyStopColumns.map(() => "?").join(", ")})
    ON CONFLICT (workspace_id) DO UPDATE SET
      active = excluded.active,
      reason = excluded.reason,
      activated_by = excluded.activated_by,
      activated_at = excluded.activated_at,
      lifted_by = excluded.lifted_by,
      lifted_at = excluded.lifted_at,
      updated_at = excluded.updated_at
    RETURNING *
  `);

  return repositoryOf<AiopsRepository>(database, {
    getIncident(workspaceId, id) {
      const row = selectIncident.get(workspaceId, id) as IncidentRow | undefined;
      return row ? incidentFromRow(row) : undefined;
    },
    listIncidents(workspaceId, filter = {}) {
      if (filter.requiredPrivileges !== undefined && filter.requiredPrivileges.length === 0) return [];
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.state) { where.push("state = ?"); params.push(filter.state); }
      if (filter.severity) { where.push("severity = ?"); params.push(filter.severity); }
      if (filter.component) { where.push("component = ?"); params.push(filter.component); }
      if (filter.ownerUserId) { where.push("owner_user_id = ?"); params.push(filter.ownerUserId); }
      if (filter.requiredPrivileges && filter.requiredPrivileges.length > 0) {
        where.push(`required_privilege IN (${filter.requiredPrivileges.map(() => "?").join(", ")})`);
        params.push(...filter.requiredPrivileges);
      }
      const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
      params.push(limit);
      const rows = database.prepare(
        `SELECT * FROM admin_incidents WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id ASC LIMIT ?`,
      ).all(...params) as IncidentRow[];
      return rows.map(incidentFromRow);
    },
    findCorrelatableIncident(workspaceId, correlationKey, sinceMs) {
      const row = selectCorrelatable.get(workspaceId, correlationKey, sinceMs) as IncidentRow | undefined;
      return row ? incidentFromRow(row) : undefined;
    },
    saveIncident(incident) {
      const row = upsertIncident.get(...incidentValues(incident)) as IncidentRow;
      return incidentFromRow(row);
    },
    getRunbookStat(workspaceId, runbookSkill) {
      const row = selectRunbookStat.get(workspaceId, runbookSkill) as RunbookStatRow | undefined;
      return row ? runbookStatFromRow(row) : undefined;
    },
    listRunbookStats(workspaceId) {
      const rows = selectRunbookStats.all(workspaceId) as RunbookStatRow[];
      return rows.map(runbookStatFromRow);
    },
    saveRunbookStat(stat) {
      const row = upsertRunbookStat.get(...runbookStatValues(stat)) as RunbookStatRow;
      return runbookStatFromRow(row);
    },
    savePatrolRun(run) {
      const row = upsertPatrolRun.get(...patrolRunValues(run)) as PatrolRunRow;
      return patrolRunFromRow(row);
    },
    listPatrolRuns(workspaceId, limit = 20) {
      const clamped = Math.max(1, Math.min(100, limit));
      const rows = selectPatrolRuns.all(workspaceId, clamped) as PatrolRunRow[];
      return rows.map(patrolRunFromRow);
    },
    getEmergencyStop(workspaceId) {
      const row = selectEmergencyStop.get(workspaceId) as EmergencyStopRow | undefined;
      return row ? emergencyStopFromRow(row) : undefined;
    },
    saveEmergencyStop(state) {
      const row = upsertEmergencyStop.get(...emergencyStopValues(state)) as EmergencyStopRow;
      return emergencyStopFromRow(row);
    },
  }, { joinMethods: ["getEmergencyStop"] });
}
