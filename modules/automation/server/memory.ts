import { AsyncLocalStorage } from "node:async_hooks";
import type { Approval, AutomationRepository, CallbackWait, Connection, ConnectionUsageRow, Connector, ConnectorLink, DocumentFlow, DocumentRun, Flow, FlowRevisionRecord, FlowRun, RunWait, StepRecord, StoredDataConnection, StoredDataNode, StoredDataNodeGrant, StoredDataNodeVersion, StoredDataSyncSchema, StoredFileSyncFreshness, StoredIncomingWebhook, StoredMentionTask, TableWatch, AgentWatch } from "./repository.ts";

/* Flows and runs in memory: the repository's second implementation, for tests. */
export function memoryAutomation(): AutomationRepository {
  const inside = new AsyncLocalStorage<boolean>();
  let turn: Promise<unknown> = Promise.resolve();
  let state = {
    adopted: new Set<string>(), flows: new Map<string, Flow>(), runs: [] as FlowRun[],
    documents: new Map<string, DocumentFlow>(), revisions: [] as FlowRevisionRecord[], documentRuns: new Map<string, DocumentRun>(), steps: [] as StepRecord[],
    connections: new Map<string, Connection>(), approvals: new Map<string, Approval>(), callbacks: new Map<string, CallbackWait>(), waits: new Map<string, RunWait>(),
    watches: new Map<string, TableWatch>(), agentWatches: new Map<string, AgentWatch>(),
    connectors: new Map<string, Connector>(), links: new Map<string, ConnectorLink>(),
    connectionUsage: new Map<string, ConnectionUsageRow>(),
    mentionTasks: new Map<string, StoredMentionTask>(),
    dataConnections: new Map<string, StoredDataConnection>(),
    dataNodes: new Map<string, StoredDataNode>(),
    dataNodeVersions: new Map<string, StoredDataNodeVersion>(),
    dataNodeGrants: new Map<string, StoredDataNodeGrant>(),
    dataSyncSchemas: new Map<string, StoredDataSyncSchema>(),
    fileSyncFreshness: new Map<string, StoredFileSyncFreshness>(),
    incomingWebhooks: new Map<string, StoredIncomingWebhook>(),
    incomingWebhookReplays: new Map<string, { workspace: string; webhookId: string; replayId: string; receivedAt: number; expiresAt: number }>(),
  };
  const copy = <T>(value: T): T => structuredClone(value);
  /** By code point, as both databases order these rows. */
  const binary = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
  const newestFirst = (left: { at: number; id: string }, right: { at: number; id: string }) => right.at - left.at || right.id.localeCompare(left.id);
  const store: AutomationRepository = {
    async addMentionTask(task) {
      if (state.mentionTasks.has(task.id) || [...state.mentionTasks.values()].some(entry =>
        entry.workspace === task.workspace && entry.message === task.message && entry.connector === task.connector)) return false;
      state.mentionTasks.set(task.id, copy(task));
      return true;
    },
    async mentionTask(workspace, id) {
      const task = state.mentionTasks.get(id);
      return task?.workspace === workspace ? copy(task) : undefined;
    },
    async mentionTaskFor(workspace, message, connector) {
      const task = [...state.mentionTasks.values()].find(entry => entry.workspace === workspace && entry.message === message && entry.connector === connector);
      return task && copy(task);
    },
    async otherMentionOwnsRemote(workspace, connector, remote, local) {
      return [...state.mentionTasks.values()].some(task => task.workspace === workspace && task.connector === connector && task.remoteId === remote && task.id !== local);
    },
    async updateMentionTask(task, expectedSequence) {
      const current = state.mentionTasks.get(task.id);
      if (!current || current.workspace !== task.workspace || current.message !== task.message || current.connector !== task.connector
        || current.sequence !== expectedSequence || task.sequence !== expectedSequence + 1) return false;
      state.mentionTasks.set(task.id, copy(task));
      return true;
    },
    async trashFlowFile() {},
    async adoptFlow(workspace, id) {
      const flow = await store.flow(workspace, id);
      if (!flow) throw new Error("Missing W7 flow.");
      const { steps, starter, ...document } = flow;
      await store.putDocumentFlow({ ...document, activeRevision: flow.createdAt, enabledBy: flow.owner, starterEvent: starter.event });
      await store.putRevision({ flow: id, workspace, revision: flow.createdAt, savedAt: flow.createdAt, verified: flow.enabled, by: flow.owner,
        definition: { document: { dsl: "1.0.0", namespace: "workspace", name: "workflow", title: flow.name, version: "1.0.0" },
          schedule: { on: { one: { with: { type: starter.event, data: starter.where ?? {} } } } },
          do: steps.map((step, index) => ({ [`step${index + 1}`]: { call: `${step.capability}:1@default`, with: step.input } })) } });
      state.adopted.add(id);
    },
    async isFileBacked(workspace, id) { return state.adopted.has(id) && state.flows.get(id)?.workspace === workspace; },
    async flows(workspace) {
      const flows = await Promise.all([...state.flows.keys()].map((id) => store.flow(workspace, id)));
      return flows.filter((flow): flow is Flow => !!flow).sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
    },
    async flow(workspace, id) {
      const flow = state.flows.get(id);
      if (flow?.workspace !== workspace) return undefined;
      if (!state.adopted.has(id)) return copy(flow);
      const current = state.documents.get(id);
      return current && copy({ ...flow, name: current.name, enabled: current.enabled });
    },
    async starting(workspace, event) { return (await store.flows(workspace)).filter((flow) => flow.enabled && !state.adopted.has(flow.id) && flow.starter.event === event); },
    async putFlow(flow) { state.flows.set(flow.id, copy(flow)); },
    async removeFlow(workspace, id) { if (state.flows.get(id)?.workspace === workspace) state.flows.delete(id); },
    async addRun(run) {
      if (state.runs.some((entry) => entry.flow === run.flow && entry.event === run.event)) return false;
      state.runs.push(copy(run));
      return true;
    },
    async ranInChain(flow, correlationId, event) { return state.runs.some((run) => run.flow === flow && run.correlationId === correlationId && run.event !== event && !run.suppressed); },
    async runsSince(flow, since) { return state.runs.filter((run) => run.flow === flow && run.at >= since && !run.suppressed).length; },
    async runs(workspace, { flow, limit }) {
      return state.runs.filter((run) => run.workspace === workspace && (!flow || run.flow === flow)).sort(newestFirst).slice(0, limit).map(copy);
    },

    async documentFlows(workspace) {
      return [...state.documents.values()].filter((flow) => flow.workspace === workspace).sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)).map(copy);
    },
    async documentFlow(workspace, id) { const found = state.documents.get(id); return found?.workspace === workspace ? copy(found) : undefined; },
    async startingDocuments(workspace, event) { return (await store.documentFlows(workspace)).filter((flow) => flow.enabled && flow.starterEvent === event); },
    async scheduledDocuments() { return [...state.documents.values()].filter((flow) => flow.enabled && flow.schedule).sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)).map(copy); },
    async putDocumentFlow(flow) { state.documents.set(flow.id, copy(flow)); },
    async removeDocumentFlow(workspace, id) { if (state.documents.get(id)?.workspace === workspace) state.documents.delete(id); },
    async putRevision(revision) {
      state.revisions = state.revisions.filter((entry) => !(entry.flow === revision.flow && entry.revision === revision.revision));
      state.revisions.push(copy(revision));
    },
    async revision(workspace, flow, revision) {
      const found = state.revisions.find((entry) => entry.workspace === workspace && entry.flow === flow && entry.revision === revision);
      return found && copy(found);
    },
    async revisions(workspace, flow) {
      return state.revisions.filter((entry) => entry.workspace === workspace && entry.flow === flow).sort((left, right) => right.revision - left.revision).map(copy);
    },
    async addDocumentRun(run) {
      if (state.documentRuns.has(run.id)) return false;
      if (run.event && [...state.documentRuns.values()].some((entry) => entry.flow === run.flow && entry.event === run.event)) return false;
      state.documentRuns.set(run.id, copy(run));
      return true;
    },
    async putDocumentRun(run) { state.documentRuns.set(run.id, copy(run)); },
    async documentRun(workspace, id) { const found = state.documentRuns.get(id); return found?.workspace === workspace ? copy(found) : undefined; },
    async documentRuns(workspace, { flow, flows, state: wanted, after, before, actor, limit }) {
      return [...state.documentRuns.values()].filter((run) => run.workspace === workspace && (!flow || run.flow === flow) && (!flows || flows.includes(run.flow))
        && (!wanted || run.state === wanted) && (after === undefined || run.at > after) && (before === undefined || run.at < before) && (!actor || run.actor.id === actor))
        .sort(newestFirst).slice(0, limit).map(copy);
    },
    async documentRanInChain(flow, correlationId, event) {
      return [...state.documentRuns.values()].some((run) => run.flow === flow && run.correlationId === correlationId && run.event !== undefined && run.event !== event && run.state !== "suppressed");
    },
    async documentRunsSince(flow, since) {
      return [...state.documentRuns.values()].filter((run) => run.flow === flow && run.mode === "live" && run.at >= since && run.state !== "suppressed").length;
    },
    async putStep(step) {
      const index = state.steps.findIndex((entry) => entry.run === step.run && entry.key === step.key);
      if (index >= 0) state.steps[index] = copy(step); else state.steps.push(copy(step));
    },
    async putSteps(steps) { for (const step of steps) await store.putStep(step); },
    async steps(run) { return state.steps.filter((entry) => entry.run === run).sort((left, right) => left.position - right.position).map(copy); },

    async connections(workspace) {
      return [...state.connections.values()].filter((entry) => entry.workspace === workspace).sort((left, right) => binary(left.name, right.name) || binary(left.id, right.id)).map(copy);
    },
    async connection(workspace, id) { const found = state.connections.get(id); return found?.workspace === workspace ? copy(found) : undefined; },
    async putConnection(connection) { state.connections.set(connection.id, copy(connection)); },
    async removeConnection(workspace, id) {
      if (state.connections.get(id)?.workspace !== workspace) return;
      state.connections.delete(id);
      for (const approval of [...state.approvals.values()]) if (approval.workspace === workspace && approval.connection === id) state.approvals.delete(approval.id);
    },
    async approvals(workspace, filter = {}) {
      return [...state.approvals.values()].filter((entry) => entry.workspace === workspace && (!filter.state || entry.state === filter.state)
        && (!filter.connection || entry.connection === filter.connection) && (!filter.flow || entry.flow === filter.flow))
        .sort((left, right) => right.requestedAt - left.requestedAt || right.id.localeCompare(left.id)).map(copy);
    },
    async approval(workspace, id) { const found = state.approvals.get(id); return found?.workspace === workspace ? copy(found) : undefined; },
    async approvalFor(workspace, connection, flow, scope) {
      const found = [...state.approvals.values()].find((entry) => entry.workspace === workspace && entry.connection === connection && entry.flow === flow && entry.scope === scope);
      return found && copy(found);
    },
    async addApproval(approval) {
      if (await store.approvalFor(approval.workspace, approval.connection, approval.flow, approval.scope)) return false;
      state.approvals.set(approval.id, copy(approval));
      return true;
    },
    async putApproval(approval) { state.approvals.set(approval.id, copy(approval)); },
    async callbackByToken(tokenHash) { const found = [...state.callbacks.values()].find((entry) => entry.tokenHash === tokenHash); return found && copy(found); },
    async callbackOf(run, step) { const found = [...state.callbacks.values()].find((entry) => entry.run === run && entry.step === step); return found && copy(found); },
    async putCallback(wait) { state.callbacks.set(wait.id, copy(wait)); },
    async settleCallback(id, to, at, body) {
      const found = state.callbacks.get(id);
      if (!found || found.state !== "pending") return false;
      state.callbacks.set(id, { ...found, state: to, settledAt: at, ...(body !== undefined ? { body: copy(body) } : {}) });
      return true;
    },
    async addWait(wait) {
      if ([...state.waits.values()].some((entry) => entry.run === wait.run && entry.step === wait.step)) return false;
      state.waits.set(wait.id, copy(wait));
      return true;
    },
    async waitOf(run, step) { const found = [...state.waits.values()].find((entry) => entry.run === run && entry.step === step); return found && copy(found); },
    async wait(workspace, id) { const found = state.waits.get(id); return found?.workspace === workspace ? copy(found) : undefined; },
    async waits(workspace, { reviewer, kind, state: wanted, eventType, run, flow, before, limit }) {
      return [...state.waits.values()]
        .filter(entry => reviewer === undefined || entry.announcement || entry.approvers?.some(person => person.id === reviewer))
        .filter((entry) => entry.workspace === workspace && (!kind || entry.kind === kind) && (!wanted || entry.state === wanted) && (!eventType || entry.eventType === eventType) && (!run || entry.run === run) && (!flow || entry.flow === flow) && (!before || entry.createdAt < before.at || (entry.createdAt === before.at && entry.id < before.id)))
        .sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id)).slice(0, limit).map(entry => {
          if (reviewer === undefined) return copy(entry);
          const run = state.documentRuns.get(entry.run);
          const flow = state.documents.get(entry.flow);
          return { ...copy(entry), inbox: {
            waiting: run?.workspace === workspace && run.state === "waiting",
            ...(flow?.workspace === workspace ? { name: flow.name } : {}),
          } };
        });
    },
    async settleWait(id, to, at, body, by) {
      const found = state.waits.get(id);
      if (!found || found.state !== "pending") return false;
      state.waits.set(id, { ...found, state: to, settledAt: at, ...(body !== undefined ? { body: copy(body) } : {}), ...(by ? { settledBy: copy(by) } : {}) });
      return true;
    },
    async cancelRequestWaits(workspace, run, at) {
      for (const [id, wait] of state.waits) {
        if (wait.workspace === workspace && wait.run === run && wait.kind === "request" && wait.state === "pending") {
          state.waits.set(id, { ...wait, state: "cancelled", settledAt: at });
        }
      }
    },

    async tableWatch(workspace, flow) { const found = state.watches.get(`${workspace}:${flow}`); return found && copy(found); },
    async tableWatches(workspace, file) {
      return [...state.watches.values()].filter((watch) => watch.workspace === workspace && watch.file === file).sort((left, right) => left.armedAt - right.armedAt || left.flow.localeCompare(right.flow)).map(copy);
    },
    async putTableWatch(watch) { state.watches.set(`${watch.workspace}:${watch.flow}`, copy(watch)); },
    async advanceTableWatch(workspace, flow, version, change) {
      const found = state.watches.get(`${workspace}:${flow}`);
      if (!found || found.version !== version) return false;
      state.watches.set(`${workspace}:${flow}`, { ...found, ...change, version: version + 1 });
      return true;
    },
    async removeTableWatch(workspace, flow) { state.watches.delete(`${workspace}:${flow}`); },
    async agentWatch(workspace, flow) { const found = state.agentWatches.get(`${workspace}:${flow}`); return found && copy(found); },
    async agentWatches(workspace) {
      return [...state.agentWatches.values()].filter((watch) => watch.workspace === workspace && watch.armed).sort((left, right) => left.flow.localeCompare(right.flow)).map(copy);
    },
    async putAgentWatch(watch, expectedVersion) {
      const key = `${watch.workspace}:${watch.flow}`;
      if (expectedVersion !== undefined && state.agentWatches.get(key)?.version !== expectedVersion) return false;
      state.agentWatches.set(key, copy(watch));
      return true;
    },
    async removeAgentWatch(workspace, flow) { state.agentWatches.delete(`${workspace}:${flow}`); },
    async connectors(workspace) {
      return [...state.connectors.values()].filter((entry) => entry.workspace === workspace).sort((left, right) => binary(left.name, right.name) || binary(left.id, right.id)).map(copy);
    },
    async connector(workspace, id) { const found = state.connectors.get(`${workspace}:${id}`); return found && copy(found); },
    async putConnector(connector, expectedVersion) {
      const key = `${connector.workspace}:${connector.id}`;
      const current = state.connectors.get(key);
      if (expectedVersion === undefined ? current !== undefined : current?.version !== expectedVersion) return false;
      state.connectors.set(key, copy(connector));
      return true;
    },
    async removeConnector(workspace, id) {
      state.connectors.delete(`${workspace}:${id}`);
      for (const [key, link] of state.links) if (link.workspace === workspace && link.connector === id) state.links.delete(key);
    },
    async connectorLinks(workspace, filter = {}) {
      return [...state.links.values()].filter((link) => link.workspace === workspace && (!filter.connector || link.connector === filter.connector) && (!filter.person || link.person?.id === filter.person))
        .sort((left, right) => left.changedAt - right.changedAt || binary(left.id, right.id)).map(copy);
    },
    async connectorLink(workspace, id) { const found = state.links.get(`${workspace}:${id}`); return found && copy(found); },
    async connectorLinkBySignIn(stateHash) { const found = [...state.links.values()].find((link) => link.pending?.stateHash === stateHash); return found && copy(found); },
    async putConnectorLink(link, expectedVersion) {
      const key = `${link.workspace}:${link.id}`;
      const current = state.links.get(key);
      if (expectedVersion === undefined) {
        if (current) return false;
        if (link.person && [...state.links.values()].some((other) => other.workspace === link.workspace && other.connector === link.connector && other.person?.id === link.person!.id)) return false;
      } else if (current?.version !== expectedVersion) return false;
      state.links.set(key, copy(link));
      return true;
    },
    async removeConnectorLink(workspace, id) { state.links.delete(`${workspace}:${id}`); },
    async recordConnectionUsage(workspace, connectionId, departmentId, month, at) {
      const key = `${workspace}:${connectionId}:${departmentId}:${month}`;
      const existing = state.connectionUsage.get(key);
      const next: ConnectionUsageRow = existing
        ? { ...existing, callCount: existing.callCount + 1, updatedAt: at }
        : { workspace, connectionId, departmentId, month, callCount: 1, updatedAt: at };
      state.connectionUsage.set(key, next);
      return await store.connectionMonthlyCalls(workspace, connectionId, month);
    },
    async claimConnectionUsage(workspace, connectionId, departmentId, month, limit, at) {
      let used = 0;
      for (const row of state.connectionUsage.values()) {
        if (row.workspace === workspace && row.connectionId === connectionId && row.month === month) used += row.callCount;
      }
      if (limit !== undefined && limit > 0 && used >= limit) {
        return { allowed: false, used };
      }
      const key = `${workspace}:${connectionId}:${departmentId}:${month}`;
      const existing = state.connectionUsage.get(key);
      const next: ConnectionUsageRow = existing
        ? { ...existing, callCount: existing.callCount + 1, updatedAt: at }
        : { workspace, connectionId, departmentId, month, callCount: 1, updatedAt: at };
      state.connectionUsage.set(key, next);
      return { allowed: true, used: used + 1 };
    },
    async connectionMonthlyCalls(workspace, connectionId, month) {
      let total = 0;
      for (const row of state.connectionUsage.values()) {
        if (row.workspace === workspace && row.connectionId === connectionId && row.month === month) total += row.callCount;
      }
      return total;
    },
    async connectionUsage(workspace, filter) {
      return [...state.connectionUsage.values()]
        .filter((row) => row.workspace === workspace && row.month === filter.month && (!filter.connectionId || row.connectionId === filter.connectionId))
        .sort((left, right) => binary(left.connectionId, right.connectionId) || binary(left.departmentId, right.departmentId))
        .map(copy);
    },

    async dataConnections(workspace, filter = {}) {
      return [...state.dataConnections.values()]
        .filter((entry) => entry.workspace === workspace
          && (!filter.layer || entry.layer === filter.layer)
          && (!filter.ownerUserId || entry.ownerUserId === filter.ownerUserId)
          && (!filter.departmentId || entry.departmentId === filter.departmentId))
        .sort((left, right) => binary(left.name, right.name) || binary(left.id, right.id))
        .map(copy);
    },
    async dataConnection(workspace, id) {
      const found = state.dataConnections.get(`${workspace}:${id}`);
      return found && copy(found);
    },
    async putDataConnection(connection, expectedVersion) {
      const key = `${connection.workspace}:${connection.id}`;
      const current = state.dataConnections.get(key);
      if (expectedVersion !== undefined && current?.version !== expectedVersion) return false;
      state.dataConnections.set(key, copy(connection));
      return true;
    },
    async recordDataConnectionUsage(workspace, id, at) {
      const key = `${workspace}:${id}`;
      const current = state.dataConnections.get(key);
      if (!current) return;
      state.dataConnections.set(key, { ...current, lastUsedAt: at, runCount: current.runCount + 1 });
    },
    async removeDataConnection(workspace, id) {
      const removed = state.dataConnections.delete(`${workspace}:${id}`);
      if (removed) {
        const nodeIds = [...state.dataNodes.values()].filter((n) => n.workspace === workspace && n.connectionId === id).map((n) => n.id);
        for (const nodeId of nodeIds) await store.removeDataNode(workspace, nodeId);
      }
      return removed;
    },
    async dataNodes(workspace, filter = {}) {
      return [...state.dataNodes.values()]
        .filter((entry) => entry.workspace === workspace
          && (!filter.connectionId || entry.connectionId === filter.connectionId)
          && (!filter.layer || entry.layer === filter.layer)
          && (!filter.departmentId || entry.departmentId === filter.departmentId))
        .sort((left, right) => binary(left.name, right.name) || binary(left.id, right.id))
        .map(copy);
    },
    async dataNode(workspace, id) {
      const found = state.dataNodes.get(`${workspace}:${id}`);
      return found && copy(found);
    },
    async putDataNode(node) {
      state.dataNodes.set(`${node.workspace}:${node.id}`, copy(node));
    },
    async removeDataNode(workspace, id) {
      const removed = state.dataNodes.delete(`${workspace}:${id}`);
      if (removed) {
        for (const [key, version] of state.dataNodeVersions) {
          if (version.workspace === workspace && version.nodeId === id) state.dataNodeVersions.delete(key);
        }
        for (const [key, grant] of state.dataNodeGrants) {
          if (grant.workspace === workspace && grant.nodeId === id) state.dataNodeGrants.delete(key);
        }
      }
      return removed;
    },
    async dataNodeVersions(workspace, nodeId) {
      return [...state.dataNodeVersions.values()]
        .filter((entry) => entry.workspace === workspace && entry.nodeId === nodeId)
        .sort((left, right) => left.version - right.version)
        .map(copy);
    },
    async dataNodeVersion(workspace, nodeId, version) {
      const found = state.dataNodeVersions.get(`${workspace}:${nodeId}:${version}`);
      return found && copy(found);
    },
    async putDataNodeVersion(record) {
      state.dataNodeVersions.set(`${record.workspace}:${record.nodeId}:${record.version}`, copy(record));
    },
    async dataNodeGrants(workspace, filter = {}) {
      return [...state.dataNodeGrants.values()]
        .filter((entry) => entry.workspace === workspace
          && (!filter.nodeId || entry.nodeId === filter.nodeId)
          && (!filter.subjectKind || entry.subjectKind === filter.subjectKind)
          && (!filter.subjectId || entry.subjectId === filter.subjectId))
        .sort((left, right) => left.grantedAt - right.grantedAt || binary(left.id, right.id))
        .map(copy);
    },
    async dataNodeGrant(workspace, id) {
      const found = state.dataNodeGrants.get(`${workspace}:${id}`);
      return found && copy(found);
    },
    async putDataNodeGrant(grant) {
      state.dataNodeGrants.set(`${grant.workspace}:${grant.id}`, copy(grant));
    },
    async revokeDataNodeGrantCascade(workspace, grantId) {
      if (!state.dataNodeGrants.has(`${workspace}:${grantId}`)) return [];
      const toRemove = new Set<string>([grantId]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const entry of state.dataNodeGrants.values()) {
          if (entry.workspace === workspace && entry.parentGrantId && toRemove.has(entry.parentGrantId) && !toRemove.has(entry.id)) {
            toRemove.add(entry.id);
            changed = true;
          }
        }
      }
      const revoked = [...toRemove].sort(binary);
      for (const id of revoked) state.dataNodeGrants.delete(`${workspace}:${id}`);
      return revoked;
    },
    async dataSyncSchemas(workspace, flowId) {
      return [...state.dataSyncSchemas.values()]
        .filter((entry) => entry.workspace === workspace && entry.flowId === flowId)
        .sort((left, right) => binary(left.stepKey, right.stepKey))
        .map(copy);
    },
    async dataSyncSchema(workspace, flowId, stepKey) {
      const found = state.dataSyncSchemas.get(`${workspace}:${flowId}:${stepKey}`);
      return found && copy(found);
    },
    async putDataSyncSchema(record) {
      state.dataSyncSchemas.set(`${record.workspace}:${record.flowId}:${record.stepKey}`, copy(record));
    },
    async fileSyncFreshness(workspace, fileId) {
      const found = state.fileSyncFreshness.get(`${workspace}:${fileId}`);
      return found && copy(found);
    },
    async putFileSyncFreshness(record) {
      state.fileSyncFreshness.set(`${record.workspace}:${record.fileId}`, copy(record));
    },
    async pruneExpiredRunDetails(workspace, cutoffAt) {
      const finished = new Set(["done", "failed", "cancelled", "suppressed"]);
      const expiredRuns = new Set<string>();
      for (const run of state.documentRuns.values()) {
        if (run.workspace === workspace && finished.has(run.state) && run.at < cutoffAt) expiredRuns.add(run.id);
      }
      let pruned = 0;
      state.steps = state.steps.map((step) => {
        if (expiredRuns.has(step.run) && (step.input !== undefined || step.output !== undefined)) {
          pruned += 1;
          const { input: _input, output: _output, ...rest } = step;
          return rest;
        }
        return step;
      });
      return pruned;
    },
    async workspacesWithDocumentRuns() {
      return [...new Set([...state.documentRuns.values()].map((run) => run.workspace))];
    },

    async incomingWebhooks(workspace, filter = {}) {
      return [...state.incomingWebhooks.values()]
        .filter((entry) => entry.workspace === workspace && (!filter.flowId || entry.flowId === filter.flowId))
        .sort((left, right) => left.createdAt - right.createdAt || binary(left.id, right.id))
        .map(copy);
    },
    async incomingWebhook(workspace, id) {
      const found = state.incomingWebhooks.get(`${workspace}:${id}`);
      return found && copy(found);
    },
    async incomingWebhookByTokenHash(tokenHash) {
      const found = [...state.incomingWebhooks.values()].find((entry) => entry.tokenHash === tokenHash);
      return found && copy(found);
    },
    async putIncomingWebhook(webhook) {
      state.incomingWebhooks.set(`${webhook.workspace}:${webhook.id}`, copy(webhook));
    },
    async recordIncomingWebhookTriggered(workspace, id, at) {
      const found = state.incomingWebhooks.get(`${workspace}:${id}`);
      if (found) found.lastTriggeredAt = at;
    },
    async removeIncomingWebhook(workspace, id) {
      const removed = state.incomingWebhooks.delete(`${workspace}:${id}`);
      if (removed) {
        for (const [key, replay] of state.incomingWebhookReplays) {
          if (replay.workspace === workspace && replay.webhookId === id) state.incomingWebhookReplays.delete(key);
        }
      }
      return removed;
    },
    async removeIncomingWebhooksForFlow(workspace, flowId) {
      const removed: StoredIncomingWebhook[] = [];
      for (const [key, entry] of state.incomingWebhooks) {
        if (entry.workspace === workspace && entry.flowId === flowId) {
          removed.push(copy(entry));
          state.incomingWebhooks.delete(key);
          for (const [rKey, replay] of state.incomingWebhookReplays) {
            if (replay.workspace === workspace && replay.webhookId === entry.id) state.incomingWebhookReplays.delete(rKey);
          }
        }
      }
      return removed;
    },
    async claimIncomingWebhookReplay(workspace, webhookId, replayId, receivedAt, expiresAt) {
      const key = `${workspace}:${webhookId}:${replayId}`;
      const existing = state.incomingWebhookReplays.get(key);
      if (existing && existing.expiresAt > receivedAt) return false;
      state.incomingWebhookReplays.set(key, { workspace, webhookId, replayId, receivedAt, expiresAt });
      return true;
    },
    async pruneIncomingWebhookReplays(cutoffAt) {
      let pruned = 0;
      for (const [key, replay] of state.incomingWebhookReplays) {
        if (replay.expiresAt <= cutoffAt) {
          state.incomingWebhookReplays.delete(key);
          pruned += 1;
        }
      }
      return pruned;
    },

    async atomically<T>(first: string | ((store: AutomationRepository) => Promise<T>), second?: (store: AutomationRepository) => Promise<T>) {
      const change = typeof first === "string" ? second! : first;
      if (inside.getStore()) return change(store);
      const work = turn.then(() => inside.run(true, async () => {
        const before = structuredClone(state);
        try { return await change(store); }
        catch (error) { state = before; throw error; }
      }));
      turn = work.catch(() => undefined);
      return work;
    },
  };
  return store;
}
