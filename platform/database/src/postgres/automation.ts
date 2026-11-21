import type { AutomationRepository } from "@open-workspace/automation-server/repository";
import { flowRow, flowValues, runRow, runValues, type FlowRow, type RunRow } from "../schema/automation.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresAutomation(database: PostgresDatabase): AutomationRepository {
  return repositoryOf<AutomationRepository>(database, {
    flows: async (on, workspace) => (await on.query<FlowRow>("SELECT * FROM automation_flows WHERE workspace_id = $1 ORDER BY created_at, id", [workspace])).rows.map(flowRow),
    flow: async (on, workspace, id) => { const row = (await on.query<FlowRow>("SELECT * FROM automation_flows WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0]; return row && flowRow(row); },
    starting: async (on, workspace, event) => (await on.query<FlowRow>(
      "SELECT * FROM automation_flows WHERE workspace_id = $1 AND starter_event = $2 AND enabled = 1 ORDER BY created_at, id", [workspace, event])).rows.map(flowRow),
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
