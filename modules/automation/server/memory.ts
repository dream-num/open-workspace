import type { AutomationRepository, DocumentFlow, DocumentRun, Flow, FlowRevisionRecord, FlowRun, StepRecord } from "./repository.ts";

/* Flows and runs in memory: the repository's second implementation, for tests. */
export function memoryAutomation(): AutomationRepository {
  let state = {
    flows: new Map<string, Flow>(), runs: [] as FlowRun[],
    documents: new Map<string, DocumentFlow>(), revisions: [] as FlowRevisionRecord[], documentRuns: new Map<string, DocumentRun>(), steps: [] as StepRecord[],
  };
  const copy = <T>(value: T): T => structuredClone(value);
  const newestFirst = (left: { at: number; id: string }, right: { at: number; id: string }) => right.at - left.at || right.id.localeCompare(left.id);
  const store: AutomationRepository = {
    async flows(workspace) { return [...state.flows.values()].filter((flow) => flow.workspace === workspace).sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)).map(copy); },
    async flow(workspace, id) { const found = state.flows.get(id); return found?.workspace === workspace ? copy(found) : undefined; },
    async starting(workspace, event) { return (await store.flows(workspace)).filter((flow) => flow.enabled && flow.starter.event === event); },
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
    async steps(run) { return state.steps.filter((entry) => entry.run === run).sort((left, right) => left.position - right.position).map(copy); },

    async atomically(change) {
      const before = structuredClone(state);
      try { return await change(store); } catch (error) { state = before; throw error; }
    },
  };
  return store;
}
