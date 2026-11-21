import type { AutomationRepository } from "@open-workspace/automation-server/repository";
import { flowRow, flowValues, runRow, runValues, type FlowRow, type RunRow } from "../schema/automation.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteAutomation(database: SqliteDatabase): AutomationRepository {
  const sql = (text: string) => database.prepare(text);
  const flows = sql("SELECT * FROM automation_flows WHERE workspace_id = ? ORDER BY created_at, id");
  const flow = sql("SELECT * FROM automation_flows WHERE workspace_id = ? AND id = ?");
  const starting = sql("SELECT * FROM automation_flows WHERE workspace_id = ? AND starter_event = ? AND enabled = 1 ORDER BY created_at, id");
  const putFlow = sql(`INSERT INTO automation_flows (id, workspace_id, name, owner, starter_event, starter, steps, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET name = excluded.name, owner = excluded.owner, starter_event = excluded.starter_event, starter = excluded.starter,
      steps = excluded.steps, enabled = excluded.enabled`);
  const removeFlow = sql("DELETE FROM automation_flows WHERE workspace_id = ? AND id = ?");
  const addRun = sql("INSERT INTO automation_runs (id, flow_id, workspace_id, event_id, correlation_id, task_id, suppressed, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING");
  const ranInChain = sql("SELECT 1 FROM automation_runs WHERE flow_id = ? AND correlation_id = ? AND event_id <> ? AND suppressed IS NULL LIMIT 1");
  const runsSince = sql("SELECT COUNT(*) AS n FROM automation_runs WHERE flow_id = ? AND at >= ? AND suppressed IS NULL");
  return repositoryOf<AutomationRepository>(database, {
    flows: (workspace) => (flows.all(workspace) as FlowRow[]).map(flowRow),
    flow: (workspace, id) => { const row = flow.get(workspace, id) as FlowRow | undefined; return row && flowRow(row); },
    starting: (workspace, event) => (starting.all(workspace, event) as FlowRow[]).map(flowRow),
    putFlow: (entry) => void putFlow.run(...flowValues(entry)),
    removeFlow: (workspace, id) => void removeFlow.run(workspace, id),
    addRun: (run) => addRun.run(...runValues(run)).changes > 0,
    ranInChain: (flowId, correlation, event) => Boolean(ranInChain.get(flowId, correlation, event)),
    runsSince: (flowId, since) => (runsSince.get(flowId, since) as { n: number }).n,
    runs: (workspace, { flow: flowId, limit }) => (database.prepare(`SELECT * FROM automation_runs WHERE workspace_id = ? ${flowId ? "AND flow_id = ?" : ""} ORDER BY at DESC, id DESC LIMIT ?`)
      .all(...(flowId ? [workspace, flowId, limit] : [workspace, limit])) as RunRow[]).map(runRow),
  });
}
