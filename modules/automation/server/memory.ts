import type { AutomationRepository, Flow, FlowRun } from "./repository.ts";

/* Flows and runs in memory: the repository's second implementation, for tests. */
export function memoryAutomation(): AutomationRepository {
  let state = { flows: new Map<string, Flow>(), runs: [] as FlowRun[] };
  const copy = <T>(value: T): T => structuredClone(value);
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
      return state.runs.filter((run) => run.workspace === workspace && (!flow || run.flow === flow)).sort((left, right) => right.at - left.at || right.id.localeCompare(left.id)).slice(0, limit).map(copy);
    },
    async atomically(change) {
      const before = structuredClone(state);
      try { return await change(store); } catch (error) { state = before; throw error; }
    },
  };
  return store;
}
