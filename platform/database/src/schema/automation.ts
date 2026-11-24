import { w7FlowUpgrade } from "./upgrade-flows.ts";
import type { DocumentFlow, DocumentRun, Flow, FlowRevisionRecord, FlowRun, StepRecord } from "@open-workspace/automation-server/repository";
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

/*
 * Flows kept as files (F1). The definition is a Drive file's content; beside it, the record of what runs, each
 * revision automation was shown, the runs and their steps. Values that are documents are kept as JSON text.
 */
const documents = (big: string) => `
  CREATE TABLE automation_documents (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    name TEXT NOT NULL,
    owner TEXT NOT NULL,
    created_at ${big} NOT NULL,
    enabled INTEGER NOT NULL,
    active_revision ${big},
    enabled_by TEXT,
    starter_event TEXT,
    paused TEXT,
    failing TEXT
  );
  CREATE INDEX automation_documents_starting ON automation_documents (workspace_id, starter_event);
  CREATE TABLE automation_revisions (
    flow_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    revision ${big} NOT NULL,
    definition TEXT NOT NULL,
    saved_at ${big} NOT NULL,
    saved_by TEXT,
    verified INTEGER NOT NULL,
    PRIMARY KEY (flow_id, revision)
  );
  CREATE TABLE automation_document_runs (
    id TEXT PRIMARY KEY,
    flow_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    revision ${big} NOT NULL,
    mode TEXT NOT NULL,
    state TEXT NOT NULL,
    at ${big} NOT NULL,
    ended_at ${big},
    event_id TEXT,
    correlation_id TEXT NOT NULL,
    task_id TEXT,
    actor TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    reason TEXT,
    error TEXT,
    input TEXT,
    confirmed TEXT,
    UNIQUE (flow_id, event_id)
  );
  CREATE INDEX automation_document_runs_workspace ON automation_document_runs (workspace_id, at);
  CREATE INDEX automation_document_runs_chain ON automation_document_runs (flow_id, correlation_id);
  CREATE TABLE automation_steps (
    run_id TEXT NOT NULL,
    step_key TEXT NOT NULL,
    position INTEGER NOT NULL,
    pointer TEXT NOT NULL,
    name TEXT NOT NULL,
    iteration TEXT NOT NULL,
    state TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    started_at ${big},
    duration_ms ${big},
    input TEXT,
    output TEXT,
    error TEXT,
    marks TEXT,
    PRIMARY KEY (run_id, step_key)
  );
`;

export const automationMigrations: Migration[] = [
  { id: 9, name: "flows and their runs", sqlite: tables("INTEGER"), postgres: tables("BIGINT") },
  { id: 70, name: "flows kept as files, their revisions, runs and steps", sqlite: documents("INTEGER"), postgres: documents("BIGINT") },
  w7FlowUpgrade,
];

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

const json = (value: unknown) => value === undefined ? null : JSON.stringify(value);
const parsed = <T>(value: string | null): T | undefined => value === null ? undefined : JSON.parse(value) as T;
/** A row's BIGINT as a number: PostgreSQL's driver gives it as text. */
const number = (value: number | string | null) => value === null ? undefined : Number(value);

/** `schedule` came with step 166 (schema/calendar.ts): what a flow on a schedule runs by and its next planned occurrence, as JSON text. */
export interface DocumentFlowRow {
  id: string; workspace_id: string; name: string; owner: string; created_at: number | string; enabled: number | boolean; active_revision: number | string | null;
  enabled_by: string | null; starter_event: string | null; paused: string | null; failing: string | null; schedule: string | null;
}
export const documentFlowValues = (flow: DocumentFlow) => [flow.id, flow.workspace, flow.name, JSON.stringify(flow.owner), flow.createdAt, flow.enabled ? 1 : 0,
  flow.activeRevision ?? null, json(flow.enabledBy), flow.starterEvent ?? null, json(flow.paused), json(flow.failing), json(flow.schedule)];
export const documentFlowRow = (row: DocumentFlowRow): DocumentFlow => {
  const activeRevision = number(row.active_revision);
  const enabledBy = parsed<DocumentFlow["enabledBy"]>(row.enabled_by);
  const paused = parsed<DocumentFlow["paused"]>(row.paused);
  const failing = parsed<DocumentFlow["failing"]>(row.failing);
  const schedule = parsed<DocumentFlow["schedule"]>(row.schedule ?? null);
  return {
    id: row.id, workspace: row.workspace_id, name: row.name, owner: JSON.parse(row.owner), createdAt: Number(row.created_at), enabled: Boolean(row.enabled),
    ...(activeRevision !== undefined ? { activeRevision } : {}), ...(enabledBy ? { enabledBy } : {}), ...(row.starter_event !== null ? { starterEvent: row.starter_event } : {}),
    ...(paused ? { paused } : {}), ...(failing ? { failing } : {}), ...(schedule ? { schedule } : {}),
  };
};

export interface RevisionRow { flow_id: string; workspace_id: string; revision: number | string; definition: string; saved_at: number | string; saved_by: string | null; verified: number | boolean }
export const revisionValues = (revision: FlowRevisionRecord) => [revision.flow, revision.workspace, revision.revision, JSON.stringify(revision.definition), revision.savedAt, json(revision.by), revision.verified ? 1 : 0];
export const revisionRow = (row: RevisionRow): FlowRevisionRecord => {
  const by = parsed<FlowRevisionRecord["by"]>(row.saved_by);
  return { flow: row.flow_id, workspace: row.workspace_id, revision: Number(row.revision), definition: JSON.parse(row.definition), savedAt: Number(row.saved_at), ...(by ? { by } : {}), verified: Boolean(row.verified) };
};

export interface DocumentRunRow {
  id: string; flow_id: string; workspace_id: string; revision: number | string; mode: string; state: string; at: number | string; ended_at: number | string | null;
  event_id: string | null; correlation_id: string; task_id: string | null; actor: string; actor_id: string; reason: string | null; error: string | null; input: string | null; confirmed: string | null;
}
export const documentRunValues = (run: DocumentRun) => [run.id, run.flow, run.workspace, run.revision, run.mode, run.state, run.at, run.endedAt ?? null, run.event ?? null,
  run.correlationId, run.task ?? null, JSON.stringify(run.actor), run.actor.id, run.reason ?? null, json(run.error), json(run.input), json(run.confirmed)];
export const documentRunRow = (row: DocumentRunRow): DocumentRun => {
  const endedAt = number(row.ended_at);
  const error = parsed<DocumentRun["error"]>(row.error);
  const confirmed = parsed<string[]>(row.confirmed);
  return {
    id: row.id, flow: row.flow_id, workspace: row.workspace_id, revision: Number(row.revision), mode: row.mode as DocumentRun["mode"], state: row.state as DocumentRun["state"],
    at: Number(row.at), ...(endedAt !== undefined ? { endedAt } : {}), ...(row.event_id !== null ? { event: row.event_id } : {}), correlationId: row.correlation_id,
    ...(row.task_id !== null ? { task: row.task_id } : {}), actor: JSON.parse(row.actor), ...(row.reason !== null ? { reason: row.reason } : {}), ...(error ? { error } : {}),
    ...(row.input !== null ? { input: JSON.parse(row.input) } : {}), ...(confirmed ? { confirmed } : {}),
  };
};

export interface StepRow {
  run_id: string; step_key: string; position: number | string; pointer: string; name: string; iteration: string; state: string; attempt: number | string;
  started_at: number | string | null; duration_ms: number | string | null; input: string | null; output: string | null; error: string | null; marks: string | null;
}
export const stepValues = (step: StepRecord) => [step.run, step.key, step.position, step.pointer, step.name, JSON.stringify(step.iteration), step.state, step.attempt,
  step.startedAt ?? null, step.durationMs ?? null, json(step.input), json(step.output), json(step.error),
  step.preview || step.confirm || step.path !== undefined ? JSON.stringify({ preview: step.preview, confirm: step.confirm, path: step.path }) : null];
export const stepRow = (row: StepRow): StepRecord => {
  const startedAt = number(row.started_at);
  const durationMs = number(row.duration_ms);
  const error = parsed<StepRecord["error"]>(row.error);
  const marks = parsed<{ preview?: true; confirm?: true; path?: string }>(row.marks) ?? {};
  return {
    run: row.run_id, key: row.step_key, position: Number(row.position), pointer: row.pointer, name: row.name, iteration: JSON.parse(row.iteration), state: row.state as StepRecord["state"],
    attempt: Number(row.attempt), ...(startedAt !== undefined ? { startedAt } : {}), ...(durationMs !== undefined ? { durationMs } : {}),
    ...(row.input !== null ? { input: JSON.parse(row.input) } : {}), ...(row.output !== null ? { output: JSON.parse(row.output) } : {}), ...(error ? { error } : {}),
    ...(marks.preview ? { preview: true as const } : {}), ...(marks.confirm ? { confirm: true as const } : {}), ...(marks.path !== undefined ? { path: marks.path } : {}),
  };
};
