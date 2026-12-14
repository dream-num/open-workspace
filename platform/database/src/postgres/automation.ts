import { w7DocumentInserts } from "../schema/upgrade-flows.ts";
import type { AutomationRepository, StepRecord } from "@open-workspace/automation-server/repository";
import {
  mentionTaskValues, mentionTaskRow, type MentionTaskRow,
  approvalColumns, approvalRow, approvalValues, callbackColumns, callbackRow, callbackValues, connectionColumns, connectionRow, connectionValues,
  documentFlowRow, documentFlowValues, documentRunRow, documentRunValues, flowRow, flowValues, revisionRow, revisionValues, runRow, runValues, stepRow, stepValues, inboxPageSql, waitColumns, waitRow, waitValues, watchColumns, watchRow, watchValues, agentWatchColumns, agentWatchRow, agentWatchValues,
  connectorColumns, connectorRow, connectorValues, connectorLinkColumns, connectorLinkRow, connectorLinkValues, connectionUsageRow, type ConnectorRow, type ConnectorLinkRow, type ConnectionUsageDbRow,
  type ApprovalRow, type CallbackRow, type ConnectionRow, type DocumentFlowRow, type DocumentRunRow, type FlowRow, type RevisionRow, type RunRow, type StepRow, type WaitRow, type WatchRow, type AgentWatchRow,
} from "../schema/automation.ts";

const runColumns = "id, flow_id, workspace_id, revision, mode, state, at, ended_at, event_id, correlation_id, task_id, actor, actor_id, reason, error, input, confirmed";
const runPlaces = "$1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17";
import {
  dataConnectionColumns, dataConnectionFromRow, dataConnectionValues,
  dataNodeColumns, dataNodeFromRow, dataNodeValues,
  dataNodeGrantColumns, dataNodeGrantFromRow, dataNodeGrantValues,
  dataNodeVersionColumns, dataNodeVersionFromRow, dataNodeVersionValues,
  dataSyncSchemaColumns, dataSyncSchemaFromRow, dataSyncSchemaValues,
  fileSyncFreshnessColumns, fileSyncFreshnessFromRow, fileSyncFreshnessValues,
  type DataConnectionRow, type DataNodeGrantRow, type DataNodeRow, type DataNodeVersionRow, type DataSyncSchemaRow, type FileSyncFreshnessRow,
} from "../schema/data-sync.ts";
import {
  incomingWebhookColumns, incomingWebhookFromRow, incomingWebhookValues, type IncomingWebhookRow,
} from "../schema/incoming-webhooks.ts";
import { repositoryOf, withTransactionReads, type PostgresDatabase, type Queryable } from "./database.ts";

const places = (columns: string) => columns.split(", ").map((_column, index) => `$${index + 1}`).join(", ");
const updates = (columns: string, keys: string[]) => columns.split(", ").filter((column) => !keys.includes(column)).map((column) => `${column} = excluded.${column}`).join(", ");

// Only operations scoped by workspace can join a partitioned run transition.
function runWorkspace(method: string, [first]: readonly unknown[]): string | undefined {
  switch (method) {
    case "documentFlow":
    case "documentRun":
    case "cancelRequestWaits":
      return first as string;
    case "putDocumentFlow":
    case "addDocumentRun":
    case "putDocumentRun":
      return (first as { workspace: string }).workspace;
  }
}

async function putSteps(on: Queryable, steps: readonly StepRecord[]) {
  if (!steps.length) return;
  const rows = steps.map(stepValues);
  let parameter = 0;
  const values = rows.map(row => `(${row.map(() => `$${++parameter}`).join(", ")})`);
  await on.query(`INSERT INTO automation_steps (run_id, step_key, position, pointer, name, iteration, state, attempt, started_at, duration_ms, input, output, error, marks)
    VALUES ${values.join(", ")}
    ON CONFLICT (run_id, step_key) DO UPDATE SET position = excluded.position, state = excluded.state, attempt = excluded.attempt, started_at = excluded.started_at,
      duration_ms = excluded.duration_ms, input = excluded.input, output = excluded.output, error = excluded.error, marks = excluded.marks`, rows.flat());
}

export function postgresAutomation(database: PostgresDatabase): AutomationRepository {
  type WithInterests = AutomationRepository & Required<Pick<AutomationRepository, "eventInterests">>;
  const store = repositoryOf<WithInterests>(database, {
    async eventInterests(on, workspace, types) {
      // Most event types have no subscribers. Probe the four indexed sources in one
      // snapshot and hydrate only the candidates needed by the individual selectors.
      const { rows } = await on.query<{ flows: string[]; documents: string[]; waits: string[]; watches: boolean }>(`
        SELECT ARRAY(SELECT DISTINCT starter_event FROM automation_flows
          WHERE workspace_id=$1 AND enabled=1 AND file_backed=0 AND starter_event=ANY($2::text[])) AS flows,
          ARRAY(SELECT DISTINCT starter_event FROM automation_documents
          WHERE workspace_id=$1 AND enabled=1 AND starter_event=ANY($2::text[])) AS documents,
          ARRAY(SELECT DISTINCT event_type FROM automation_waits
          WHERE workspace_id=$1 AND kind='event' AND state='pending' AND event_type=ANY($2::text[])) AS waits,
          EXISTS(SELECT 1 FROM automation_agent_watches WHERE workspace_id=$1 AND armed=1) AS watches`, [workspace, types]);
      const row = rows[0];
      return { flows: new Set(row.flows), documents: new Set(row.documents), waits: new Set(row.waits), watches: row.watches };
    },
    async addMentionTask(on, task) {
      const result = await on.query(`INSERT INTO automation_mention_tasks (id, workspace_id, message_id, connector_id, sequence, body)
        VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`, [...mentionTaskValues(task)]);
      return result.rowCount === 1;
    },
    async mentionTask(on, workspace, id) {
      const row = (await on.query<MentionTaskRow>("SELECT * FROM automation_mention_tasks WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && mentionTaskRow(row);
    },
    async mentionTaskFor(on, workspace, message, connector) {
      const row = (await on.query<MentionTaskRow>("SELECT * FROM automation_mention_tasks WHERE workspace_id = $1 AND message_id = $2 AND connector_id = $3", [workspace, message, connector])).rows[0];
      return row && mentionTaskRow(row);
    },
    async otherMentionOwnsRemote(on, workspace, connector, remote, local) {
      return (await on.query(`SELECT 1 FROM automation_mention_tasks
        WHERE workspace_id = $1 AND connector_id = $2 AND body::jsonb->>'remoteId' = $3 AND id <> $4 LIMIT 1`, [workspace, connector, remote, local])).rowCount === 1;
    },
    async updateMentionTask(on, task, expectedSequence) {
      const [id, workspace, message, connector, sequence, body] = mentionTaskValues(task);
      if (sequence !== expectedSequence + 1) return false;
      const result = await on.query(`UPDATE automation_mention_tasks SET sequence = sequence + 1, body = $1
        WHERE id = $2 AND workspace_id = $3 AND message_id = $4 AND connector_id = $5 AND sequence = $6`, [body, id, workspace, message, connector, expectedSequence]);
      return result.rowCount === 1;
    },
    connectors: async (on, workspace) =>
      (await on.query<ConnectorRow>("SELECT * FROM automation_connectors WHERE workspace_id = $1 ORDER BY name COLLATE \"C\", id COLLATE \"C\"", [workspace])).rows.map(connectorRow),
    connector: async (on, workspace, id) => {
      const row = (await on.query<ConnectorRow>("SELECT * FROM automation_connectors WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && connectorRow(row);
    },
    async putConnector(on, entry, expectedVersion) {
      const [workspace, id, name, version, body] = connectorValues(entry);
      if (expectedVersion === undefined) {
        return ((await on.query(`INSERT INTO automation_connectors (${connectorColumns}) VALUES (${places(connectorColumns)}) ON CONFLICT DO NOTHING`, [workspace, id, name, version, body])).rowCount ?? 0) > 0;
      }
      return ((await on.query("UPDATE automation_connectors SET name = $1, version = $2, body = $3 WHERE workspace_id = $4 AND id = $5 AND version = $6",
        [name, version, body, workspace, id, expectedVersion])).rowCount ?? 0) > 0;
    },
    async removeConnector(on, workspace, id) {
      await on.query("DELETE FROM automation_connector_links WHERE workspace_id = $1 AND connector_id = $2", [workspace, id]);
      await on.query("DELETE FROM automation_connectors WHERE workspace_id = $1 AND id = $2", [workspace, id]);
    },
    async connectorLinks(on, workspace, filter = {}) {
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      if (filter.connector) { values.push(filter.connector); where.push(`connector_id = $${values.length}`); }
      if (filter.person) { values.push(filter.person); where.push(`person_id = $${values.length}`); }
      return (await on.query<ConnectorLinkRow>(`SELECT * FROM automation_connector_links WHERE ${where.join(" AND ")} ORDER BY changed_at, id COLLATE "C"`, values)).rows.map(connectorLinkRow);
    },
    connectorLink: async (on, workspace, id) => {
      const row = (await on.query<ConnectorLinkRow>("SELECT * FROM automation_connector_links WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && connectorLinkRow(row);
    },
    connectorLinkBySignIn: async (on, stateHash) => {
      const row = (await on.query<ConnectorLinkRow>("SELECT * FROM automation_connector_links WHERE state_hash = $1", [stateHash])).rows[0];
      return row && connectorLinkRow(row);
    },
    async putConnectorLink(on, link, expectedVersion) {
      const [workspace, id, connectorId, person, stateHash, changedAt, version, body] = connectorLinkValues(link);
      if (expectedVersion === undefined) {
        return ((await on.query(`INSERT INTO automation_connector_links (${connectorLinkColumns}) VALUES (${places(connectorLinkColumns)}) ON CONFLICT DO NOTHING`,
          [workspace, id, connectorId, person, stateHash, changedAt, version, body])).rowCount ?? 0) > 0;
      }
      return ((await on.query("UPDATE automation_connector_links SET person_id = $1, state_hash = $2, changed_at = $3, version = $4, body = $5 WHERE workspace_id = $6 AND id = $7 AND version = $8",
        [person, stateHash, changedAt, version, body, workspace, id, expectedVersion])).rowCount ?? 0) > 0;
    },
    async removeConnectorLink(on, workspace, id) { await on.query("DELETE FROM automation_connector_links WHERE workspace_id = $1 AND id = $2", [workspace, id]); },
    async recordConnectionUsage(on, workspace, connectionId, departmentId, month, at) {
      await on.query(`INSERT INTO automation_connection_usage (workspace_id, connection_id, department_id, month, call_count, updated_at)
        VALUES ($1, $2, $3, $4, 1, $5)
        ON CONFLICT (workspace_id, connection_id, department_id, month) DO UPDATE SET call_count = automation_connection_usage.call_count + 1, updated_at = excluded.updated_at`,
        [workspace, connectionId, departmentId, month, at]);
      const row = (await on.query<{ total: number | string }>(
        "SELECT COALESCE(SUM(call_count), 0)::integer AS total FROM automation_connection_usage WHERE workspace_id = $1 AND connection_id = $2 AND month = $3",
        [workspace, connectionId, month],
      )).rows[0];
      return Number(row?.total ?? 0);
    },
    async claimConnectionUsage(on, workspace, connectionId, departmentId, month, limit, at) {
      await on.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${workspace}:${connectionId}:${month}`]);
      const current = (await on.query<{ total: number | string }>(
        "SELECT COALESCE(SUM(call_count), 0)::integer AS total FROM automation_connection_usage WHERE workspace_id = $1 AND connection_id = $2 AND month = $3",
        [workspace, connectionId, month],
      )).rows[0];
      const used = Number(current?.total ?? 0);
      if (limit !== undefined && limit > 0 && used >= limit) {
        return { allowed: false, used };
      }
      await on.query(`INSERT INTO automation_connection_usage (workspace_id, connection_id, department_id, month, call_count, updated_at)
        VALUES ($1, $2, $3, $4, 1, $5)
        ON CONFLICT (workspace_id, connection_id, department_id, month) DO UPDATE SET call_count = automation_connection_usage.call_count + 1, updated_at = excluded.updated_at`,
        [workspace, connectionId, departmentId, month, at]);
      return { allowed: true, used: used + 1 };
    },
    async connectionMonthlyCalls(on, workspace, connectionId, month) {
      const row = (await on.query<{ total: number | string }>(
        "SELECT COALESCE(SUM(call_count), 0)::integer AS total FROM automation_connection_usage WHERE workspace_id = $1 AND connection_id = $2 AND month = $3",
        [workspace, connectionId, month],
      )).rows[0];
      return Number(row?.total ?? 0);
    },
    async connectionUsage(on, workspace, filter) {
      const rows = filter.connectionId
        ? (await on.query<ConnectionUsageDbRow>('SELECT * FROM automation_connection_usage WHERE workspace_id = $1 AND month = $2 AND connection_id = $3 ORDER BY connection_id COLLATE "C", department_id COLLATE "C"', [workspace, filter.month, filter.connectionId])).rows
        : (await on.query<ConnectionUsageDbRow>('SELECT * FROM automation_connection_usage WHERE workspace_id = $1 AND month = $2 ORDER BY connection_id COLLATE "C", department_id COLLATE "C"', [workspace, filter.month])).rows;
      return rows.map(connectionUsageRow);
    },
    tableWatch: async (on, workspace, flowId) => {
      const row = (await on.query<WatchRow>("SELECT * FROM automation_table_watches WHERE workspace_id = $1 AND flow_id = $2", [workspace, flowId])).rows[0];
      return row && watchRow(row);
    },
    tableWatches: async (on, workspace, file) =>
      (await on.query<WatchRow>("SELECT * FROM automation_table_watches WHERE workspace_id = $1 AND file_id = $2 ORDER BY armed_at, flow_id", [workspace, file])).rows.map(watchRow),
    async putTableWatch(on, watch) {
      await on.query(`INSERT INTO automation_table_watches (${watchColumns}) VALUES (${places(watchColumns)})
        ON CONFLICT (workspace_id, flow_id) DO UPDATE SET ${updates(watchColumns, ["workspace_id", "flow_id"])}`, watchValues(watch));
    },
    advanceTableWatch: async (on, workspace, flowId, version, { seen, added, checkedAt }) => ((await on.query(
      "UPDATE automation_table_watches SET seen = $1, added = $2, checked_at = $3, version = version + 1 WHERE workspace_id = $4 AND flow_id = $5 AND version = $6",
      [seen, added, checkedAt, workspace, flowId, version])).rowCount ?? 0) > 0,
    async removeTableWatch(on, workspace, flowId) { await on.query("DELETE FROM automation_table_watches WHERE workspace_id = $1 AND flow_id = $2", [workspace, flowId]); },
    agentWatch: async (on, workspace, flowId) => {
      const row = (await on.query<AgentWatchRow>("SELECT * FROM automation_agent_watches WHERE workspace_id = $1 AND flow_id = $2", [workspace, flowId])).rows[0];
      return row && agentWatchRow(row);
    },
    agentWatches: async (on, workspace) =>
      (await on.query<AgentWatchRow>("SELECT * FROM automation_agent_watches WHERE workspace_id = $1 AND armed = 1 ORDER BY flow_id", [workspace])).rows.map(agentWatchRow),
    async putAgentWatch(on, watch, expectedVersion) {
      const [workspace, flowId, armed, version, body] = agentWatchValues(watch);
      if (expectedVersion === undefined) {
        await on.query(`INSERT INTO automation_agent_watches (${agentWatchColumns}) VALUES (${places(agentWatchColumns)})
          ON CONFLICT (workspace_id, flow_id) DO UPDATE SET armed = excluded.armed, version = excluded.version, body = excluded.body`, [workspace, flowId, armed, version, body]);
        return true;
      }
      return ((await on.query("UPDATE automation_agent_watches SET armed = $1, version = $2, body = $3 WHERE workspace_id = $4 AND flow_id = $5 AND version = $6",
        [armed, version, body, workspace, flowId, expectedVersion])).rowCount ?? 0) > 0;
    },
    async removeAgentWatch(on, workspace, flowId) { await on.query("DELETE FROM automation_agent_watches WHERE workspace_id = $1 AND flow_id = $2", [workspace, flowId]); },
    connections: async (on, workspace) => (await on.query<ConnectionRow>("SELECT * FROM automation_connections WHERE workspace_id = $1 ORDER BY name, id", [workspace])).rows.map(connectionRow),
    connection: async (on, workspace, id) => {
      const row = (await on.query<ConnectionRow>("SELECT * FROM automation_connections WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && connectionRow(row);
    },
    async putConnection(on, entry) {
      await on.query(`INSERT INTO automation_connections (${connectionColumns}) VALUES (${places(connectionColumns)})
        ON CONFLICT (id) DO UPDATE SET ${updates(connectionColumns, ["id", "workspace_id", "created_at"])}`, connectionValues(entry));
    },
    async removeConnection(on, workspace, id) {
      await on.query("DELETE FROM automation_approvals WHERE workspace_id = $1 AND connection_id = $2", [workspace, id]);
      await on.query("DELETE FROM automation_connections WHERE workspace_id = $1 AND id = $2", [workspace, id]);
    },
    async approvals(on, workspace, filter = {}) {
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      const place = (value: unknown) => { values.push(value); return `$${values.length}`; };
      if (filter.state) where.push(`state = ${place(filter.state)}`);
      if (filter.connection) where.push(`connection_id = ${place(filter.connection)}`);
      if (filter.flow) where.push(`flow_id = ${place(filter.flow)}`);
      return (await on.query<ApprovalRow>(`SELECT * FROM automation_approvals WHERE ${where.join(" AND ")} ORDER BY requested_at DESC, id DESC`, values)).rows.map(approvalRow);
    },
    approval: async (on, workspace, id) => {
      const row = (await on.query<ApprovalRow>("SELECT * FROM automation_approvals WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && approvalRow(row);
    },
    approvalFor: async (on, workspace, connectionId, flowId, scope) => {
      const row = (await on.query<ApprovalRow>("SELECT * FROM automation_approvals WHERE workspace_id = $1 AND connection_id = $2 AND flow_id = $3 AND scope = $4", [workspace, connectionId, flowId, scope])).rows[0];
      return row && approvalRow(row);
    },
    addApproval: async (on, entry) => ((await on.query(`INSERT INTO automation_approvals (${approvalColumns}) VALUES (${places(approvalColumns)}) ON CONFLICT DO NOTHING`, approvalValues(entry))).rowCount ?? 0) > 0,
    async putApproval(on, entry) {
      await on.query(`INSERT INTO automation_approvals (${approvalColumns}) VALUES (${places(approvalColumns)})
        ON CONFLICT (id) DO UPDATE SET state = excluded.state, decided_at = excluded.decided_at, decided_by = excluded.decided_by, note = excluded.note, kinds = excluded.kinds`, approvalValues(entry));
    },
    callbackByToken: async (on, hash) => { const row = (await on.query<CallbackRow>("SELECT * FROM automation_callbacks WHERE token_hash = $1", [hash])).rows[0]; return row && callbackRow(row); },
    callbackOf: async (on, run, step) => { const row = (await on.query<CallbackRow>("SELECT * FROM automation_callbacks WHERE run_id = $1 AND step_key = $2", [run, step])).rows[0]; return row && callbackRow(row); },
    async putCallback(on, wait) {
      await on.query(`INSERT INTO automation_callbacks (${callbackColumns}) VALUES (${places(callbackColumns)})
        ON CONFLICT (id) DO UPDATE SET state = excluded.state, expires_at = excluded.expires_at, settled_at = excluded.settled_at, status = excluded.status, schema = excluded.schema, body = excluded.body`, callbackValues(wait));
    },
    settleCallback: async (on, id, state, at, body) => ((await on.query("UPDATE automation_callbacks SET state = $1, settled_at = $2, body = $3 WHERE id = $4 AND state = 'pending'",
      [state, at, body === undefined ? null : JSON.stringify(body), id])).rowCount ?? 0) > 0,
    addWait: async (on, wait) => ((await on.query(`INSERT INTO automation_waits (${waitColumns}) VALUES (${places(waitColumns)}) ON CONFLICT DO NOTHING`, waitValues(wait))).rowCount ?? 0) > 0,
    waitOf: async (on, run, step) => { const row = (await on.query<WaitRow>("SELECT * FROM automation_waits WHERE run_id = $1 AND step_key = $2", [run, step])).rows[0]; return row && waitRow(row); },
    wait: async (on, workspace, id) => { const row = (await on.query<WaitRow>("SELECT * FROM automation_waits WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0]; return row && waitRow(row); },
    async waits(on, workspace, { reviewer, kind, state, eventType, run, flow, before, limit }) {
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      if (kind) { values.push(kind); where.push(`kind = $${values.length}`); }
      if (state) { values.push(state); where.push(`state = $${values.length}`); }
      if (eventType) { values.push(eventType); where.push(`event_type = $${values.length}`); }
      if (run) { values.push(run); where.push(`run_id = $${values.length}`); }
      if (flow) { values.push(flow); where.push(`flow_id = $${values.length}`); }
      if (reviewer !== undefined) {
        values.push(reviewer);
        where.push(`automation_wait_reviewers(details) && ARRAY['dynamic', 'person:' || left($${values.length}::text, 128)]::text[]`);
      }
      if (before) { values.push(before.at, before.id); where.push(`(created_at, id) < ($${values.length - 1}, $${values.length})`); }
      values.push(limit);
      const page = `SELECT * FROM automation_waits WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT $${values.length}`;
      return (await on.query<WaitRow>(reviewer === undefined ? page : inboxPageSql(page), values)).rows.map(waitRow);
    },
    settleWait: async (on, id, state, at, body, by) => ((await on.query("UPDATE automation_waits SET state = $1, settled_at = $2, body = $3, settled_by = $4 WHERE id = $5 AND state = 'pending'",
      [state, at, body === undefined ? null : JSON.stringify(body), by ? JSON.stringify(by) : null, id])).rowCount ?? 0) > 0,
    async cancelRequestWaits(on, workspace, run, at) {
      await on.query("UPDATE automation_waits SET state = 'cancelled', settled_at = $1 WHERE workspace_id = $2 AND run_id = $3 AND kind = 'request' AND state = 'pending'", [at, workspace, run]);
    },


    documentFlows: async (on, workspace) => (await on.query<DocumentFlowRow>("SELECT * FROM automation_documents WHERE workspace_id = $1 ORDER BY created_at, id", [workspace])).rows.map(documentFlowRow),
    documentFlow: async (on, workspace, id, lock) => {
      const sql = "SELECT * FROM automation_documents WHERE workspace_id = $1 AND id = $2";
      const row = (await on.query<DocumentFlowRow>(lock === "update" ? sql + " FOR UPDATE" : lock === "share" ? sql + " FOR SHARE" : sql, [workspace, id])).rows[0];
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
          input = excluded.input, confirmed = excluded.confirmed, revision = excluded.revision`, documentRunValues(run));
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
    putStep: (on, step) => putSteps(on, [step]),
    putSteps,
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

    async dataConnections(on, workspace, filter = {}) {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspace];
      if (filter.layer) { params.push(filter.layer); where.push(`layer = $${params.length}`); }
      if (filter.ownerUserId) { params.push(filter.ownerUserId); where.push(`owner_user_id = $${params.length}`); }
      if (filter.departmentId) { params.push(filter.departmentId); where.push(`department_id = $${params.length}`); }
      return (await on.query<DataConnectionRow>(`SELECT * FROM automation_data_connections WHERE ${where.join(" AND ")} ORDER BY name COLLATE "C", id COLLATE "C"`, params)).rows.map(dataConnectionFromRow);
    },
    async dataConnection(on, workspace, id) {
      const row = (await on.query<DataConnectionRow>("SELECT * FROM automation_data_connections WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && dataConnectionFromRow(row);
    },
    async putDataConnection(on, entry, expectedVersion) {
      if (expectedVersion !== undefined) {
        const existing = (await on.query<{ version: number }>("SELECT version FROM automation_data_connections WHERE workspace_id = $1 AND id = $2", [entry.workspace, entry.id])).rows[0];
        if (!existing || Number(existing.version) !== expectedVersion) return false;
      }
      await on.query(`INSERT INTO automation_data_connections (${dataConnectionColumns}) VALUES (${places(dataConnectionColumns)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET ${updates(dataConnectionColumns, ["workspace_id", "id"])}`, dataConnectionValues(entry));
      return true;
    },
    async recordDataConnectionUsage(on, workspace, id, at) {
      await on.query("UPDATE automation_data_connections SET last_used_at = $1, run_count = run_count + 1 WHERE workspace_id = $2 AND id = $3", [at, workspace, id]);
    },
    async removeDataConnection(on, workspace, id) {
      return ((await on.query("DELETE FROM automation_data_connections WHERE workspace_id = $1 AND id = $2", [workspace, id])).rowCount ?? 0) > 0;
    },
    async dataNodes(on, workspace, filter = {}) {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspace];
      if (filter.connectionId) { params.push(filter.connectionId); where.push(`connection_id = $${params.length}`); }
      if (filter.layer) { params.push(filter.layer); where.push(`layer = $${params.length}`); }
      if (filter.departmentId) { params.push(filter.departmentId); where.push(`department_id = $${params.length}`); }
      return (await on.query<DataNodeRow>(`SELECT * FROM automation_data_nodes WHERE ${where.join(" AND ")} ORDER BY name COLLATE "C", id COLLATE "C"`, params)).rows.map(dataNodeFromRow);
    },
    async dataNode(on, workspace, id) {
      const row = (await on.query<DataNodeRow>("SELECT * FROM automation_data_nodes WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && dataNodeFromRow(row);
    },
    async putDataNode(on, entry) {
      await on.query(`INSERT INTO automation_data_nodes (${dataNodeColumns}) VALUES (${places(dataNodeColumns)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET ${updates(dataNodeColumns, ["workspace_id", "id"])}`, dataNodeValues(entry));
    },
    async removeDataNode(on, workspace, id) {
      return ((await on.query("DELETE FROM automation_data_nodes WHERE workspace_id = $1 AND id = $2", [workspace, id])).rowCount ?? 0) > 0;
    },
    async dataNodeVersions(on, workspace, nodeId) {
      return (await on.query<DataNodeVersionRow>("SELECT * FROM automation_data_node_versions WHERE workspace_id = $1 AND node_id = $2 ORDER BY version ASC", [workspace, nodeId])).rows.map(dataNodeVersionFromRow);
    },
    async dataNodeVersion(on, workspace, nodeId, version) {
      const row = (await on.query<DataNodeVersionRow>("SELECT * FROM automation_data_node_versions WHERE workspace_id = $1 AND node_id = $2 AND version = $3", [workspace, nodeId, version])).rows[0];
      return row && dataNodeVersionFromRow(row);
    },
    async putDataNodeVersion(on, entry) {
      await on.query(`INSERT INTO automation_data_node_versions (${dataNodeVersionColumns}) VALUES (${places(dataNodeVersionColumns)})
        ON CONFLICT (workspace_id, node_id, version) DO UPDATE SET ${updates(dataNodeVersionColumns, ["workspace_id", "node_id", "version"])}`, dataNodeVersionValues(entry));
    },
    async dataNodeGrants(on, workspace, filter = {}) {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspace];
      if (filter.nodeId) { params.push(filter.nodeId); where.push(`node_id = $${params.length}`); }
      if (filter.subjectKind) { params.push(filter.subjectKind); where.push(`subject_kind = $${params.length}`); }
      if (filter.subjectId) { params.push(filter.subjectId); where.push(`subject_id = $${params.length}`); }
      return (await on.query<DataNodeGrantRow>(`SELECT * FROM automation_data_node_grants WHERE ${where.join(" AND ")} ORDER BY granted_at, id COLLATE "C"`, params)).rows.map(dataNodeGrantFromRow);
    },
    async dataNodeGrant(on, workspace, id) {
      const row = (await on.query<DataNodeGrantRow>("SELECT * FROM automation_data_node_grants WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && dataNodeGrantFromRow(row);
    },
    async putDataNodeGrant(on, entry) {
      await on.query(`INSERT INTO automation_data_node_grants (${dataNodeGrantColumns}) VALUES (${places(dataNodeGrantColumns)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET ${updates(dataNodeGrantColumns, ["workspace_id", "id"])}`, dataNodeGrantValues(entry));
    },
    async revokeDataNodeGrantCascade(on, workspace, grantId) {
      const rows = (await on.query<{ id: string }>(`
        WITH RECURSIVE tree(id) AS (
          SELECT id FROM automation_data_node_grants WHERE workspace_id = $1 AND id = $2
          UNION ALL
          SELECT g.id FROM automation_data_node_grants g JOIN tree t ON g.parent_grant_id = t.id WHERE g.workspace_id = $1
        )
        SELECT id FROM tree ORDER BY id COLLATE "C"
      `, [workspace, grantId])).rows;
      const ids = rows.map((row) => row.id);
      if (!ids.length) return [];
      await on.query("DELETE FROM automation_data_node_grants WHERE workspace_id = $1 AND id = $2", [workspace, grantId]);
      return ids;
    },
    async dataSyncSchemas(on, workspace, flowId) {
      return (await on.query<DataSyncSchemaRow>("SELECT * FROM automation_data_sync_schemas WHERE workspace_id = $1 AND flow_id = $2 ORDER BY step_key COLLATE \"C\"", [workspace, flowId])).rows.map(dataSyncSchemaFromRow);
    },
    async dataSyncSchema(on, workspace, flowId, stepKey) {
      const row = (await on.query<DataSyncSchemaRow>("SELECT * FROM automation_data_sync_schemas WHERE workspace_id = $1 AND flow_id = $2 AND step_key = $3", [workspace, flowId, stepKey])).rows[0];
      return row && dataSyncSchemaFromRow(row);
    },
    async putDataSyncSchema(on, entry) {
      await on.query(`INSERT INTO automation_data_sync_schemas (${dataSyncSchemaColumns}) VALUES (${places(dataSyncSchemaColumns)})
        ON CONFLICT (workspace_id, flow_id, step_key) DO UPDATE SET ${updates(dataSyncSchemaColumns, ["workspace_id", "flow_id", "step_key"])}`, dataSyncSchemaValues(entry));
    },
    async fileSyncFreshness(on, workspace, fileId) {
      const row = (await on.query<FileSyncFreshnessRow>("SELECT * FROM automation_file_sync_freshness WHERE workspace_id = $1 AND file_id = $2", [workspace, fileId])).rows[0];
      return row && fileSyncFreshnessFromRow(row);
    },
    async putFileSyncFreshness(on, entry) {
      await on.query(`INSERT INTO automation_file_sync_freshness (${fileSyncFreshnessColumns}) VALUES (${places(fileSyncFreshnessColumns)})
        ON CONFLICT (workspace_id, file_id) DO UPDATE SET ${updates(fileSyncFreshnessColumns, ["workspace_id", "file_id"])}`, fileSyncFreshnessValues(entry));
    },
    async pruneExpiredRunDetails(on, workspace, cutoffAt) {
      const result = await on.query(`
        UPDATE automation_steps
        SET input = NULL, output = NULL
        WHERE (input IS NOT NULL OR output IS NOT NULL)
          AND run_id IN (
            SELECT id FROM automation_document_runs
            WHERE workspace_id = $1 AND at < $2 AND state IN ('done', 'failed', 'cancelled', 'suppressed')
          )
      `, [workspace, cutoffAt]);
      return result.rowCount ?? 0;
    },
    async workspacesWithDocumentRuns(on) {
      return (await on.query<{ workspace_id: string }>("SELECT DISTINCT workspace_id FROM automation_document_runs")).rows.map((row) => row.workspace_id);
    },
    async incomingWebhooks(on, workspace, filter = {}) {
      if (filter.flowId) {
        return (await on.query<IncomingWebhookRow>('SELECT * FROM automation_incoming_webhooks WHERE workspace_id = $1 AND flow_id = $2 ORDER BY created_at, id COLLATE "C"', [workspace, filter.flowId])).rows.map(incomingWebhookFromRow);
      }
      return (await on.query<IncomingWebhookRow>('SELECT * FROM automation_incoming_webhooks WHERE workspace_id = $1 ORDER BY created_at, id COLLATE "C"', [workspace])).rows.map(incomingWebhookFromRow);
    },
    async incomingWebhook(on, workspace, id) {
      const row = (await on.query<IncomingWebhookRow>("SELECT * FROM automation_incoming_webhooks WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && incomingWebhookFromRow(row);
    },
    async incomingWebhookByTokenHash(on, tokenHash) {
      const row = (await on.query<IncomingWebhookRow>("SELECT * FROM automation_incoming_webhooks WHERE token_hash = $1", [tokenHash])).rows[0];
      return row && incomingWebhookFromRow(row);
    },
    async putIncomingWebhook(on, entry) {
      await on.query(`INSERT INTO automation_incoming_webhooks (${incomingWebhookColumns}) VALUES (${places(incomingWebhookColumns)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET ${updates(incomingWebhookColumns, ["workspace_id", "id"])}`, incomingWebhookValues(entry));
    },
    async recordIncomingWebhookTriggered(on, workspace, id, at) {
      await on.query("UPDATE automation_incoming_webhooks SET last_triggered_at = $1 WHERE workspace_id = $2 AND id = $3", [at, workspace, id]);
    },
    async removeIncomingWebhook(on, workspace, id) {
      return ((await on.query("DELETE FROM automation_incoming_webhooks WHERE workspace_id = $1 AND id = $2", [workspace, id])).rowCount ?? 0) > 0;
    },
    async removeIncomingWebhooksForFlow(on, workspace, flowId) {
      const rows = (await on.query<IncomingWebhookRow>('SELECT * FROM automation_incoming_webhooks WHERE workspace_id = $1 AND flow_id = $2 ORDER BY created_at, id COLLATE "C"', [workspace, flowId])).rows.map(incomingWebhookFromRow);
      if (rows.length) await on.query("DELETE FROM automation_incoming_webhooks WHERE workspace_id = $1 AND flow_id = $2", [workspace, flowId]);
      return rows;
    },
    async claimIncomingWebhookReplay(on, workspace, webhookId, replayId, receivedAt, expiresAt) {
      await on.query("DELETE FROM automation_incoming_webhook_replays WHERE expires_at <= $1", [receivedAt]);
      return ((await on.query("INSERT INTO automation_incoming_webhook_replays (workspace_id, webhook_id, replay_id, received_at, expires_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING",
        [workspace, webhookId, replayId, receivedAt, expiresAt])).rowCount ?? 0) > 0;
    },
    async pruneIncomingWebhookReplays(on, cutoffAt) {
      return (await on.query("DELETE FROM automation_incoming_webhook_replays WHERE expires_at <= $1", [cutoffAt])).rowCount ?? 0;
    },
  }, { lock: "automation", partOf: runWorkspace, readJoins: ["documentFlow", "documentRun"] });
  return {
    ...store,
    claimConnectionUsage: (workspace, connectionId, departmentId, month, limit, at) =>
      store.atomically((tx) => tx.claimConnectionUsage(workspace, connectionId, departmentId, month, limit, at)),
    withTransactionReads: read => withTransactionReads(database, read),
  };
}
