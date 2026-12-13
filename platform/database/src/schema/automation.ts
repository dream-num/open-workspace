import { w7FlowUpgrade } from "./upgrade-flows.ts";
import type { ConnectionUsageRow, Connector, ConnectorLink, Approval, CallbackWait, Connection, DocumentFlow, DocumentRun, Flow, FlowRevisionRecord, FlowRun, RunWait, StepRecord, StoredMentionTask, TableWatch, AgentWatch } from "@open-workspace/automation-server/repository";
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

/*
 * Outside connections for flows (X6). A connection's settings are one JSON text; its secrets are in `secrets`, and
 * only their references are here. An approval is unique for its connection, flow and scope.
 */
const connections = (big: string) => `
  CREATE TABLE automation_connections (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    name TEXT NOT NULL,
    address TEXT NOT NULL,
    settings TEXT NOT NULL,
    secret_ref TEXT,
    signing_ref TEXT NOT NULL,
    previous_signing_ref TEXT,
    previous_signing_until ${big},
    enabled INTEGER NOT NULL,
    version INTEGER NOT NULL,
    created_at ${big} NOT NULL,
    changed_at ${big} NOT NULL,
    changed_by TEXT NOT NULL
  );
  CREATE INDEX automation_connections_workspace ON automation_connections (workspace_id, name);
  CREATE TABLE automation_approvals (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    connection_id TEXT NOT NULL,
    flow_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    run_id TEXT,
    kinds TEXT,
    owner TEXT NOT NULL,
    state TEXT NOT NULL,
    requested_at ${big} NOT NULL,
    decided_at ${big},
    decided_by TEXT,
    note TEXT,
    UNIQUE (workspace_id, connection_id, flow_id, scope)
  );
  CREATE INDEX automation_approvals_workspace ON automation_approvals (workspace_id, requested_at);
`;

/* The addresses steps wait at for an outside service to call back (X6, AGF-014): one per step of a run, found by the hash of its token. */
const callbacks = (big: string) => `
  CREATE TABLE automation_callbacks (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    run_id TEXT NOT NULL,
    flow_id TEXT NOT NULL,
    step_key TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL,
    created_at ${big} NOT NULL,
    expires_at ${big} NOT NULL,
    settled_at ${big},
    status INTEGER NOT NULL,
    schema TEXT,
    body TEXT,
    UNIQUE (run_id, step_key)
  );
`;

/*
 * What the steps of durable runs wait for (F3, EVT-04): a time, one event or a person's decision, one per step of a
 * run, so that a server that stops loses no wait. Pending waits are found by the event type they wait for.
 */
const waits = (big: string) => `
  CREATE TABLE automation_waits (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    run_id TEXT NOT NULL,
    flow_id TEXT NOT NULL,
    step_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at ${big} NOT NULL,
    until_at ${big} NOT NULL,
    event_type TEXT,
    details TEXT,
    body TEXT,
    settled_at ${big},
    settled_by TEXT,
    UNIQUE (run_id, step_key)
  );
  CREATE INDEX automation_waits_pending ON automation_waits (workspace_id, state, event_type);
`;

/*
 * What a flow that starts on a table has seen of it (F4): one row per flow, found by the spreadsheet a change was
 * made to. The table is named by ids that stay through renames, kept as JSON text.
 */
const watches = (big: string) => `
  CREATE TABLE automation_table_watches (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    flow_id TEXT NOT NULL,
    revision ${big} NOT NULL,
    file_id TEXT NOT NULL,
    target TEXT NOT NULL,
    seen INTEGER NOT NULL,
    added INTEGER NOT NULL,
    armed_at ${big} NOT NULL,
    checked_at ${big} NOT NULL,
    version INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, flow_id)
  );
  CREATE INDEX automation_table_watches_file ON automation_table_watches (workspace_id, file_id);
`;

/*
 * The flows that start on their owner's Workspace Agent's judgment (WA4): one row per flow, whether it is armed, its
 * version, and the rest as JSON text: what it watches, what changed since the agent last looked, the run planned for a
 * time the agent chose, and its last judgments.
 */
const agentWatches = `
  CREATE TABLE automation_agent_watches (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    flow_id TEXT NOT NULL,
    armed INTEGER NOT NULL,
    version INTEGER NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (workspace_id, flow_id)
  );
  CREATE INDEX automation_agent_watches_armed ON automation_agent_watches (workspace_id, armed);
`;

/*
 * Connectors and their connections (X8): an MCP server the organization reaches, with the tools read from it, and
 * each way through it, a person's own or the organization's. Each row keeps its version and the rest as JSON text;
 * tokens, keys and client secrets are sealed among the secrets and kept here by reference. A person has one
 * connection per connector; a sign-in that was started is found by the hash of its state.
 */
const connectors = `
  CREATE TABLE automation_connectors (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    version INTEGER NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE TABLE automation_connector_links (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    id TEXT NOT NULL,
    connector_id TEXT NOT NULL,
    person_id TEXT,
    state_hash TEXT,
    changed_at BIGINT NOT NULL,
    version INTEGER NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, connector_id, person_id)
  );
  CREATE INDEX automation_connector_links_person ON automation_connector_links (workspace_id, person_id);
  CREATE INDEX automation_connector_links_state ON automation_connector_links (state_hash);
`;

const mentionTasks = `
  CREATE TABLE automation_mention_tasks (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    message_id TEXT NOT NULL,
    connector_id TEXT NOT NULL,
    sequence BIGINT NOT NULL CHECK (sequence >= 0),
    body TEXT NOT NULL,
    UNIQUE (workspace_id, message_id, connector_id)
  );
`;

/*
 * V.1 (migration 680): consolidate legacy BP29 `copilot_connectors` into unified X8 `automation_connectors` and
 * `automation_connector_links`, preserving exact ids and sealed Decision 0012 `secretRef` references without data loss,
 * then drop the obsolete `copilot_connectors` table.
 */
const migrateCopilotConnectorsSqlite = `
  INSERT OR IGNORE INTO automation_connectors (workspace_id, id, name, version, body)
  SELECT
    workspace_id,
    id,
    COALESCE(json_extract(body, '$.name'), id),
    COALESCE(CAST(json_extract(body, '$.version') AS INTEGER), 1),
    json_object(
      'kind', CASE
        WHEN kind = 'crm' AND json_extract(body, '$.crm.protocol') = 'mcp' THEN 'mcp'
        WHEN kind = 'crm' THEN 'http'
        WHEN kind = 'code' AND json_extract(body, '$.code.sourceType') = 'github' THEN 'http'
        ELSE 'code'
      END,
      'category', kind,
      'description', json_extract(body, '$.description'),
      'address', CASE
        WHEN kind = 'crm' THEN COALESCE(
          NULLIF(json_extract(body, '$.crm.baseUrl'), ''),
          'https://crm.invalid'
        )
        WHEN kind = 'code' AND json_extract(body, '$.code.sourceType') = 'github' THEN COALESCE(
          NULLIF(json_extract(body, '$.code.baseUrl'), ''),
          'https://api.github.com'
        )
        ELSE 'local://code'
      END,
      'signIn', CASE
        WHEN COALESCE(json_extract(body, '$.secretRef'), '') <> '' THEN CASE
          WHEN COALESCE(json_extract(body, '$.crm.authHeader'), '') <> ''
            AND lower(json_extract(body, '$.crm.authHeader')) <> 'authorization'
            THEN json_object('kind', 'key', 'header', json_extract(body, '$.crm.authHeader'))
          ELSE json_object('kind', 'key')
        END
        ELSE json_object('kind', 'none')
      END,
      'audience', CASE
        WHEN scope = 'organization' THEN json_object('everyone', json('true'), 'people', json('[]'), 'groups', json('[]'), 'places', json('[]'))
        ELSE json_object('everyone', json('false'), 'people', json_array(owner_id), 'groups', json('[]'), 'places', json('[]'))
      END,
      'addedBy', CASE
        WHEN scope = 'personal' THEN json_object('id', owner_id, 'name', owner_id)
        ELSE NULL
      END,
      'operations', CASE
        WHEN kind = 'crm' THEN json_array(json_object('name', 'lookup', 'title', 'CRM lookup', 'reads', json('true'), 'state', 'allowed', 'input', json('{"type":"object","properties":{"query":{"type":"string"}}}'), 'seenAt', updated_at))
        ELSE json_array(json_object('name', 'query', 'title', 'Code search', 'reads', json('true'), 'state', 'allowed', 'input', json('{"type":"object","properties":{"query":{"type":"string"}}}'), 'seenAt', updated_at))
      END,
      'data', json_object('kinds', json('["*"]'), 'private', json('false')),
      'outboundWorkspaceContent', 'titles',
      'crm', CASE WHEN json_extract(body, '$.crm') IS NOT NULL THEN json(json_extract(body, '$.crm')) ELSE NULL END,
      'code', CASE WHEN json_extract(body, '$.code') IS NOT NULL THEN json(json_extract(body, '$.code')) ELSE NULL END,
      'codeFiles', CASE WHEN json_extract(body, '$.codeFiles') IS NOT NULL THEN json(json_extract(body, '$.codeFiles')) ELSE NULL END,
      'enabled', CASE WHEN json_extract(body, '$.enabled') = 0 THEN json('false') ELSE json('true') END,
      'createdAt', created_at,
      'changedAt', updated_at,
      'changedBy', owner_id
    )
  FROM copilot_connectors;

  INSERT OR IGNORE INTO automation_connector_links (workspace_id, id, connector_id, person_id, state_hash, changed_at, version, body)
  SELECT
    workspace_id,
    'clmig_' || id,
    id,
    CASE WHEN scope = 'personal' THEN owner_id ELSE NULL END,
    NULL,
    updated_at,
    1,
    json_object(
      'kind', CASE WHEN scope = 'personal' THEN 'personal' ELSE 'organization' END,
      'person', CASE WHEN scope = 'personal' THEN json_object('id', owner_id, 'name', owner_id) ELSE NULL END,
      'name', CASE WHEN scope = 'organization' THEN 'Migrated connection' ELSE NULL END,
      'users', CASE WHEN scope = 'organization' THEN json_object('everyone', json('true'), 'people', json('[]'), 'groups', json('[]'), 'flows', json('[]')) ELSE NULL END,
      'state', 'connected',
      'secretRef', json_extract(body, '$.secretRef'),
      'rawSecret', json('true'),
      'connectedAt', updated_at,
      'uses', json_object('flows', json('[]'))
    )
  FROM copilot_connectors
  WHERE COALESCE(json_extract(body, '$.secretRef'), '') <> '';

  DROP TABLE copilot_connectors;
`;

const migrateCopilotConnectorsPostgres = `
  INSERT INTO automation_connectors (workspace_id, id, name, version, body)
  SELECT
    workspace_id,
    id,
    COALESCE(body::jsonb->>'name', id),
    COALESCE((body::jsonb->>'version')::integer, 1),
    jsonb_strip_nulls(jsonb_build_object(
      'kind', CASE
        WHEN kind = 'crm' AND body::jsonb->'crm'->>'protocol' = 'mcp' THEN 'mcp'
        WHEN kind = 'crm' THEN 'http'
        WHEN kind = 'code' AND body::jsonb->'code'->>'sourceType' = 'github' THEN 'http'
        ELSE 'code'
      END,
      'category', kind,
      'description', body::jsonb->'description',
      'address', CASE
        WHEN kind = 'crm' THEN COALESCE(
          NULLIF(body::jsonb->'crm'->>'baseUrl', ''),
          'https://crm.invalid'
        )
        WHEN kind = 'code' AND body::jsonb->'code'->>'sourceType' = 'github' THEN COALESCE(
          NULLIF(body::jsonb->'code'->>'baseUrl', ''),
          'https://api.github.com'
        )
        ELSE 'local://code'
      END,
      'signIn', CASE
        WHEN COALESCE(body::jsonb->>'secretRef', '') <> '' THEN CASE
          WHEN COALESCE(body::jsonb->'crm'->>'authHeader', '') <> ''
            AND lower(body::jsonb->'crm'->>'authHeader') <> 'authorization'
            THEN jsonb_build_object('kind', 'key', 'header', body::jsonb->'crm'->>'authHeader')
          ELSE jsonb_build_object('kind', 'key')
        END
        ELSE jsonb_build_object('kind', 'none')
      END,
      'audience', CASE
        WHEN scope = 'organization' THEN jsonb_build_object('everyone', true, 'people', '[]'::jsonb, 'groups', '[]'::jsonb, 'places', '[]'::jsonb)
        ELSE jsonb_build_object('everyone', false, 'people', jsonb_build_array(owner_id), 'groups', '[]'::jsonb, 'places', '[]'::jsonb)
      END,
      'addedBy', CASE
        WHEN scope = 'personal' THEN jsonb_build_object('id', owner_id, 'name', owner_id)
        ELSE NULL
      END,
      'operations', CASE
        WHEN kind = 'crm' THEN jsonb_build_array(jsonb_build_object('name', 'lookup', 'title', 'CRM lookup', 'reads', true, 'state', 'allowed', 'input', '{"type":"object","properties":{"query":{"type":"string"}}}'::jsonb, 'seenAt', updated_at))
        ELSE jsonb_build_array(jsonb_build_object('name', 'query', 'title', 'Code search', 'reads', true, 'state', 'allowed', 'input', '{"type":"object","properties":{"query":{"type":"string"}}}'::jsonb, 'seenAt', updated_at))
      END,
      'data', jsonb_build_object('kinds', '["*"]'::jsonb, 'private', false),
      'outboundWorkspaceContent', 'titles',
      'crm', body::jsonb->'crm',
      'code', body::jsonb->'code',
      'codeFiles', body::jsonb->'codeFiles',
      'enabled', COALESCE((body::jsonb->>'enabled')::boolean, true),
      'createdAt', created_at,
      'changedAt', updated_at,
      'changedBy', owner_id
    ))::text
  FROM copilot_connectors
  ON CONFLICT (workspace_id, id) DO NOTHING;

  INSERT INTO automation_connector_links (workspace_id, id, connector_id, person_id, state_hash, changed_at, version, body)
  SELECT
    workspace_id,
    'clmig_' || id,
    id,
    CASE WHEN scope = 'personal' THEN owner_id ELSE NULL END,
    NULL,
    updated_at,
    1,
    jsonb_strip_nulls(jsonb_build_object(
      'kind', CASE WHEN scope = 'personal' THEN 'personal' ELSE 'organization' END,
      'person', CASE WHEN scope = 'personal' THEN jsonb_build_object('id', owner_id, 'name', owner_id) ELSE NULL END,
      'name', CASE WHEN scope = 'organization' THEN 'Migrated connection' ELSE NULL END,
      'users', CASE WHEN scope = 'organization' THEN jsonb_build_object('everyone', true, 'people', '[]'::jsonb, 'groups', '[]'::jsonb, 'flows', '[]'::jsonb) ELSE NULL END,
      'state', 'connected',
      'secretRef', body::jsonb->>'secretRef',
      'rawSecret', true,
      'connectedAt', updated_at,
      'uses', jsonb_build_object('flows', '[]'::jsonb)
    ))::text
  FROM copilot_connectors
  WHERE COALESCE(body::jsonb->>'secretRef', '') <> ''
  ON CONFLICT DO NOTHING;

  DROP TABLE copilot_connectors;
`;

/*
 * V.6 (migration 681): aggregated outside connection usage by (workspace, connection, department, month).
 * Deliberately carries no `user_id` column so per-person tracking is structurally impossible (S.1).
 */
const connectionUsageTable = (big: string) => `
  CREATE TABLE automation_connection_usage (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    connection_id TEXT NOT NULL,
    department_id TEXT NOT NULL DEFAULT '',
    month TEXT NOT NULL,
    call_count INTEGER NOT NULL DEFAULT 0,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, connection_id, department_id, month)
  );
  CREATE INDEX automation_connection_usage_ws_month ON automation_connection_usage (workspace_id, month, connection_id);
`;

export const automationMigrations: Migration[] = [
  { id: 9, name: "flows and their runs", sqlite: tables("INTEGER"), postgres: tables("BIGINT") },
  { id: 70, name: "flows kept as files, their revisions, runs and steps", sqlite: documents("INTEGER"), postgres: documents("BIGINT") },
  w7FlowUpgrade,
  { id: 74, name: "outside connections for flows and their approvals", sqlite: connections("INTEGER"), postgres: connections("BIGINT") },
  { id: 75, name: "addresses flows wait at for a callback", sqlite: callbacks("INTEGER"), postgres: callbacks("BIGINT") },
  { id: 77, name: "what the steps of durable runs wait for", sqlite: waits("INTEGER"), postgres: waits("BIGINT") },
  { id: 78, name: "what flows that start on a table have seen of it", sqlite: watches("INTEGER"), postgres: watches("BIGINT") },
  { id: 186, name: "what flows that start on their agent's judgment watch and what it decided", sqlite: agentWatches, postgres: agentWatches },
  { id: 196, name: "connectors to outside MCP servers and the connections through them", sqlite: connectors, postgres: connectors },
  { id: 259, name: "a connector task for each mention in Chat", sqlite: mentionTasks, postgres: mentionTasks },
  {
    id: 680,
    name: "consolidate legacy copilot connectors into unified automation connectors (V.1)",
    sqlite: migrateCopilotConnectorsSqlite,
    postgres: migrateCopilotConnectorsPostgres,
    removes: { since: "0.1.0" },
    dataMigration: {
      strategy: "copy-table",
      description: "Copies all copilot_connectors rows and sealed Decision 0012 secret references into automation_connectors and automation_connector_links before dropping copilot_connectors.",
    },
  },
  {
    id: 681,
    name: "aggregated monthly usage counts for outside connections by department (V.6)",
    sqlite: connectionUsageTable("INTEGER"),
    postgres: connectionUsageTable("BIGINT"),
  },
  {
    id: 848,
    name: "decision inbox candidates by reviewer and ordered waits",
    sqlite: "CREATE INDEX automation_waits_page ON automation_waits (workspace_id, kind, state, created_at DESC, id DESC);",
    // Index each reviewer immediately so every inbox read avoids a scan of the pending GIN list.
    // Announcements resolve reviewers at read time. Keep unrepresentable JSON escapes in the candidate set too:
    // PostgreSQL jsonb rejects escaped NULs in otherwise valid messages stored as text.
    postgres: `
      CREATE FUNCTION automation_wait_reviewers(details text) RETURNS text[]
      LANGUAGE plpgsql IMMUTABLE STRICT AS $$
      DECLARE data jsonb;
      BEGIN
        data := details::jsonb;
        IF data ? 'announcement' THEN RETURN ARRAY['dynamic']; END IF;
        -- Bound index keys even for long external identifiers. The service checks the full reviewer id.
        RETURN ARRAY(SELECT 'person:' || left(person ->> 'id', 128) FROM jsonb_array_elements(data -> 'approvers') person);
      EXCEPTION WHEN untranslatable_character OR invalid_text_representation OR invalid_parameter_value OR numeric_value_out_of_range THEN
        RETURN ARRAY['dynamic'];
      END $$;
      CREATE INDEX automation_waits_reviewers ON automation_waits USING gin (automation_wait_reviewers(details)) WITH (fastupdate = off) WHERE kind = 'decision';
    `,
  },
];

export interface MentionTaskRow { id: string; workspace_id: string; message_id: string; connector_id: string; sequence: number | string; body: string }
export function mentionTaskValues(task: StoredMentionTask) {
  const { id, workspace, message, connector, sequence, ...body } = task;
  return [id, workspace, message, connector, sequence, JSON.stringify(body)] as const;
}
export function mentionTaskRow(row: MentionTaskRow): StoredMentionTask {
  return { ...JSON.parse(row.body), id: row.id, workspace: row.workspace_id, message: row.message_id, connector: row.connector_id, sequence: Number(row.sequence) };
}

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
  flow.activeRevision ?? null, json(flow.enabledBy ? { ...flow.enabledBy, ...(flow.personalActivation && { personalActivation: flow.personalActivation }), ...(flow.service ? { service: flow.service } : {}) } : undefined), flow.starterEvent ?? null, json(flow.paused), json(flow.failing), json(flow.schedule)];
export const documentFlowRow = (row: DocumentFlowRow): DocumentFlow => {
  const activeRevision = number(row.active_revision);
  // An organization's flow keeps who had it run as a service account beside the account (F3).
  type Activation = { service?: DocumentFlow["service"]; personalActivation?: string };
  const { service, personalActivation, ...enabledBy } = parsed<NonNullable<DocumentFlow["enabledBy"]> & Activation>(row.enabled_by) ?? {} as Activation;
  const paused = parsed<DocumentFlow["paused"]>(row.paused);
  const failing = parsed<DocumentFlow["failing"]>(row.failing);
  const schedule = parsed<DocumentFlow["schedule"]>(row.schedule ?? null);
  return {
    id: row.id, workspace: row.workspace_id, name: row.name, owner: JSON.parse(row.owner), createdAt: Number(row.created_at), enabled: Boolean(row.enabled),
    ...(activeRevision !== undefined ? { activeRevision } : {}), ...(row.enabled_by !== null ? { enabledBy: enabledBy as NonNullable<DocumentFlow["enabledBy"]> } : {}), ...(service ? { service } : {}), ...(row.starter_event !== null ? { starterEvent: row.starter_event } : {}),
    ...(personalActivation && { personalActivation }), ...(paused ? { paused } : {}), ...(failing ? { failing } : {}), ...(schedule ? { schedule } : {}),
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
  run.correlationId, run.task ?? null, JSON.stringify({ ...run.actor, ...(run.reportProposer && { reportProposer: run.reportProposer }), ...(run.reviewActivation && { reviewActivation: run.reviewActivation }), ...(run.personalActivation && { personalActivation: run.personalActivation }) }), run.actor.id, run.reason ?? null, json(run.error), json(run.input), json(run.confirmed)];
export const documentRunRow = (row: DocumentRunRow): DocumentRun => {
  const { personalActivation, reviewActivation, reportProposer, ...actor } = JSON.parse(row.actor) as DocumentRun["actor"] & Pick<DocumentRun, "personalActivation" | "reviewActivation" | "reportProposer">;
  const endedAt = number(row.ended_at);
  const error = parsed<DocumentRun["error"]>(row.error);
  const confirmed = parsed<string[]>(row.confirmed);
  return {
    id: row.id, flow: row.flow_id, workspace: row.workspace_id, revision: Number(row.revision), mode: row.mode as DocumentRun["mode"], state: row.state as DocumentRun["state"],
    at: Number(row.at), ...(endedAt !== undefined ? { endedAt } : {}), ...(row.event_id !== null ? { event: row.event_id } : {}), correlationId: row.correlation_id,
    ...(row.task_id !== null ? { task: row.task_id } : {}), actor, ...(reportProposer && { reportProposer }), ...(reviewActivation && { reviewActivation }), ...(personalActivation && { personalActivation }), ...(row.reason !== null ? { reason: row.reason } : {}), ...(error ? { error } : {}),
    ...(row.input !== null ? { input: JSON.parse(row.input) } : {}), ...(confirmed ? { confirmed } : {}),
  };
};

export interface StepRow {
  run_id: string; step_key: string; position: number | string; pointer: string; name: string; iteration: string; state: string; attempt: number | string;
  started_at: number | string | null; duration_ms: number | string | null; input: string | null; output: string | null; error: string | null; marks: string | null;
}
export const stepValues = (step: StepRecord) => [step.run, step.key, step.position, step.pointer, step.name, JSON.stringify(step.iteration), step.state, step.attempt,
  step.startedAt ?? null, step.durationMs ?? null, json(step.input), json(step.output), json(step.error),
  step.preview || step.confirm || step.path !== undefined || step.wait || step.awaiting || step.caught
    ? JSON.stringify({ preview: step.preview, confirm: step.confirm, path: step.path, wait: step.wait, awaiting: step.awaiting, caught: step.caught }) : null];
export const stepRow = (row: StepRow): StepRecord => {
  const startedAt = number(row.started_at);
  const durationMs = number(row.duration_ms);
  const error = parsed<StepRecord["error"]>(row.error);
  const marks = parsed<{ preview?: true; confirm?: true; path?: string; wait?: StepRecord["wait"]; awaiting?: StepRecord["awaiting"]; caught?: StepRecord["caught"] }>(row.marks) ?? {};
  return {
    run: row.run_id, key: row.step_key, position: Number(row.position), pointer: row.pointer, name: row.name, iteration: JSON.parse(row.iteration), state: row.state as StepRecord["state"],
    attempt: Number(row.attempt), ...(startedAt !== undefined ? { startedAt } : {}), ...(durationMs !== undefined ? { durationMs } : {}),
    ...(row.input !== null ? { input: JSON.parse(row.input) } : {}), ...(row.output !== null ? { output: JSON.parse(row.output) } : {}), ...(error ? { error } : {}),
    ...(marks.preview ? { preview: true as const } : {}), ...(marks.confirm ? { confirm: true as const } : {}), ...(marks.path !== undefined ? { path: marks.path } : {}),
    ...(marks.wait ? { wait: marks.wait } : {}), ...(marks.awaiting ? { awaiting: marks.awaiting } : {}), ...(marks.caught ? { caught: marks.caught } : {}),
  };
};

export interface ConnectionRow {
  id: string; workspace_id: string; name: string; address: string; settings: string; secret_ref: string | null; signing_ref: string; previous_signing_ref: string | null;
  previous_signing_until: number | string | null; enabled: number | boolean; version: number | string; created_at: number | string; changed_at: number | string; changed_by: string;
}
type ConnectionSettings = Pick<Connection, "description" | "proof" | "operations" | "users" | "data" | "approval" | "signedCallbacks" | "limits" | "health">;
export const connectionColumns = "id, workspace_id, name, address, settings, secret_ref, signing_ref, previous_signing_ref, previous_signing_until, enabled, version, created_at, changed_at, changed_by";
export const connectionValues = (connection: Connection) => {
  const { description, proof, operations, users, data, approval, signedCallbacks, limits, health } = connection;
  const settings: ConnectionSettings = { ...(description !== undefined ? { description } : {}), proof, operations, users, data, approval, signedCallbacks, limits, ...(health ? { health } : {}) };
  return [connection.id, connection.workspace, connection.name, connection.address, JSON.stringify(settings), connection.secretRef ?? null, connection.signingRef,
    connection.previousSigningRef ?? null, connection.previousSigningUntil ?? null, connection.enabled ? 1 : 0, connection.version, connection.createdAt, connection.changedAt, connection.changedBy];
};
export const connectionRow = (row: ConnectionRow): Connection => {
  const previousSigningUntil = number(row.previous_signing_until);
  return {
    id: row.id, workspace: row.workspace_id, name: row.name, address: row.address, ...(JSON.parse(row.settings) as ConnectionSettings),
    ...(row.secret_ref !== null ? { secretRef: row.secret_ref } : {}), signingRef: row.signing_ref,
    ...(row.previous_signing_ref !== null ? { previousSigningRef: row.previous_signing_ref } : {}), ...(previousSigningUntil !== undefined ? { previousSigningUntil } : {}),
    enabled: Boolean(row.enabled), version: Number(row.version), createdAt: Number(row.created_at), changedAt: Number(row.changed_at), changedBy: row.changed_by,
  };
};

export interface ApprovalRow {
  id: string; workspace_id: string; connection_id: string; flow_id: string; scope: string; run_id: string | null; kinds: string | null; owner: string; state: string;
  requested_at: number | string; decided_at: number | string | null; decided_by: string | null; note: string | null;
}
export const approvalColumns = "id, workspace_id, connection_id, flow_id, scope, run_id, kinds, owner, state, requested_at, decided_at, decided_by, note";
export const approvalValues = (approval: Approval) => [approval.id, approval.workspace, approval.connection, approval.flow, approval.scope, approval.run ?? null, json(approval.kinds),
  JSON.stringify(approval.owner), approval.state, approval.requestedAt, approval.decidedAt ?? null, json(approval.decidedBy), approval.note ?? null];
export const approvalRow = (row: ApprovalRow): Approval => {
  const kinds = parsed<string[]>(row.kinds);
  const decidedAt = number(row.decided_at);
  const decidedBy = parsed<Approval["decidedBy"]>(row.decided_by);
  return {
    id: row.id, workspace: row.workspace_id, connection: row.connection_id, flow: row.flow_id, scope: row.scope, ...(row.run_id !== null ? { run: row.run_id } : {}),
    ...(kinds ? { kinds } : {}), owner: JSON.parse(row.owner), state: row.state as Approval["state"], requestedAt: Number(row.requested_at),
    ...(decidedAt !== undefined ? { decidedAt } : {}), ...(decidedBy ? { decidedBy } : {}), ...(row.note !== null ? { note: row.note } : {}),
  };
};

export interface CallbackRow {
  id: string; workspace_id: string; run_id: string; flow_id: string; step_key: string; connection_id: string; token_hash: string; state: string;
  created_at: number | string; expires_at: number | string; settled_at: number | string | null; status: number | string; schema: string | null; body: string | null;
}
export const callbackColumns = "id, workspace_id, run_id, flow_id, step_key, connection_id, token_hash, state, created_at, expires_at, settled_at, status, schema, body";
export const callbackValues = (wait: CallbackWait) => [wait.id, wait.workspace, wait.run, wait.flow, wait.step, wait.connection, wait.tokenHash, wait.state, wait.createdAt, wait.expiresAt,
  wait.settledAt ?? null, wait.status, json(wait.schema), json(wait.body)];
export const callbackRow = (row: CallbackRow): CallbackWait => {
  const settledAt = number(row.settled_at);
  const schema = parsed<Record<string, unknown>>(row.schema);
  return {
    id: row.id, workspace: row.workspace_id, run: row.run_id, flow: row.flow_id, step: row.step_key, connection: row.connection_id, tokenHash: row.token_hash,
    state: row.state as CallbackWait["state"], createdAt: Number(row.created_at), expiresAt: Number(row.expires_at), ...(settledAt !== undefined ? { settledAt } : {}),
    status: Number(row.status), ...(schema ? { schema } : {}), ...(row.body !== null ? { body: JSON.parse(row.body) } : {}),
  };
};

/** Enrich only the bounded reviewer page. A missing run cannot have a live decision. */
export const inboxPageSql = (page: string) => `
  SELECT w.*, r.state AS run_state, f.name AS flow_name FROM (${page}) w
  LEFT JOIN automation_document_runs r ON r.workspace_id = w.workspace_id AND r.id = w.run_id
  LEFT JOIN automation_documents f ON f.workspace_id = w.workspace_id AND f.id = w.flow_id
  ORDER BY w.created_at DESC, w.id DESC`;

export interface WaitRow {
  run_state?: string | null; flow_name?: string | null;
  id: string; workspace_id: string; run_id: string; flow_id: string; step_key: string; kind: string; state: string; created_at: number | string; until_at: number | string;
  event_type: string | null; details: string | null; body: string | null; settled_at: number | string | null; settled_by: string | null;
}
type WaitDetails = Pick<RunWait, "announcement" | "filter" | "approvers" | "requirePerson" | "message" | "actor">;
export const waitColumns = "id, workspace_id, run_id, flow_id, step_key, kind, state, created_at, until_at, event_type, details, body, settled_at, settled_by";
export const waitValues = (wait: RunWait) => {
  const details: WaitDetails = { ...(wait.announcement && { announcement: wait.announcement }), ...(wait.requirePerson && { requirePerson: true }), ...(wait.filter ? { filter: wait.filter } : {}), ...(wait.approvers ? { approvers: wait.approvers } : {}), ...(wait.message !== undefined ? { message: wait.message } : {}), ...(wait.actor ? { actor: wait.actor } : {}) };
  return [wait.id, wait.workspace, wait.run, wait.flow, wait.step, wait.kind, wait.state, wait.createdAt, wait.until, wait.eventType ?? null,
    Object.keys(details).length ? JSON.stringify(details) : null, json(wait.body), wait.settledAt ?? null, json(wait.settledBy)];
};
export const waitRow = (row: WaitRow): RunWait & { inbox?: { waiting: boolean; name?: string } } => {
  const details = parsed<WaitDetails>(row.details) ?? {};
  const settledAt = number(row.settled_at);
  const settledBy = parsed<RunWait["settledBy"]>(row.settled_by);
  return {
    ...(row.run_state !== undefined ? { inbox: { waiting: row.run_state === "waiting", ...(row.flow_name != null ? { name: row.flow_name } : {}) } } : {}),
    id: row.id, workspace: row.workspace_id, run: row.run_id, flow: row.flow_id, step: row.step_key, kind: row.kind as RunWait["kind"], state: row.state as RunWait["state"],
    createdAt: Number(row.created_at), until: Number(row.until_at), ...(row.event_type !== null ? { eventType: row.event_type } : {}), ...details,
    ...(row.body !== null ? { body: JSON.parse(row.body) } : {}), ...(settledAt !== undefined ? { settledAt } : {}), ...(settledBy ? { settledBy } : {}),
  };
};

export interface WatchRow {
  workspace_id: string; flow_id: string; revision: number | string; file_id: string; target: string; seen: number | string; added: number | string;
  armed_at: number | string; checked_at: number | string; version: number | string;
}
export const watchColumns = "workspace_id, flow_id, revision, file_id, target, seen, added, armed_at, checked_at, version";
export const watchValues = (watch: TableWatch) =>
  [watch.workspace, watch.flow, watch.revision, watch.file, JSON.stringify(watch.target), watch.seen, watch.added, watch.armedAt, watch.checkedAt, watch.version];
export const watchRow = (row: WatchRow): TableWatch => ({
  workspace: row.workspace_id, flow: row.flow_id, revision: Number(row.revision), file: row.file_id, target: JSON.parse(row.target) as TableWatch["target"],
  seen: Number(row.seen), added: Number(row.added), armedAt: Number(row.armed_at), checkedAt: Number(row.checked_at), version: Number(row.version),
});

export interface AgentWatchRow { workspace_id: string; flow_id: string; armed: number | boolean; version: number | string; body: string }
export const agentWatchColumns = "workspace_id, flow_id, armed, version, body";
export const agentWatchValues = (watch: AgentWatch) => {
  const { workspace: _workspace, flow: _flow, armed: _armed, version: _version, ...body } = watch;
  return [watch.workspace, watch.flow, watch.armed ? 1 : 0, watch.version, JSON.stringify(body)];
};
export const agentWatchRow = (row: AgentWatchRow): AgentWatch => ({
  workspace: row.workspace_id, flow: row.flow_id, armed: Boolean(Number(row.armed)), version: Number(row.version), ...JSON.parse(row.body) as Omit<AgentWatch, "workspace" | "flow" | "armed" | "version">,
});

function stripNulls<T extends Record<string, unknown>>(value: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== null && entry !== undefined) out[key] = entry;
  }
  return out as T;
}

export interface ConnectorRow { workspace_id: string; id: string; name: string; version: number | string; body: string }
export const connectorColumns = "workspace_id, id, name, version, body";
export const connectorValues = (connector: Connector) => {
  const { workspace: _workspace, id: _id, name: _name, version: _version, ...body } = connector;
  return [connector.workspace, connector.id, connector.name, connector.version, JSON.stringify(body)];
};
export function connectorRow(row: ConnectorRow): Connector {
  const body = stripNulls(JSON.parse(row.body) as Record<string, unknown>) as Omit<Connector, "workspace" | "id" | "name" | "version">;
  // Both databases can still hold MCP connectors written before agent discovery added kind and places.
  return { ...body, workspace: row.workspace_id, id: row.id, name: row.name, version: Number(row.version),
    kind: body.kind ?? "mcp", audience: { ...body.audience, places: body.audience.places ?? [] } };
}

export interface ConnectorLinkRow { workspace_id: string; id: string; connector_id: string; person_id: string | null; state_hash: string | null; changed_at: number | string; version: number | string; body: string }
export const connectorLinkColumns = "workspace_id, id, connector_id, person_id, state_hash, changed_at, version, body";
export const connectorLinkValues = (link: ConnectorLink) => {
  const { workspace: _workspace, id: _id, connector: _connector, changedAt: _changed, version: _version, ...body } = link;
  return [link.workspace, link.id, link.connector, link.person?.id ?? null, link.pending?.stateHash ?? null, link.changedAt, link.version, JSON.stringify(body)];
};
export const connectorLinkRow = (row: ConnectorLinkRow): ConnectorLink => ({
  workspace: row.workspace_id, id: row.id, connector: row.connector_id, changedAt: Number(row.changed_at), version: Number(row.version),
  ...stripNulls(JSON.parse(row.body) as Record<string, unknown>) as Omit<ConnectorLink, "workspace" | "id" | "connector" | "changedAt" | "version">,
});

export interface ConnectionUsageDbRow {
  workspace_id: string;
  connection_id: string;
  department_id: string;
  month: string;
  call_count: number | string;
  updated_at: number | string;
}
export const connectionUsageRow = (row: ConnectionUsageDbRow): ConnectionUsageRow => ({
  workspace: row.workspace_id,
  connectionId: row.connection_id,
  departmentId: row.department_id,
  month: row.month,
  callCount: Number(row.call_count),
  updatedAt: Number(row.updated_at),
});
