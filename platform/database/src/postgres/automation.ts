import { w7DocumentInserts } from "../schema/upgrade-flows.ts";
import type { AutomationRepository } from "@open-workspace/automation-server/repository";
import {
  documentFlowRow, documentFlowValues, documentRunRow, documentRunValues, flowRow, flowValues, revisionRow, revisionValues, runRow, runValues, stepRow, stepValues,
  type DocumentFlowRow, type DocumentRunRow, type FlowRow, type RevisionRow, type RunRow, type StepRow,
} from "../schema/automation.ts";

const runColumns = "id, flow_id, workspace_id, revision, mode, state, at, ended_at, event_id, correlation_id, task_id, actor, actor_id, reason, error, input, confirmed";
const runPlaces = "$1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresAutomation(database: PostgresDatabase): AutomationRepository {
  return repositoryOf<AutomationRepository>(database, {
    documentFlows: async (on, workspace) => (await on.query<DocumentFlowRow>("SELECT * FROM automation_documents WHERE workspace_id = $1 ORDER BY created_at, id", [workspace])).rows.map(documentFlowRow),
    documentFlow: async (on, workspace, id) => {
      const row = (await on.query<DocumentFlowRow>("SELECT * FROM automation_documents WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && documentFlowRow(row);
    },
    startingDocuments: async (on, workspace, event) => (await on.query<DocumentFlowRow>(
      "SELECT * FROM automation_documents WHERE workspace_id = $1 AND starter_event = $2 AND enabled = 1 ORDER BY created_at, id", [workspace, event])).rows.map(documentFlowRow),
    scheduledDocuments: async (on) => (await on.query<DocumentFlowRow>(
      "SELECT * FROM automation_documents WHERE schedule IS NOT NULL AND enabled = 1 ORDER BY created_at, id")).rows.map(documentFlowRow),
    async putDocumentFlow(on, entry) {
      await on.query(`INSERT INTO automation_documents (id, workspace_id, name, owner, created_at, enabled, active_revision, enabled_by, starter_event, paused, failing, schedule)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT (id) DO UPDATE SET name = excluded.name, owner = excluded.owner, enabled = excluded.enabled, active_revision = excluded.active_revision,
          enabled_by = excluded.enabled_by, starter_event = excluded.starter_event, paused = excluded.paused, failing = excluded.failing, schedule = excluded.schedule`, documentFlowValues(entry));
    },
    async removeDocumentFlow(on, workspace, id) { await on.query("DELETE FROM automation_documents WHERE workspace_id = $1 AND id = $2", [workspace, id]); },
    async putRevision(on, entry) {
      await on.query(`INSERT INTO automation_revisions (flow_id, workspace_id, revision, definition, saved_at, saved_by, verified) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (flow_id, revision) DO UPDATE SET definition = excluded.definition, saved_at = excluded.saved_at, saved_by = excluded.saved_by, verified = excluded.verified`, revisionValues(entry));
    },
    revision: async (on, workspace, flowId, number) => {
      const row = (await on.query<RevisionRow>("SELECT * FROM automation_revisions WHERE workspace_id = $1 AND flow_id = $2 AND revision = $3", [workspace, flowId, number])).rows[0];
      return row && revisionRow(row);
    },
    revisions: async (on, workspace, flowId) => (await on.query<RevisionRow>(
      "SELECT * FROM automation_revisions WHERE workspace_id = $1 AND flow_id = $2 ORDER BY revision DESC", [workspace, flowId])).rows.map(revisionRow),
    addDocumentRun: async (on, run) => ((await on.query(`INSERT INTO automation_document_runs (${runColumns}) VALUES (${runPlaces}) ON CONFLICT DO NOTHING`, documentRunValues(run))).rowCount ?? 0) > 0,
    async putDocumentRun(on, run) {
      await on.query(`INSERT INTO automation_document_runs (${runColumns}) VALUES (${runPlaces})
        ON CONFLICT (id) DO UPDATE SET state = excluded.state, ended_at = excluded.ended_at, task_id = excluded.task_id, reason = excluded.reason, error = excluded.error,
          confirmed = excluded.confirmed, revision = excluded.revision`, documentRunValues(run));
    },
    documentRun: async (on, workspace, id) => {
      const row = (await on.query<DocumentRunRow>("SELECT * FROM automation_document_runs WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && documentRunRow(row);
    },
    async documentRuns(on, workspace, { flow: flowId, flows: flowIds, state, after, before, actor, limit }) {
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      const place = (value: unknown) => { values.push(value); return `$${values.length}`; };
      if (flowId) where.push(`flow_id = ${place(flowId)}`);
      if (flowIds) where.push(`flow_id = ANY(${place(flowIds)}::text[])`);
      if (state) where.push(`state = ${place(state)}`);
      if (after !== undefined) where.push(`at > ${place(after)}`);
      if (before !== undefined) where.push(`at < ${place(before)}`);
      if (actor) where.push(`actor_id = ${place(actor)}`);
      return (await on.query<DocumentRunRow>(`SELECT * FROM automation_document_runs WHERE ${where.join(" AND ")} ORDER BY at DESC, id DESC LIMIT ${place(limit)}`, values)).rows.map(documentRunRow);
    },
    documentRanInChain: async (on, flowId, correlation, event) => ((await on.query(
      "SELECT 1 FROM automation_document_runs WHERE flow_id = $1 AND correlation_id = $2 AND event_id IS NOT NULL AND event_id <> $3 AND state <> 'suppressed' LIMIT 1",
      [flowId, correlation, event])).rowCount ?? 0) > 0,
    documentRunsSince: async (on, flowId, since) => (await on.query<{ n: number }>(
      "SELECT COUNT(*)::integer AS n FROM automation_document_runs WHERE flow_id = $1 AND mode = 'live' AND at >= $2 AND state <> 'suppressed'", [flowId, since])).rows[0].n,
    async putStep(on, step) {
      await on.query(`INSERT INTO automation_steps (run_id, step_key, position, pointer, name, iteration, state, attempt, started_at, duration_ms, input, output, error, marks)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
        ON CONFLICT (run_id, step_key) DO UPDATE SET position = excluded.position, state = excluded.state, attempt = excluded.attempt, started_at = excluded.started_at,
          duration_ms = excluded.duration_ms, input = excluded.input, output = excluded.output, error = excluded.error, marks = excluded.marks`, stepValues(step));
    },
    steps: async (on, run) => (await on.query<StepRow>("SELECT * FROM automation_steps WHERE run_id = $1 ORDER BY position, step_key", [run])).rows.map(stepRow),

    isFileBacked: async (on, workspace, id) => Boolean((await on.query("SELECT 1 FROM automation_flows WHERE workspace_id = $1 AND id = $2 AND file_backed = 1", [workspace, id])).rowCount),
    async trashFlowFile(on, workspace, id, at) {
      await on.query("UPDATE files SET trashed_at = $3, modified_at = $3 WHERE workspace_id = $1 AND id = $2 AND kind = 'flow'", [workspace, id, at]);
    },
    async adoptFlow(on, workspace, id) {
      for (const statement of w7DocumentInserts("WHERE workspace_id = $1 AND id = $2")) await on.query(statement, [workspace, id]);
      await on.query("UPDATE automation_flows SET file_backed = 1 WHERE workspace_id = $1 AND id = $2", [workspace, id]);
    },
    flows: async (on, workspace) => (await on.query<FlowRow>("SELECT * FROM automation_w7_api WHERE workspace_id = $1 ORDER BY created_at, id", [workspace])).rows.map(flowRow),
    flow: async (on, workspace, id) => { const row = (await on.query<FlowRow>("SELECT * FROM automation_w7_api WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0]; return row && flowRow(row); },
    starting: async (on, workspace, event) => (await on.query<FlowRow>(
      "SELECT * FROM automation_flows WHERE workspace_id = $1 AND starter_event = $2 AND enabled = 1 AND file_backed = 0 ORDER BY created_at, id", [workspace, event])).rows.map(flowRow),
    async putFlow(on, entry) {
      await on.query(`INSERT INTO automation_flows (id, workspace_id, name, owner, starter_event, starter, steps, enabled, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (id) DO UPDATE SET name = excluded.name, owner = excluded.owner, starter_event = excluded.starter_event, starter = excluded.starter,
          steps = excluded.steps, enabled = excluded.enabled`, flowValues(entry));
    },
    async removeFlow(on, workspace, id) { await on.query("DELETE FROM automation_flows WHERE workspace_id = $1 AND id = $2", [workspace, id]); },
    addRun: async (on, run) => ((await on.query(
      "INSERT INTO automation_runs (id, flow_id, workspace_id, event_id, correlation_id, task_id, suppressed, at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING",
      runValues(run))).rowCount ?? 0) > 0,
    ranInChain: async (on, flowId, correlation, event) => ((await on.query(
      "SELECT 1 FROM automation_runs WHERE flow_id = $1 AND correlation_id = $2 AND event_id <> $3 AND suppressed IS NULL LIMIT 1", [flowId, correlation, event])).rowCount ?? 0) > 0,
    runsSince: async (on, flowId, since) => (await on.query<{ n: number }>(
      "SELECT COUNT(*)::integer AS n FROM automation_runs WHERE flow_id = $1 AND at >= $2 AND suppressed IS NULL", [flowId, since])).rows[0].n,
    runs: async (on, workspace, { flow: flowId, limit }) => (flowId
      ? await on.query<RunRow>("SELECT * FROM automation_runs WHERE workspace_id = $1 AND flow_id = $2 ORDER BY at DESC, id DESC LIMIT $3", [workspace, flowId, limit])
      : await on.query<RunRow>("SELECT * FROM automation_runs WHERE workspace_id = $1 ORDER BY at DESC, id DESC LIMIT $2", [workspace, limit])).rows.map(runRow),
  });
}
