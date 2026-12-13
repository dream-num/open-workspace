import { w7DocumentInserts } from "../schema/upgrade-flows.ts";
import type { AutomationRepository } from "@open-workspace/automation-server/repository";
import {
  mentionTaskValues, mentionTaskRow, type MentionTaskRow,
  approvalColumns, approvalRow, approvalValues, callbackColumns, callbackRow, callbackValues, connectionColumns, connectionRow, connectionValues,
  documentFlowRow, documentFlowValues, documentRunRow, documentRunValues, flowRow, flowValues, revisionRow, revisionValues, runRow, runValues, stepRow, stepValues, inboxPageSql, waitColumns, waitRow, waitValues, watchColumns, watchRow, watchValues, agentWatchColumns, agentWatchRow, agentWatchValues,
  connectorColumns, connectorRow, connectorValues, connectorLinkColumns, connectorLinkRow, connectorLinkValues, connectionUsageRow, type ConnectorRow, type ConnectorLinkRow, type ConnectionUsageDbRow,
  type ApprovalRow, type CallbackRow, type ConnectionRow, type DocumentFlowRow, type DocumentRunRow, type FlowRow, type RevisionRow, type RunRow, type StepRow, type WaitRow, type WatchRow, type AgentWatchRow,
} from "../schema/automation.ts";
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
import { repositoryOf, withTransactionReads, type SqliteDatabase } from "./database.ts";

export function sqliteAutomation(database: SqliteDatabase): AutomationRepository {
  const sql = (text: string) => database.prepare(text);
  const mentionTask = sql("SELECT * FROM automation_mention_tasks WHERE workspace_id = ? AND id = ?");
  const mentionTaskFor = sql("SELECT * FROM automation_mention_tasks WHERE workspace_id = ? AND message_id = ? AND connector_id = ?");
  const otherMentionOwnsRemote = sql(`SELECT 1 FROM automation_mention_tasks
    WHERE workspace_id = ? AND connector_id = ? AND json_extract(body, '$.remoteId') = ? AND id <> ? LIMIT 1`);
  const addMentionTask = sql("INSERT INTO automation_mention_tasks (id, workspace_id, message_id, connector_id, sequence, body) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING");
  const updateMentionTask = sql(`UPDATE automation_mention_tasks SET sequence = sequence + 1, body = ?
    WHERE id = ? AND workspace_id = ? AND message_id = ? AND connector_id = ? AND sequence = ?`);
  const flows = sql("SELECT * FROM automation_w7_api WHERE workspace_id = ? ORDER BY created_at, id");
  const flow = sql("SELECT * FROM automation_w7_api WHERE workspace_id = ? AND id = ?");
  const starting = sql("SELECT * FROM automation_flows WHERE workspace_id = ? AND starter_event = ? AND enabled = 1 AND file_backed = 0 ORDER BY created_at, id");
  const putFlow = sql(`INSERT INTO automation_flows (id, workspace_id, name, owner, starter_event, starter, steps, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET name = excluded.name, owner = excluded.owner, starter_event = excluded.starter_event, starter = excluded.starter,
      steps = excluded.steps, enabled = excluded.enabled`);
  const removeFlow = sql("DELETE FROM automation_flows WHERE workspace_id = ? AND id = ?");
  const addRun = sql("INSERT INTO automation_runs (id, flow_id, workspace_id, event_id, correlation_id, task_id, suppressed, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING");
  const ranInChain = sql("SELECT 1 FROM automation_runs WHERE flow_id = ? AND correlation_id = ? AND event_id <> ? AND suppressed IS NULL LIMIT 1");
  const runsSince = sql("SELECT COUNT(*) AS n FROM automation_runs WHERE flow_id = ? AND at >= ? AND suppressed IS NULL");
  const documentFlows = sql("SELECT * FROM automation_documents WHERE workspace_id = ? ORDER BY created_at, id");
  const documentFlow = sql("SELECT * FROM automation_documents WHERE workspace_id = ? AND id = ?");
  const startingDocuments = sql("SELECT * FROM automation_documents WHERE workspace_id = ? AND starter_event = ? AND enabled = 1 ORDER BY created_at, id");
  const scheduledDocuments = sql("SELECT * FROM automation_documents WHERE schedule IS NOT NULL AND enabled = 1 ORDER BY created_at, id");
  const putDocumentFlow = sql(`INSERT INTO automation_documents (id, workspace_id, name, owner, created_at, enabled, active_revision, enabled_by, starter_event, paused, failing, schedule)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET name = excluded.name, owner = excluded.owner, enabled = excluded.enabled, active_revision = excluded.active_revision,
      enabled_by = excluded.enabled_by, starter_event = excluded.starter_event, paused = excluded.paused, failing = excluded.failing, schedule = excluded.schedule`);
  const removeDocumentFlow = sql("DELETE FROM automation_documents WHERE workspace_id = ? AND id = ?");
  const putRevision = sql(`INSERT INTO automation_revisions (flow_id, workspace_id, revision, definition, saved_at, saved_by, verified) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (flow_id, revision) DO UPDATE SET definition = excluded.definition, saved_at = excluded.saved_at, saved_by = excluded.saved_by, verified = excluded.verified`);
  const revision = sql("SELECT * FROM automation_revisions WHERE workspace_id = ? AND flow_id = ? AND revision = ?");
  const revisions = sql("SELECT * FROM automation_revisions WHERE workspace_id = ? AND flow_id = ? ORDER BY revision DESC");
  const runColumns = "id, flow_id, workspace_id, revision, mode, state, at, ended_at, event_id, correlation_id, task_id, actor, actor_id, reason, error, input, confirmed";
  const addDocumentRun = sql(`INSERT INTO automation_document_runs (${runColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`);
  const putDocumentRun = sql(`INSERT INTO automation_document_runs (${runColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET state = excluded.state, ended_at = excluded.ended_at, task_id = excluded.task_id, reason = excluded.reason, error = excluded.error,
      input = excluded.input, confirmed = excluded.confirmed, revision = excluded.revision`);
  const documentRun = sql("SELECT * FROM automation_document_runs WHERE workspace_id = ? AND id = ?");
  const documentRanInChain = sql("SELECT 1 FROM automation_document_runs WHERE flow_id = ? AND correlation_id = ? AND event_id IS NOT NULL AND event_id <> ? AND state <> 'suppressed' LIMIT 1");
  const documentRunsSince = sql("SELECT COUNT(*) AS n FROM automation_document_runs WHERE flow_id = ? AND mode = 'live' AND at >= ? AND state <> 'suppressed'");
  const putStep = sql(`INSERT INTO automation_steps (run_id, step_key, position, pointer, name, iteration, state, attempt, started_at, duration_ms, input, output, error, marks)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (run_id, step_key) DO UPDATE SET position = excluded.position, state = excluded.state, attempt = excluded.attempt, started_at = excluded.started_at,
      duration_ms = excluded.duration_ms, input = excluded.input, output = excluded.output, error = excluded.error, marks = excluded.marks`);
  const steps = sql("SELECT * FROM automation_steps WHERE run_id = ? ORDER BY position, step_key");
  const places = (columns: string) => columns.split(", ").map(() => "?").join(", ");
  const updates = (columns: string, keys: string[]) => columns.split(", ").filter((column) => !keys.includes(column)).map((column) => `${column} = excluded.${column}`).join(", ");
  const connections = sql("SELECT * FROM automation_connections WHERE workspace_id = ? ORDER BY name, id");
  const connection = sql("SELECT * FROM automation_connections WHERE workspace_id = ? AND id = ?");
  const putConnection = sql(`INSERT INTO automation_connections (${connectionColumns}) VALUES (${places(connectionColumns)})
    ON CONFLICT (id) DO UPDATE SET ${updates(connectionColumns, ["id", "workspace_id", "created_at"])}`);
  const removeConnection = sql("DELETE FROM automation_connections WHERE workspace_id = ? AND id = ?");
  const removeApprovals = sql("DELETE FROM automation_approvals WHERE workspace_id = ? AND connection_id = ?");
  const approval = sql("SELECT * FROM automation_approvals WHERE workspace_id = ? AND id = ?");
  const approvalFor = sql("SELECT * FROM automation_approvals WHERE workspace_id = ? AND connection_id = ? AND flow_id = ? AND scope = ?");
  const addApproval = sql(`INSERT INTO automation_approvals (${approvalColumns}) VALUES (${places(approvalColumns)}) ON CONFLICT DO NOTHING`);
  const putApproval = sql(`INSERT INTO automation_approvals (${approvalColumns}) VALUES (${places(approvalColumns)})
    ON CONFLICT (id) DO UPDATE SET state = excluded.state, decided_at = excluded.decided_at, decided_by = excluded.decided_by, note = excluded.note, kinds = excluded.kinds`);
  const callbackByToken = sql("SELECT * FROM automation_callbacks WHERE token_hash = ?");
  const callbackOf = sql("SELECT * FROM automation_callbacks WHERE run_id = ? AND step_key = ?");
  const putCallback = sql(`INSERT INTO automation_callbacks (${callbackColumns}) VALUES (${places(callbackColumns)})
    ON CONFLICT (id) DO UPDATE SET state = excluded.state, expires_at = excluded.expires_at, settled_at = excluded.settled_at, status = excluded.status, schema = excluded.schema, body = excluded.body`);
  const settleCallback = sql("UPDATE automation_callbacks SET state = ?, settled_at = ?, body = ? WHERE id = ? AND state = 'pending'");
  const addWait = sql(`INSERT INTO automation_waits (${waitColumns}) VALUES (${places(waitColumns)}) ON CONFLICT DO NOTHING`);
  const waitOf = sql("SELECT * FROM automation_waits WHERE run_id = ? AND step_key = ?");
  const waitById = sql("SELECT * FROM automation_waits WHERE workspace_id = ? AND id = ?");
  const settleWait = sql("UPDATE automation_waits SET state = ?, settled_at = ?, body = ?, settled_by = ? WHERE id = ? AND state = 'pending'");
  const cancelRequestWaits = sql("UPDATE automation_waits SET state = 'cancelled', settled_at = ? WHERE workspace_id = ? AND run_id = ? AND kind = 'request' AND state = 'pending'");
  const tableWatch = sql("SELECT * FROM automation_table_watches WHERE workspace_id = ? AND flow_id = ?");
  const tableWatches = sql("SELECT * FROM automation_table_watches WHERE workspace_id = ? AND file_id = ? ORDER BY armed_at, flow_id");
  const putTableWatch = sql(`INSERT INTO automation_table_watches (${watchColumns}) VALUES (${places(watchColumns)})
    ON CONFLICT (workspace_id, flow_id) DO UPDATE SET ${updates(watchColumns, ["workspace_id", "flow_id"])}`);
  const advanceTableWatch = sql("UPDATE automation_table_watches SET seen = ?, added = ?, checked_at = ?, version = version + 1 WHERE workspace_id = ? AND flow_id = ? AND version = ?");
  const removeTableWatch = sql("DELETE FROM automation_table_watches WHERE workspace_id = ? AND flow_id = ?");
  const agentWatch = sql("SELECT * FROM automation_agent_watches WHERE workspace_id = ? AND flow_id = ?");
  const agentWatches = sql("SELECT * FROM automation_agent_watches WHERE workspace_id = ? AND armed = 1 ORDER BY flow_id");
  const putAgentWatch = sql(`INSERT INTO automation_agent_watches (${agentWatchColumns}) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, flow_id) DO UPDATE SET armed = excluded.armed, version = excluded.version, body = excluded.body`);
  const changeAgentWatch = sql("UPDATE automation_agent_watches SET armed = ?, version = ?, body = ? WHERE workspace_id = ? AND flow_id = ? AND version = ?");
  const removeAgentWatch = sql("DELETE FROM automation_agent_watches WHERE workspace_id = ? AND flow_id = ?");
  const connectors = sql("SELECT * FROM automation_connectors WHERE workspace_id = ? ORDER BY name, id");
  const connector = sql("SELECT * FROM automation_connectors WHERE workspace_id = ? AND id = ?");
  const addConnector = sql(`INSERT INTO automation_connectors (${connectorColumns}) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`);
  const changeConnector = sql("UPDATE automation_connectors SET name = ?, version = ?, body = ? WHERE workspace_id = ? AND id = ? AND version = ?");
  const removeConnector = sql("DELETE FROM automation_connectors WHERE workspace_id = ? AND id = ?");
  const removeConnectorLinks = sql("DELETE FROM automation_connector_links WHERE workspace_id = ? AND connector_id = ?");
  const connectorLink = sql("SELECT * FROM automation_connector_links WHERE workspace_id = ? AND id = ?");
  const connectorLinkBySignIn = sql("SELECT * FROM automation_connector_links WHERE state_hash = ?");
  const addConnectorLink = sql(`INSERT INTO automation_connector_links (${connectorLinkColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`);
  const changeConnectorLink = sql("UPDATE automation_connector_links SET person_id = ?, state_hash = ?, changed_at = ?, version = ?, body = ? WHERE workspace_id = ? AND id = ? AND version = ?");
  const removeConnectorLink = sql("DELETE FROM automation_connector_links WHERE workspace_id = ? AND id = ?");
  const recordConnectionUsage = sql(`INSERT INTO automation_connection_usage (workspace_id, connection_id, department_id, month, call_count, updated_at)
    VALUES (?, ?, ?, ?, 1, ?)
    ON CONFLICT (workspace_id, connection_id, department_id, month) DO UPDATE SET call_count = automation_connection_usage.call_count + 1, updated_at = excluded.updated_at`);
  const connectionMonthlyCalls = sql("SELECT COALESCE(SUM(call_count), 0) AS total FROM automation_connection_usage WHERE workspace_id = ? AND connection_id = ? AND month = ?");
  const connectionUsageAll = sql("SELECT * FROM automation_connection_usage WHERE workspace_id = ? AND month = ? ORDER BY connection_id, department_id");
  const connectionUsageOne = sql("SELECT * FROM automation_connection_usage WHERE workspace_id = ? AND month = ? AND connection_id = ? ORDER BY connection_id, department_id");
  const store = repositoryOf<AutomationRepository>(database, {
    addMentionTask: (task) => addMentionTask.run(...mentionTaskValues(task)).changes > 0,
    mentionTask(workspace, id) {
      const row = mentionTask.get(workspace, id) as MentionTaskRow | undefined;
      return row && mentionTaskRow(row);
    },
    mentionTaskFor(workspace, message, connector) {
      const row = mentionTaskFor.get(workspace, message, connector) as MentionTaskRow | undefined;
      return row && mentionTaskRow(row);
    },
    otherMentionOwnsRemote(workspace, connector, remote, local) {
      return Boolean(otherMentionOwnsRemote.get(workspace, connector, remote, local));
    },
    updateMentionTask(task, expectedSequence) {
      const [id, workspace, message, connector, sequence, body] = mentionTaskValues(task);
      return sequence === expectedSequence + 1 && updateMentionTask.run(body, id, workspace, message, connector, expectedSequence).changes > 0;
    },
    connectors: (workspace) => (connectors.all(workspace) as ConnectorRow[]).map(connectorRow),
    connector: (workspace, id) => { const row = connector.get(workspace, id) as ConnectorRow | undefined; return row && connectorRow(row); },
    putConnector: (entry, expectedVersion) => {
      const [workspace, id, name, version, body] = connectorValues(entry);
      if (expectedVersion === undefined) return addConnector.run(workspace, id, name, version, body).changes > 0;
      return changeConnector.run(name, version, body, workspace, id, expectedVersion).changes > 0;
    },
    removeConnector: (workspace, id) => { removeConnectorLinks.run(workspace, id); removeConnector.run(workspace, id); },
    connectorLinks: (workspace, filter = {}) => {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (filter.connector) { where.push("connector_id = ?"); values.push(filter.connector); }
      if (filter.person) { where.push("person_id = ?"); values.push(filter.person); }
      return (sql(`SELECT * FROM automation_connector_links WHERE ${where.join(" AND ")} ORDER BY changed_at, id`).all(...values as never[]) as ConnectorLinkRow[]).map(connectorLinkRow);
    },
    connectorLink: (workspace, id) => { const row = connectorLink.get(workspace, id) as ConnectorLinkRow | undefined; return row && connectorLinkRow(row); },
    connectorLinkBySignIn: (stateHash) => { const row = connectorLinkBySignIn.get(stateHash) as ConnectorLinkRow | undefined; return row && connectorLinkRow(row); },
    putConnectorLink: (link, expectedVersion) => {
      const [workspace, id, connectorId, person, stateHash, changedAt, version, body] = connectorLinkValues(link);
      if (expectedVersion === undefined) return addConnectorLink.run(workspace, id, connectorId, person, stateHash, changedAt, version, body).changes > 0;
      return changeConnectorLink.run(person, stateHash, changedAt, version, body, workspace, id, expectedVersion).changes > 0;
    },
    removeConnectorLink: (workspace, id) => void removeConnectorLink.run(workspace, id),
    recordConnectionUsage: (workspace, connectionId, departmentId, month, at) => {
      recordConnectionUsage.run(workspace, connectionId, departmentId, month, at);
      return Number((connectionMonthlyCalls.get(workspace, connectionId, month) as { total: number | string } | undefined)?.total ?? 0);
    },
    claimConnectionUsage: (workspace, connectionId, departmentId, month, limit, at) => {
      const used = Number((connectionMonthlyCalls.get(workspace, connectionId, month) as { total: number | string } | undefined)?.total ?? 0);
      if (limit !== undefined && limit > 0 && used >= limit) {
        return { allowed: false, used };
      }
      recordConnectionUsage.run(workspace, connectionId, departmentId, month, at);
      return { allowed: true, used: used + 1 };
    },
    connectionMonthlyCalls: (workspace, connectionId, month) =>
      Number((connectionMonthlyCalls.get(workspace, connectionId, month) as { total: number | string } | undefined)?.total ?? 0),
    connectionUsage: (workspace, filter) => (filter.connectionId
      ? connectionUsageOne.all(workspace, filter.month, filter.connectionId)
      : connectionUsageAll.all(workspace, filter.month) as ConnectionUsageDbRow[]).map((row) => connectionUsageRow(row as ConnectionUsageDbRow)),
    tableWatch: (workspace, flowId) => { const row = tableWatch.get(workspace, flowId) as WatchRow | undefined; return row && watchRow(row); },
    tableWatches: (workspace, file) => (tableWatches.all(workspace, file) as WatchRow[]).map(watchRow),
    putTableWatch: (watch) => void putTableWatch.run(...watchValues(watch) as never[]),
    advanceTableWatch: (workspace, flowId, version, { seen, added, checkedAt }) => advanceTableWatch.run(seen, added, checkedAt, workspace, flowId, version).changes > 0,
    removeTableWatch: (workspace, flowId) => void removeTableWatch.run(workspace, flowId),
    agentWatch: (workspace, flowId) => { const row = agentWatch.get(workspace, flowId) as AgentWatchRow | undefined; return row && agentWatchRow(row); },
    agentWatches: (workspace) => (agentWatches.all(workspace) as AgentWatchRow[]).map(agentWatchRow),
    putAgentWatch: (watch, expectedVersion) => {
      const [workspace, flowId, armed, version, body] = agentWatchValues(watch);
      if (expectedVersion === undefined) { putAgentWatch.run(workspace, flowId, armed, version, body); return true; }
      return changeAgentWatch.run(armed, version, body, workspace, flowId, expectedVersion).changes > 0;
    },
    removeAgentWatch: (workspace, flowId) => void removeAgentWatch.run(workspace, flowId),
    connections: (workspace) => (connections.all(workspace) as ConnectionRow[]).map(connectionRow),
    connection: (workspace, id) => { const row = connection.get(workspace, id) as ConnectionRow | undefined; return row && connectionRow(row); },
    putConnection: (entry) => void putConnection.run(...connectionValues(entry)),
    removeConnection: (workspace, id) => { removeApprovals.run(workspace, id); removeConnection.run(workspace, id); },
    approvals: (workspace, filter = {}) => {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (filter.state) { where.push("state = ?"); values.push(filter.state); }
      if (filter.connection) { where.push("connection_id = ?"); values.push(filter.connection); }
      if (filter.flow) { where.push("flow_id = ?"); values.push(filter.flow); }
      return (database.prepare(`SELECT * FROM automation_approvals WHERE ${where.join(" AND ")} ORDER BY requested_at DESC, id DESC`).all(...values as never[]) as ApprovalRow[]).map(approvalRow);
    },
    approval: (workspace, id) => { const row = approval.get(workspace, id) as ApprovalRow | undefined; return row && approvalRow(row); },
    approvalFor: (workspace, connectionId, flowId, scope) => { const row = approvalFor.get(workspace, connectionId, flowId, scope) as ApprovalRow | undefined; return row && approvalRow(row); },
    addApproval: (entry) => addApproval.run(...approvalValues(entry)).changes > 0,
    putApproval: (entry) => void putApproval.run(...approvalValues(entry)),
    callbackByToken: (hash) => { const row = callbackByToken.get(hash) as CallbackRow | undefined; return row && callbackRow(row); },
    callbackOf: (run, step) => { const row = callbackOf.get(run, step) as CallbackRow | undefined; return row && callbackRow(row); },
    putCallback: (wait) => void putCallback.run(...callbackValues(wait)),
    settleCallback: (id, state, at, body) => settleCallback.run(state, at, body === undefined ? null : JSON.stringify(body), id).changes > 0,
    addWait: (wait) => addWait.run(...waitValues(wait) as never[]).changes > 0,
    waitOf: (run, step) => { const row = waitOf.get(run, step) as WaitRow | undefined; return row && waitRow(row); },
    wait: (workspace, id) => { const row = waitById.get(workspace, id) as WaitRow | undefined; return row && waitRow(row); },
    waits: (workspace, { reviewer, kind, state, eventType, run, flow, before, limit }) => {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (kind) { where.push("kind = ?"); values.push(kind); }
      if (state) { where.push("state = ?"); values.push(state); }
      if (eventType) { where.push("event_type = ?"); values.push(eventType); }
      if (run) { where.push("run_id = ?"); values.push(run); }
      if (flow) { where.push("flow_id = ?"); values.push(flow); }
      if (reviewer !== undefined) {
        where.push(`(json_extract(details, '$.announcement') IS NOT NULL OR EXISTS (
          SELECT 1 FROM json_each(details, '$.approvers') WHERE json_extract(value, '$.id') = ?
        ))`);
        values.push(reviewer);
      }
      if (before) { where.push("(created_at, id) < (?, ?)"); values.push(before.at, before.id); }
      const page = `SELECT * FROM automation_waits WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`;
      return (database.prepare(reviewer === undefined ? page : inboxPageSql(page)).all(...values as never[], limit) as WaitRow[]).map(waitRow);
    },
    settleWait: (id, state, at, body, by) => settleWait.run(state, at, body === undefined ? null : JSON.stringify(body), by ? JSON.stringify(by) : null, id).changes > 0,
    cancelRequestWaits(workspace, run, at) { cancelRequestWaits.run(at, workspace, run); },


    documentFlows: (workspace) => (documentFlows.all(workspace) as DocumentFlowRow[]).map(documentFlowRow),
    documentFlow: (workspace, id) => { const row = documentFlow.get(workspace, id) as DocumentFlowRow | undefined; return row && documentFlowRow(row); },
    startingDocuments: (workspace, event) => (startingDocuments.all(workspace, event) as DocumentFlowRow[]).map(documentFlowRow),
    scheduledDocuments: () => (scheduledDocuments.all() as DocumentFlowRow[]).map(documentFlowRow),
    putDocumentFlow: (entry) => void putDocumentFlow.run(...documentFlowValues(entry)),
    removeDocumentFlow: (workspace, id) => void removeDocumentFlow.run(workspace, id),
    putRevision: (entry) => void putRevision.run(...revisionValues(entry)),
    revision: (workspace, flowId, number) => { const row = revision.get(workspace, flowId, number) as RevisionRow | undefined; return row && revisionRow(row); },
    revisions: (workspace, flowId) => (revisions.all(workspace, flowId) as RevisionRow[]).map(revisionRow),
    addDocumentRun: (run) => addDocumentRun.run(...documentRunValues(run)).changes > 0,
    putDocumentRun: (run) => void putDocumentRun.run(...documentRunValues(run)),
    documentRun: (workspace, id) => { const row = documentRun.get(workspace, id) as DocumentRunRow | undefined; return row && documentRunRow(row); },
    documentRuns: (workspace, { flow: flowId, flows: flowIds, state, after, before, actor, limit }) => {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (flowId) { where.push("flow_id = ?"); values.push(flowId); }
      if (flowIds) { where.push(flowIds.length ? `flow_id IN (${flowIds.map(() => "?").join(", ")})` : "0"); values.push(...flowIds); }
      if (state) { where.push("state = ?"); values.push(state); }
      if (after !== undefined) { where.push("at > ?"); values.push(after); }
      if (before !== undefined) { where.push("at < ?"); values.push(before); }
      if (actor) { where.push("actor_id = ?"); values.push(actor); }
      return (database.prepare(`SELECT * FROM automation_document_runs WHERE ${where.join(" AND ")} ORDER BY at DESC, id DESC LIMIT ?`).all(...values as never[], limit) as DocumentRunRow[]).map(documentRunRow);
    },
    documentRanInChain: (flowId, correlation, event) => Boolean(documentRanInChain.get(flowId, correlation, event)),
    documentRunsSince: (flowId, since) => (documentRunsSince.get(flowId, since) as { n: number }).n,
    putStep: (step) => void putStep.run(...stepValues(step)),
    putSteps(steps) { for (const step of steps) putStep.run(...stepValues(step)); },
    steps: (run) => (steps.all(run) as StepRow[]).map(stepRow),

    isFileBacked: (workspace, id) => Boolean(sql("SELECT 1 FROM automation_flows WHERE workspace_id = ? AND id = ? AND file_backed = 1").get(workspace, id)),
    trashFlowFile: (workspace, id, at) => void sql("UPDATE files SET trashed_at = ?, modified_at = ? WHERE workspace_id = ? AND id = ? AND kind = 'flow'").run(at, at, workspace, id),
    adoptFlow(workspace, id) {
      for (const statement of w7DocumentInserts("WHERE workspace_id = ? AND id = ?")) sql(statement).run(workspace, id);
      sql("UPDATE automation_flows SET file_backed = 1 WHERE workspace_id = ? AND id = ?").run(workspace, id);
    },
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

    dataConnections(workspace, filter = {}) {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspace];
      if (filter.layer) { where.push("layer = ?"); params.push(filter.layer); }
      if (filter.ownerUserId) { where.push("owner_user_id = ?"); params.push(filter.ownerUserId); }
      if (filter.departmentId) { where.push("department_id = ?"); params.push(filter.departmentId); }
      return (database.prepare(`SELECT * FROM automation_data_connections WHERE ${where.join(" AND ")} ORDER BY name, id`).all(...params as never[]) as DataConnectionRow[]).map(dataConnectionFromRow);
    },
    dataConnection(workspace, id) {
      const row = sql("SELECT * FROM automation_data_connections WHERE workspace_id = ? AND id = ?").get(workspace, id) as DataConnectionRow | undefined;
      return row && dataConnectionFromRow(row);
    },
    putDataConnection(entry, expectedVersion) {
      if (expectedVersion !== undefined) {
        const existing = sql("SELECT version FROM automation_data_connections WHERE workspace_id = ? AND id = ?").get(entry.workspace, entry.id) as { version: number } | undefined;
        if (!existing || existing.version !== expectedVersion) return false;
      }
      sql(`INSERT INTO automation_data_connections (${dataConnectionColumns}) VALUES (${places(dataConnectionColumns)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET ${updates(dataConnectionColumns, ["workspace_id", "id"])}`).run(...dataConnectionValues(entry) as never[]);
      return true;
    },
    recordDataConnectionUsage(workspace, id, at) {
      sql("UPDATE automation_data_connections SET last_used_at = ?, run_count = run_count + 1 WHERE workspace_id = ? AND id = ?").run(at, workspace, id);
    },
    removeDataConnection(workspace, id) {
      return sql("DELETE FROM automation_data_connections WHERE workspace_id = ? AND id = ?").run(workspace, id).changes > 0;
    },
    dataNodes(workspace, filter = {}) {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspace];
      if (filter.connectionId) { where.push("connection_id = ?"); params.push(filter.connectionId); }
      if (filter.layer) { where.push("layer = ?"); params.push(filter.layer); }
      if (filter.departmentId) { where.push("department_id = ?"); params.push(filter.departmentId); }
      return (database.prepare(`SELECT * FROM automation_data_nodes WHERE ${where.join(" AND ")} ORDER BY name, id`).all(...params as never[]) as DataNodeRow[]).map(dataNodeFromRow);
    },
    dataNode(workspace, id) {
      const row = sql("SELECT * FROM automation_data_nodes WHERE workspace_id = ? AND id = ?").get(workspace, id) as DataNodeRow | undefined;
      return row && dataNodeFromRow(row);
    },
    putDataNode(entry) {
      sql(`INSERT INTO automation_data_nodes (${dataNodeColumns}) VALUES (${places(dataNodeColumns)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET ${updates(dataNodeColumns, ["workspace_id", "id"])}`).run(...dataNodeValues(entry) as never[]);
    },
    removeDataNode(workspace, id) {
      return sql("DELETE FROM automation_data_nodes WHERE workspace_id = ? AND id = ?").run(workspace, id).changes > 0;
    },
    dataNodeVersions(workspace, nodeId) {
      return (sql("SELECT * FROM automation_data_node_versions WHERE workspace_id = ? AND node_id = ? ORDER BY version ASC").all(workspace, nodeId) as DataNodeVersionRow[]).map(dataNodeVersionFromRow);
    },
    dataNodeVersion(workspace, nodeId, version) {
      const row = sql("SELECT * FROM automation_data_node_versions WHERE workspace_id = ? AND node_id = ? AND version = ?").get(workspace, nodeId, version) as DataNodeVersionRow | undefined;
      return row && dataNodeVersionFromRow(row);
    },
    putDataNodeVersion(entry) {
      sql(`INSERT INTO automation_data_node_versions (${dataNodeVersionColumns}) VALUES (${places(dataNodeVersionColumns)})
        ON CONFLICT (workspace_id, node_id, version) DO UPDATE SET ${updates(dataNodeVersionColumns, ["workspace_id", "node_id", "version"])}`).run(...dataNodeVersionValues(entry) as never[]);
    },
    dataNodeGrants(workspace, filter = {}) {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspace];
      if (filter.nodeId) { where.push("node_id = ?"); params.push(filter.nodeId); }
      if (filter.subjectKind) { where.push("subject_kind = ?"); params.push(filter.subjectKind); }
      if (filter.subjectId) { where.push("subject_id = ?"); params.push(filter.subjectId); }
      return (database.prepare(`SELECT * FROM automation_data_node_grants WHERE ${where.join(" AND ")} ORDER BY granted_at, id`).all(...params as never[]) as DataNodeGrantRow[]).map(dataNodeGrantFromRow);
    },
    dataNodeGrant(workspace, id) {
      const row = sql("SELECT * FROM automation_data_node_grants WHERE workspace_id = ? AND id = ?").get(workspace, id) as DataNodeGrantRow | undefined;
      return row && dataNodeGrantFromRow(row);
    },
    putDataNodeGrant(entry) {
      sql(`INSERT INTO automation_data_node_grants (${dataNodeGrantColumns}) VALUES (${places(dataNodeGrantColumns)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET ${updates(dataNodeGrantColumns, ["workspace_id", "id"])}`).run(...dataNodeGrantValues(entry) as never[]);
    },
    revokeDataNodeGrantCascade(workspace, grantId) {
      const rows = sql(`
        WITH RECURSIVE tree(id) AS (
          SELECT id FROM automation_data_node_grants WHERE workspace_id = ? AND id = ?
          UNION ALL
          SELECT g.id FROM automation_data_node_grants g JOIN tree t ON g.parent_grant_id = t.id WHERE g.workspace_id = ?
        )
        SELECT id FROM tree ORDER BY id
      `).all(workspace, grantId, workspace) as { id: string }[];
      const ids = rows.map((row) => row.id);
      if (!ids.length) return [];
      sql("DELETE FROM automation_data_node_grants WHERE workspace_id = ? AND id = ?").run(workspace, grantId);
      // Defensive cleanup for any child rows if foreign_keys pragma were disabled.
      for (const id of ids) {
        sql("DELETE FROM automation_data_node_grants WHERE workspace_id = ? AND id = ?").run(workspace, id);
      }
      return ids;
    },
    dataSyncSchemas(workspace, flowId) {
      return (sql("SELECT * FROM automation_data_sync_schemas WHERE workspace_id = ? AND flow_id = ? ORDER BY step_key").all(workspace, flowId) as DataSyncSchemaRow[]).map(dataSyncSchemaFromRow);
    },
    dataSyncSchema(workspace, flowId, stepKey) {
      const row = sql("SELECT * FROM automation_data_sync_schemas WHERE workspace_id = ? AND flow_id = ? AND step_key = ?").get(workspace, flowId, stepKey) as DataSyncSchemaRow | undefined;
      return row && dataSyncSchemaFromRow(row);
    },
    putDataSyncSchema(entry) {
      sql(`INSERT INTO automation_data_sync_schemas (${dataSyncSchemaColumns}) VALUES (${places(dataSyncSchemaColumns)})
        ON CONFLICT (workspace_id, flow_id, step_key) DO UPDATE SET ${updates(dataSyncSchemaColumns, ["workspace_id", "flow_id", "step_key"])}`).run(...dataSyncSchemaValues(entry) as never[]);
    },
    fileSyncFreshness(workspace, fileId) {
      const row = sql("SELECT * FROM automation_file_sync_freshness WHERE workspace_id = ? AND file_id = ?").get(workspace, fileId) as FileSyncFreshnessRow | undefined;
      return row && fileSyncFreshnessFromRow(row);
    },
    putFileSyncFreshness(entry) {
      sql(`INSERT INTO automation_file_sync_freshness (${fileSyncFreshnessColumns}) VALUES (${places(fileSyncFreshnessColumns)})
        ON CONFLICT (workspace_id, file_id) DO UPDATE SET ${updates(fileSyncFreshnessColumns, ["workspace_id", "file_id"])}`).run(...fileSyncFreshnessValues(entry) as never[]);
    },
    pruneExpiredRunDetails(workspace, cutoffAt) {
      return sql(`
        UPDATE automation_steps
        SET input = NULL, output = NULL
        WHERE (input IS NOT NULL OR output IS NOT NULL)
          AND run_id IN (
            SELECT id FROM automation_document_runs
            WHERE workspace_id = ? AND at < ? AND state IN ('done', 'failed', 'cancelled', 'suppressed')
          )
      `).run(workspace, cutoffAt).changes;
    },
    workspacesWithDocumentRuns() {
      return (sql("SELECT DISTINCT workspace_id FROM automation_document_runs").all() as { workspace_id: string }[]).map((row) => row.workspace_id);
    },
    incomingWebhooks(workspace, filter = {}) {
      if (filter.flowId) {
        return (sql("SELECT * FROM automation_incoming_webhooks WHERE workspace_id = ? AND flow_id = ? ORDER BY created_at, id").all(workspace, filter.flowId) as IncomingWebhookRow[]).map(incomingWebhookFromRow);
      }
      return (sql("SELECT * FROM automation_incoming_webhooks WHERE workspace_id = ? ORDER BY created_at, id").all(workspace) as IncomingWebhookRow[]).map(incomingWebhookFromRow);
    },
    incomingWebhook(workspace, id) {
      const row = sql("SELECT * FROM automation_incoming_webhooks WHERE workspace_id = ? AND id = ?").get(workspace, id) as IncomingWebhookRow | undefined;
      return row && incomingWebhookFromRow(row);
    },
    incomingWebhookByTokenHash(tokenHash) {
      const row = sql("SELECT * FROM automation_incoming_webhooks WHERE token_hash = ?").get(tokenHash) as IncomingWebhookRow | undefined;
      return row && incomingWebhookFromRow(row);
    },
    putIncomingWebhook(entry) {
      sql(`INSERT INTO automation_incoming_webhooks (${incomingWebhookColumns}) VALUES (${places(incomingWebhookColumns)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET ${updates(incomingWebhookColumns, ["workspace_id", "id"])}`).run(...incomingWebhookValues(entry) as never[]);
    },
    recordIncomingWebhookTriggered(workspace, id, at) {
      sql("UPDATE automation_incoming_webhooks SET last_triggered_at = ? WHERE workspace_id = ? AND id = ?").run(at, workspace, id);
    },
    removeIncomingWebhook(workspace, id) {
      return sql("DELETE FROM automation_incoming_webhooks WHERE workspace_id = ? AND id = ?").run(workspace, id).changes > 0;
    },
    removeIncomingWebhooksForFlow(workspace, flowId) {
      const rows = (sql("SELECT * FROM automation_incoming_webhooks WHERE workspace_id = ? AND flow_id = ? ORDER BY created_at, id").all(workspace, flowId) as IncomingWebhookRow[]).map(incomingWebhookFromRow);
      if (rows.length) sql("DELETE FROM automation_incoming_webhooks WHERE workspace_id = ? AND flow_id = ?").run(workspace, flowId);
      return rows;
    },
    claimIncomingWebhookReplay(workspace, webhookId, replayId, receivedAt, expiresAt) {
      sql("DELETE FROM automation_incoming_webhook_replays WHERE expires_at <= ?").run(receivedAt);
      return sql("INSERT INTO automation_incoming_webhook_replays (workspace_id, webhook_id, replay_id, received_at, expires_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
        .run(workspace, webhookId, replayId, receivedAt, expiresAt).changes > 0;
    },
    pruneIncomingWebhookReplays(cutoffAt) {
      return sql("DELETE FROM automation_incoming_webhook_replays WHERE expires_at <= ?").run(cutoffAt).changes;
    },
  }, { readJoins: ["documentFlow", "documentRun"] });
  return {
    ...store,
    claimConnectionUsage: (workspace, connectionId, departmentId, month, limit, at) =>
      store.atomically((tx) => tx.claimConnectionUsage(workspace, connectionId, departmentId, month, limit, at)),
    withTransactionReads: read => withTransactionReads(database, read),
  };
}
