import { checkedAudioSeconds, linePoolMeters, modelsWithBudgets } from "./repository.ts";
import type { FeatureArrival, FeatureSetting, KindDefault, ModelBudgetReservation, ModelConnection, ModelEntry, ModelRoleBinding, ModelsRepository, ModelStore, UsageRecord, UseSetting, UseUsageSummary } from "./repository.ts";

/*
 * Connections, models, uses and usage in memory: the repository's second implementation, for tests. `pending` stands
 * for the organizations a database's migration found when features were introduced; `pendingRoleMoves` for migration 652.
 */
export function memoryModels(options: { pending?: string[]; pendingRoleMoves?: string[] } = {}): ModelsRepository {
  let state = {
    connections: new Map<string, ModelConnection>(), models: [] as ModelEntry[], defaults: new Map<string, KindDefault>(),
    roles: new Map<string, ModelRoleBinding>(), pendingRoleMoves: new Set(options.pendingRoleMoves ?? []),
    uses: new Map<string, UseSetting>(), usage: [] as UsageRecord[], features: new Map<string, FeatureSetting>(),
    arrivals: new Map<string, FeatureArrival>(), pending: new Set(options.pending ?? []),
    holds: new Map<string, ModelBudgetReservation>(), receipts: new Map<string, string>(),
  };
  const copy = <T>(value: T): T => structuredClone(value);
  const byId = (left: { id: string; createdAt: number }, right: { id: string; createdAt: number }) => left.createdAt - right.createdAt || left.id.localeCompare(right.id);
  const store: ModelStore = {
    async hold(_period, id) { const found = state.holds.get(id); return found && copy(found); },
    async putHold(hold) { state.holds.set(hold.id, copy(hold)); },
    async removeHold(_period, id) { state.holds.delete(id); },
    async receipt(_period, id) {
      const usage = state.receipts.get(id);
      const found = state.usage.find(entry => entry.id === usage);
      return found && copy(found);
    },
    async charge(id, usage) {
      await store.addUsage(usage);
      state.receipts.set(id, usage.id);
    },
    async totals(hold) {
      const totals = { organization: 0, person: 0, line: 0, place: 0, replay: 0 };
      const pool = linePoolMeters(hold.meter);
      const count = (actor: string, meter: UsageRecord["meter"], amount: number, place?: UsageRecord["place"]) => {
        if (meter === "replay") {
          totals.replay += amount;
          return;
        }
        totals.organization += amount;
        if (actor === hold.actor) {
          totals.person += amount;
          if (pool.includes(meter)) totals.line += amount;
        }
        if (hold.place && place && place.type === hold.place.type && place.id === hold.place.id) totals.place += amount;
      };
      const end = new Date(hold.month);
      end.setUTCMonth(end.getUTCMonth() + 1);
      for (const row of state.usage) {
        if (row.workspace === hold.workspace && row.at >= hold.month && row.at < end.getTime()) count(row.actor.id, row.meter, row.costMicros ?? 0, row.place);
      }
      for (const row of state.holds.values()) {
        if (row.workspace === hold.workspace && row.month === hold.month && row.expiresAt > hold.at) count(row.actor, row.meter, row.estimateMicros, row.place);
      }
      return totals;
    },
    async connections() { return [...state.connections.values()].sort(byId).map(copy); },
    async connection(id) { const found = state.connections.get(id); return found && copy(found); },
    async putConnection(connection) { state.connections.set(connection.id, copy(connection)); },
    async removeConnection(id) {
      state.connections.delete(id);
      state.models = state.models.filter((model) => model.connection !== id);
      for (const [kind, entry] of state.defaults) if (entry.model.connection === id) state.defaults.delete(kind);
      for (const [key, binding] of state.roles) {
        if (binding.model?.connection !== id && binding.fallback?.connection !== id) continue;
        const next = { ...binding };
        if (next.model?.connection === id) delete next.model;
        if (next.fallback?.connection === id) delete next.fallback;
        if (!next.model && !next.fallback) state.roles.delete(key);
        else state.roles.set(key, next);
      }
    },
    async models(connection) {
      return state.models.filter((model) => !connection || model.connection === connection)
        .sort((left, right) => left.connection.localeCompare(right.connection) || left.model.localeCompare(right.model)).map(copy);
    },
    async resting(ref) { return state.models.find(entry => entry.connection === ref.connection && entry.model === ref.model)?.restingUntil; },
    async rest(ref, until) {
      const entry = state.models.find(entry => entry.connection === ref.connection && entry.model === ref.model);
      if (entry) entry.restingUntil = Math.max(entry.restingUntil ?? 0, until);
    },
    async putModel(model) {
      const until = await store.resting(model);
      state.models = [...state.models.filter((entry) => entry.connection !== model.connection || entry.model !== model.model), { ...copy(model), ...(until !== undefined && { restingUntil: until }) }];
    },
    async removeModel(connection, model) {
      state.models = state.models.filter((entry) => entry.connection !== connection || entry.model !== model);
      for (const [kind, entry] of state.defaults) if (entry.model.connection === connection && entry.model.model === model) state.defaults.delete(kind);
      for (const [key, binding] of state.roles) {
        const matchesPrimary = binding.model?.connection === connection && binding.model.model === model;
        const matchesFallback = binding.fallback?.connection === connection && binding.fallback.model === model;
        if (!matchesPrimary && !matchesFallback) continue;
        const next = { ...binding };
        if (matchesPrimary) delete next.model;
        if (matchesFallback) delete next.fallback;
        if (!next.model && !next.fallback) state.roles.delete(key);
        else state.roles.set(key, next);
      }
    },
    async defaults() { return [...state.defaults.values()].sort((left, right) => left.kind.localeCompare(right.kind)).map(copy); },
    async putDefault(entry) { state.defaults.set(entry.kind, copy(entry)); },
    async removeDefault(kind) { state.defaults.delete(kind); },
    async roles(workspace) {
      return [...state.roles.values()].filter((entry) => entry.workspace === workspace)
        .sort((left, right) => left.role.localeCompare(right.role)).map(copy);
    },
    async role(workspace, role) { const found = state.roles.get(`${workspace}\u0000${role}`); return found && copy(found); },
    async putRole(binding) { state.roles.set(`${binding.workspace}\u0000${binding.role}`, copy(binding)); },
    async removeRole(workspace, role) { state.roles.delete(`${workspace}\u0000${role}`); },
    async pendingRoleMoves() { return [...state.pendingRoleMoves].sort(); },
    async roleMoved(workspace) { state.pendingRoleMoves.delete(workspace); },
    async uses(workspace) { return [...state.uses.values()].filter((use) => use.workspace === workspace).sort((left, right) => left.use.localeCompare(right.use)).map(copy); },
    async use(workspace, use) { const found = state.uses.get(`${workspace}\u0000${use}`); return found && copy(found); },
    async putUse(setting) {
      const normalized: UseSetting = {
        workspace: setting.workspace,
        use: setting.use,
        enabled: setting.enabled,
        ...(setting.followsRole ? { followsRole: true } : {}),
        ...(setting.model ? { model: copy(setting.model) } : {}),
        fallbacks: copy(setting.fallbacks),
        ...(setting.overrideReason !== undefined ? { overrideReason: setting.overrideReason } : {}),
        ...(setting.overrideBy !== undefined ? { overrideBy: setting.overrideBy } : {}),
        ...(setting.overrideAt !== undefined ? { overrideAt: setting.overrideAt } : {}),
        ...(setting.reasoningEffort !== undefined ? { reasoningEffort: setting.reasoningEffort } : {}),
        version: setting.version,
        changedAt: setting.changedAt,
        changedBy: setting.changedBy,
      };
      state.uses.set(`${setting.workspace}\u0000${setting.use}`, normalized);
    },
    async addUsage(record) {
      checkedAudioSeconds(record.audioSeconds);
      if (state.usage.some(entry => entry.id === record.id)) throw new Error("Model usage already exists.");
      state.usage.push(copy(record));
    },
    async usage(workspace, { use, outcome, meter, placeType, placeId, before, limit }) {
      return state.usage
        .filter((record) => record.workspace === workspace && (!use || record.use === use) && (!outcome || record.outcome === outcome) && (!meter || record.meter === meter)
          && (!placeType || record.place?.type === placeType) && (!placeId || record.place?.id === placeId))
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
    async calls(workspace, since) {
      const counts: Record<string, number> = {};
      for (const record of state.usage) if (record.workspace === workspace && record.at >= since) counts[record.use] = (counts[record.use] ?? 0) + 1;
      return counts;
    },
    async usageSummaryByUse(workspace, since) {
      const summary: Record<string, UseUsageSummary> = {};
      for (const record of state.usage) {
        if (record.workspace !== workspace || record.at < since) continue;
        const entry = summary[record.use] ??= { calls: 0, costMicros: 0, inputTokens: 0, outputTokens: 0 };
        entry.calls += 1;
        entry.costMicros += record.costMicros ?? 0;
        entry.inputTokens += record.inputTokens ?? 0;
        entry.outputTokens += record.outputTokens ?? 0;
      }
      return summary;
    },
    async features(workspace) {
      return [...state.features.values()].filter((entry) => entry.workspace === workspace).sort((left, right) => left.feature.localeCompare(right.feature)).map(copy);
    },
    async feature(workspace, feature) { const found = state.features.get(`${workspace}\u0000${feature}`); return found && copy(found); },
    async putFeature(setting) { state.features.set(`${setting.workspace}\u0000${setting.feature}`, copy(setting)); },
    async arrivals() { return [...state.arrivals.values()].sort((left, right) => left.feature.localeCompare(right.feature)).map(copy); },
    async putArrival(arrival) { state.arrivals.set(arrival.feature, copy(arrival)); },
    async pendingMoves() { return [...state.pending].sort(); },
    async moved(workspace) { state.pending.delete(workspace); },
    async spent(workspace, since, actor, meter, place) {
      const meters = meter === undefined ? undefined : Array.isArray(meter) ? meter : [meter];
      return state.usage.filter((record) => record.workspace === workspace && record.at >= since
        && (actor === undefined || record.actor.id === actor)
        && (meters === undefined || meters.includes(record.meter))
        && (place === undefined || (record.place?.type === place.type && record.place?.id === place.id)))
        .reduce((sum, record) => sum + (record.costMicros ?? 0), 0);
    },
    async allowanceUsed(workspace, actor, allowance, periodStart, periodEnd, now) {
      let used = 0;
      for (const row of state.usage) {
        if (row.workspace === workspace && row.actor.id === actor && row.allowance === allowance && row.outcome === "done"
          && row.at >= periodStart && row.at < periodEnd) used += 1;
      }
      for (const row of state.holds.values()) {
        if (row.workspace === workspace && row.actor === actor && row.allowance === allowance
          && row.at >= periodStart && row.at < periodEnd && row.expiresAt > now) used += 1;
      }
      return used;
    },
    async spentByMeter(workspace, since) {
      const lines: Partial<Record<UsageRecord["meter"], number>> = {};
      for (const record of state.usage) {
        if (record.workspace === workspace && record.at >= since) lines[record.meter] = (lines[record.meter] ?? 0) + (record.costMicros ?? 0);
      }
      return lines;
    },
    atomically: (_parts, change) => change(store),
  };
  let turn = Promise.resolve();
  return modelsWithBudgets({
    ...store,
    atomically(_parts, change) {
      const result = turn.then(async () => {
        const before = structuredClone(state);
        try { return await change(store); } catch (error) { state = before; throw error; }
      });
      turn = result.then(() => {}, () => {});
      return result;
    },
  });
}
