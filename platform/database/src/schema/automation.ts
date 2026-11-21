import type { Flow, FlowRun } from "@open-workspace/automation-server/repository";
import type { Migration } from "./migration.ts";

/* Flows and their runs (modules/automation, W7). A flow's starter and steps are kept as JSON text in both databases. */

const tables = (big: string) => `
  CREATE TABLE automation_flows (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    name TEXT NOT NULL,
    owner TEXT NOT NULL,
    starter_event TEXT NOT NULL,
    starter TEXT NOT NULL,
    steps TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    created_at ${big} NOT NULL
  );
  CREATE INDEX automation_flows_starting ON automation_flows (workspace_id, starter_event);
  CREATE TABLE automation_runs (
    id TEXT PRIMARY KEY,
    flow_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    event_id TEXT NOT NULL,
    correlation_id TEXT NOT NULL,
    task_id TEXT,
    suppressed TEXT,
    at ${big} NOT NULL,
    UNIQUE (flow_id, event_id)
  );
  CREATE INDEX automation_runs_chain ON automation_runs (flow_id, correlation_id);
  CREATE INDEX automation_runs_workspace ON automation_runs (workspace_id, at);
`;

export const automationMigrations: Migration[] = [{ id: 9, name: "flows and their runs", sqlite: tables("INTEGER"), postgres: tables("BIGINT") }];

export interface FlowRow { id: string; workspace_id: string; name: string; owner: string; starter_event: string; starter: string; steps: string; enabled: number | boolean; created_at: number }
export const flowValues = (flow: Flow) => [flow.id, flow.workspace, flow.name, JSON.stringify(flow.owner), flow.starter.event, JSON.stringify(flow.starter), JSON.stringify(flow.steps), flow.enabled ? 1 : 0, flow.createdAt];
export const flowRow = (row: FlowRow): Flow => ({
  id: row.id, workspace: row.workspace_id, name: row.name, owner: JSON.parse(row.owner), starter: JSON.parse(row.starter), steps: JSON.parse(row.steps),
  enabled: Boolean(row.enabled), createdAt: row.created_at,
});

export interface RunRow { id: string; flow_id: string; workspace_id: string; event_id: string; correlation_id: string; task_id: string | null; suppressed: string | null; at: number }
export const runValues = (run: FlowRun) => [run.id, run.flow, run.workspace, run.event, run.correlationId, run.task ?? null, run.suppressed ?? null, run.at];
export const runRow = (row: RunRow): FlowRun => ({
  id: row.id, flow: row.flow_id, workspace: row.workspace_id, event: row.event_id, correlationId: row.correlation_id,
  ...(row.task_id !== null ? { task: row.task_id } : {}), ...(row.suppressed !== null ? { suppressed: row.suppressed as FlowRun["suppressed"] } : {}), at: row.at,
});
