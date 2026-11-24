import { checkedAudioSeconds } from "./repository.ts";
import type { KindDefault, ModelConnection, ModelEntry, ModelsRepository, UsageRecord, UseSetting } from "./repository.ts";

/* Connections, models, uses and usage in memory: the repository's second implementation, for tests. */
export function memoryModels(): ModelsRepository {
  let state = {
    connections: new Map<string, ModelConnection>(), models: [] as ModelEntry[], defaults: new Map<string, KindDefault>(),
    uses: new Map<string, UseSetting>(), usage: [] as UsageRecord[],
  };
  const copy = <T>(value: T): T => structuredClone(value);
  const byId = (left: { id: string; createdAt: number }, right: { id: string; createdAt: number }) => left.createdAt - right.createdAt || left.id.localeCompare(right.id);
  const store: ModelsRepository = {
    async connections() { return [...state.connections.values()].sort(byId).map(copy); },
    async connection(id) { const found = state.connections.get(id); return found && copy(found); },
    async putConnection(connection) { state.connections.set(connection.id, copy(connection)); },
    async removeConnection(id) {
      state.connections.delete(id);
      state.models = state.models.filter((model) => model.connection !== id);
      for (const [kind, entry] of state.defaults) if (entry.model.connection === id) state.defaults.delete(kind);
    },
    async models(connection) {
      return state.models.filter((model) => !connection || model.connection === connection)
        .sort((left, right) => left.connection.localeCompare(right.connection) || left.model.localeCompare(right.model)).map(copy);
    },
    async putModel(model) {
      state.models = [...state.models.filter((entry) => entry.connection !== model.connection || entry.model !== model.model), copy(model)];
    },
    async removeModel(connection, model) {
      state.models = state.models.filter((entry) => entry.connection !== connection || entry.model !== model);
      for (const [kind, entry] of state.defaults) if (entry.model.connection === connection && entry.model.model === model) state.defaults.delete(kind);
    },
    async defaults() { return [...state.defaults.values()].sort((left, right) => left.kind.localeCompare(right.kind)).map(copy); },
    async putDefault(entry) { state.defaults.set(entry.kind, copy(entry)); },
    async removeDefault(kind) { state.defaults.delete(kind); },
    async uses(workspace) { return [...state.uses.values()].filter((use) => use.workspace === workspace).sort((left, right) => left.use.localeCompare(right.use)).map(copy); },
    async use(workspace, use) { const found = state.uses.get(`${workspace}\u0000${use}`); return found && copy(found); },
    async putUse(setting) { state.uses.set(`${setting.workspace}\u0000${setting.use}`, copy(setting)); },
    async addUsage(record) { checkedAudioSeconds(record.audioSeconds); state.usage.push(copy(record)); },
    async usage(workspace, { use, outcome, before, limit }) {
      return state.usage
        .filter((record) => record.workspace === workspace && (!use || record.use === use) && (!outcome || record.outcome === outcome))
        .filter((record) => {
          if (before === undefined) return true;
          if (typeof before === "number") return record.at < before;
          return record.at < before.at || (record.at === before.at && record.id.localeCompare(before.id) < 0);
        })
        .sort((left, right) => right.at - left.at || right.id.localeCompare(left.id)).slice(0, limit).map(copy);
    },
    async audioSeconds(workspace, since) {
      return state.usage.filter((record) => record.workspace === workspace && record.at >= since).reduce((sum, record) => sum + (record.audioSeconds ?? 0), 0);
    },
    async spent(workspace, since, actor) {
      return state.usage.filter((record) => record.workspace === workspace && record.at >= since && (!actor || record.actor.id === actor))
        .reduce((sum, record) => sum + (record.costMicros ?? 0), 0);
    },
    async atomically(change) {
      const before = structuredClone(state);
      try { return await change(store); } catch (error) { state = before; throw error; }
    },
  };
  return store;
}
