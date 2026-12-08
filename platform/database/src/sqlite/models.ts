import { modelsWithBudgets, type ModelsRepository, type ModelStore } from "@open-workspace/models-server/repository";
import {
  allowanceUsedArguments, allowanceUsedSql, budgetColumns, budgetOfRow, budgetTotalsSql, budgetUsageColumns, budgetValues, totalsArguments, totalsOfRow, type BudgetRow, type TotalsRow,
  arrivalRow, arrivalValues, connectionRow, connectionValues, defaultRow, defaultValues, featureRow, featureValues, modelRow, modelValues, roleBindingRow, roleBindingValues, usageRow, usageSummaryOfRows, usageValues, useRow, useValues,
  type ArrivalRow, type ConnectionRow, type DefaultRow, type FeatureRow, type ModelRow, type RoleBindingRow, type UsageRow, type UseRow, type UseUsageSummaryRow,
} from "../schema/models.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteModels(database: SqliteDatabase): ModelsRepository {
  const sql = (text: string) => database.prepare(text);
  const connections = sql("SELECT * FROM models_connections ORDER BY created_at, id");
  const connection = sql("SELECT * FROM models_connections WHERE id = ?");
  // An update in place, never a replacement: replacing the row would take its models and defaults with it.
  const putConnection = sql(`INSERT INTO models_connections (id, name, preset, address, key_ref, region, private, limits, enabled, health, version, created_at, changed_at, changed_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET name = excluded.name, preset = excluded.preset, address = excluded.address, key_ref = excluded.key_ref, region = excluded.region,
      private = excluded.private, limits = excluded.limits, enabled = excluded.enabled, health = excluded.health, version = excluded.version,
      changed_at = excluded.changed_at, changed_by = excluded.changed_by`);
  const removeConnection = sql("DELETE FROM models_connections WHERE id = ?");
  const deleteEmptiedRolesByConn = sql(`DELETE FROM models_role_bindings
    WHERE (connection_id = ? AND (fallback_connection_id IS NULL OR fallback_connection_id = ?))
       OR (connection_id IS NULL AND fallback_connection_id = ?)`);
  const clearRolePrimaryByConn = sql("UPDATE models_role_bindings SET connection_id = NULL, model_id = NULL WHERE connection_id = ?");
  const clearRoleFallbackByConn = sql("UPDATE models_role_bindings SET fallback_connection_id = NULL, fallback_model_id = NULL WHERE fallback_connection_id = ?");
  const deleteEmptiedRolesByModel = sql(`DELETE FROM models_role_bindings
    WHERE (connection_id = ? AND model_id = ? AND (fallback_connection_id IS NULL OR (fallback_connection_id = ? AND fallback_model_id = ?)))
       OR (connection_id IS NULL AND fallback_connection_id = ? AND fallback_model_id = ?)`);
  const clearRolePrimaryByModel = sql("UPDATE models_role_bindings SET connection_id = NULL, model_id = NULL WHERE connection_id = ? AND model_id = ?");
  const clearRoleFallbackByModel = sql("UPDATE models_role_bindings SET fallback_connection_id = NULL, fallback_model_id = NULL WHERE fallback_connection_id = ? AND fallback_model_id = ?");
  const allModels = sql("SELECT * FROM models_models ORDER BY connection_id, model");
  const modelsOf = sql("SELECT * FROM models_models WHERE connection_id = ? ORDER BY model");
  const putModel = sql(`INSERT INTO models_models (connection_id, model, name, capabilities, corrected, context_length, price, enabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (connection_id, model) DO UPDATE SET name = excluded.name, capabilities = excluded.capabilities, corrected = excluded.corrected,
      context_length = excluded.context_length, price = excluded.price, enabled = excluded.enabled`);
  const rest = sql("UPDATE models_models SET retry_at = MAX(COALESCE(retry_at, 0), ?) WHERE connection_id = ? AND model = ?");
  const resting = sql("SELECT retry_at FROM models_models WHERE connection_id = ? AND model = ?");
  const removeModel = sql("DELETE FROM models_models WHERE connection_id = ? AND model = ?");
  const defaults = sql("SELECT * FROM models_defaults ORDER BY kind");
  const putDefault = sql(`INSERT INTO models_defaults (kind, connection_id, model, changed_at, changed_by) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (kind) DO UPDATE SET connection_id = excluded.connection_id, model = excluded.model, changed_at = excluded.changed_at, changed_by = excluded.changed_by`);
  const removeDefault = sql("DELETE FROM models_defaults WHERE kind = ?");
  const roles = sql("SELECT * FROM models_role_bindings WHERE workspace_id = ? ORDER BY role_kind");
  const role = sql("SELECT * FROM models_role_bindings WHERE workspace_id = ? AND role_kind = ?");
  const putRole = sql(`INSERT INTO models_role_bindings (workspace_id, role_kind, connection_id, model_id, fallback_connection_id, fallback_model_id, reasoning_effort, version, updated_by, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, role_kind) DO UPDATE SET connection_id = excluded.connection_id, model_id = excluded.model_id,
      fallback_connection_id = excluded.fallback_connection_id, fallback_model_id = excluded.fallback_model_id,
      reasoning_effort = excluded.reasoning_effort,
      version = excluded.version, updated_by = excluded.updated_by, updated_at = excluded.updated_at`);
  const removeRole = sql("DELETE FROM models_role_bindings WHERE workspace_id = ? AND role_kind = ?");
  const pendingRoleMoves = sql("SELECT workspace_id FROM models_role_moves ORDER BY workspace_id");
  const roleMoved = sql("DELETE FROM models_role_moves WHERE workspace_id = ?");
  const uses = sql("SELECT * FROM models_uses WHERE workspace_id = ? ORDER BY use_id");
  const use = sql("SELECT * FROM models_uses WHERE workspace_id = ? AND use_id = ?");
  const putUse = sql(`INSERT INTO models_uses (workspace_id, use_id, enabled, model, fallbacks, follows_role, override_reason, override_by, override_at, reasoning_effort, version, changed_at, changed_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, use_id) DO UPDATE SET enabled = excluded.enabled, model = excluded.model, fallbacks = excluded.fallbacks,
      follows_role = excluded.follows_role, override_reason = excluded.override_reason, override_by = excluded.override_by, override_at = excluded.override_at,
      reasoning_effort = excluded.reasoning_effort,
      version = excluded.version, changed_at = excluded.changed_at, changed_by = excluded.changed_by`);
  const addUsage = sql(`INSERT INTO models_usage (${budgetUsageColumns}) VALUES (${Array(23).fill("?").join(", ")})`);
  const charge = sql(`INSERT INTO models_usage (${budgetUsageColumns}, budget_reservation_id) VALUES (${Array(24).fill("?").join(", ")})`);
  const totals = sql(budgetTotalsSql("sqlite"));
  const allowanceUsed = sql(allowanceUsedSql("sqlite"));
  const holdById = sql("SELECT * FROM models_budget_reservations WHERE id = ?");
  const putHold = sql("INSERT INTO models_budget_reservations (" + budgetColumns + ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const receipt = sql("SELECT * FROM models_usage WHERE budget_reservation_id = ?");
  const removeHold = sql("DELETE FROM models_budget_reservations WHERE id = ?");
  const audioSeconds = sql("SELECT COALESCE(SUM(audio_seconds), 0) AS seconds FROM models_usage WHERE workspace_id = ? AND at >= ?");
  const calls = sql("SELECT use_id, COUNT(*) AS calls FROM models_usage WHERE workspace_id = ? AND at >= ? GROUP BY use_id");
  const usageSummaryByUse = sql(`SELECT use_id, COUNT(*) AS calls, COALESCE(SUM(cost_micros), 0) AS cost_micros,
    COALESCE(SUM(input_tokens), 0) AS input_tokens, COALESCE(SUM(output_tokens), 0) AS output_tokens
    FROM models_usage WHERE workspace_id = ? AND at >= ? GROUP BY use_id`);
  const features = sql("SELECT * FROM models_features WHERE workspace_id = ? ORDER BY feature_id");
  const feature = sql("SELECT * FROM models_features WHERE workspace_id = ? AND feature_id = ?");
  const putFeature = sql(`INSERT INTO models_features (workspace_id, feature_id, enabled, noticed, version, changed_at, changed_by) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, feature_id) DO UPDATE SET enabled = excluded.enabled, noticed = excluded.noticed, version = excluded.version,
      changed_at = excluded.changed_at, changed_by = excluded.changed_by`);
  const arrivals = sql("SELECT * FROM models_feature_arrivals ORDER BY feature_id");
  const putArrival = sql(`INSERT INTO models_feature_arrivals (feature_id, arrived_at, announced) VALUES (?, ?, ?)
    ON CONFLICT (feature_id) DO UPDATE SET arrived_at = excluded.arrived_at, announced = excluded.announced`);
  const pendingMoves = sql("SELECT workspace_id FROM models_feature_moves ORDER BY workspace_id");
  const moved = sql("DELETE FROM models_feature_moves WHERE workspace_id = ?");
  const spentByMeter = sql("SELECT meter, COALESCE(SUM(cost_micros), 0) AS micros FROM models_usage WHERE workspace_id = ? AND at >= ? GROUP BY meter");
  const store = repositoryOf<ModelStore>(database, {
    hold: (_period, id) => {
      const row = holdById.get(id) as BudgetRow | undefined;
      return row && budgetOfRow(row);
    },
    putHold: hold => void putHold.run(...budgetValues(hold)),
    totals: hold => totalsOfRow(totals.get(...totalsArguments(hold)) as TotalsRow),
    receipt: (_period, id) => {
      const row = receipt.get(id) as UsageRow | undefined;
      return row && usageRow(row);
    },
    charge: (id, usage) => void charge.run(...usageValues(usage), id),
    removeHold: (_period, id) => void removeHold.run(id),
    connections: () => (connections.all() as ConnectionRow[]).map(connectionRow),
    connection: (id) => { const row = connection.get(id) as ConnectionRow | undefined; return row && connectionRow(row); },
    putConnection: (entry) => void putConnection.run(...connectionValues(entry)),
    removeConnection: (id) => {
      removeConnection.run(id);
      deleteEmptiedRolesByConn.run(id, id, id);
      clearRolePrimaryByConn.run(id);
      clearRoleFallbackByConn.run(id);
    },
    models: (connectionId) => ((connectionId ? modelsOf.all(connectionId) : allModels.all()) as ModelRow[]).map(modelRow),
    rest: (ref, until) => void rest.run(until, ref.connection, ref.model),
    resting: ref => (resting.get(ref.connection, ref.model) as { retry_at: number | null } | undefined)?.retry_at ?? undefined,
    putModel: (entry) => void putModel.run(...modelValues(entry)),
    removeModel: (connectionId, model) => {
      removeModel.run(connectionId, model);
      deleteEmptiedRolesByModel.run(connectionId, model, connectionId, model, connectionId, model);
      clearRolePrimaryByModel.run(connectionId, model);
      clearRoleFallbackByModel.run(connectionId, model);
    },
    defaults: () => (defaults.all() as DefaultRow[]).map(defaultRow),
    putDefault: (entry) => void putDefault.run(...defaultValues(entry)),
    removeDefault: (kind) => void removeDefault.run(kind),
    roles: (workspace) => (roles.all(workspace) as RoleBindingRow[]).map(roleBindingRow),
    role: (workspace, kind) => { const row = role.get(workspace, kind) as RoleBindingRow | undefined; return row && roleBindingRow(row); },
    putRole: (entry) => void putRole.run(...roleBindingValues(entry)),
    removeRole: (workspace, kind) => void removeRole.run(workspace, kind),
    pendingRoleMoves: () => (pendingRoleMoves.all() as { workspace_id: string }[]).map((row) => row.workspace_id),
    roleMoved: (workspace) => void roleMoved.run(workspace),
    uses: (workspace) => (uses.all(workspace) as UseRow[]).map(useRow),
    use: (workspace, id) => { const row = use.get(workspace, id) as UseRow | undefined; return row && useRow(row); },
    putUse: (entry) => void putUse.run(...useValues(entry)),
    audioSeconds: (workspace, since) => Number((audioSeconds.get(workspace, since) as { seconds: number }).seconds),
    spent: (workspace, since, actor, meter, place) => {
      const predicates = ["workspace_id = ?", "at >= ?"];
      const values: (string | number)[] = [workspace, since];
      if (actor !== undefined) { predicates.push("json_extract(actor, '$.id') = ?"); values.push(actor); }
      if (meter !== undefined) {
        const list = Array.isArray(meter) ? meter : [meter];
        if (list.length === 1) { predicates.push("meter = ?"); values.push(list[0]); }
        else if (list.length > 1) { predicates.push(`meter IN (${list.map(() => "?").join(", ")})`); values.push(...list); }
      }
      if (place !== undefined) { predicates.push("place_type = ?", "place_id = ?"); values.push(place.type, place.id); }
      return (sql(`SELECT COALESCE(SUM(cost_micros), 0) AS micros FROM models_usage WHERE ${predicates.join(" AND ")}`).get(...values) as { micros: number }).micros;
    },
    spentByMeter: (workspace, since) => Object.fromEntries((spentByMeter.all(workspace, since) as { meter: string; micros: number }[]).map((row) => [row.meter, Number(row.micros)])),
    allowanceUsed: (workspace, actor, allowance, periodStart, periodEnd, now) =>
      Number((allowanceUsed.get(...allowanceUsedArguments(workspace, actor, allowance, periodStart, periodEnd, now)) as { used: number }).used),
    addUsage: (entry) => void addUsage.run(...usageValues(entry)),
    calls: (workspace, since) => Object.fromEntries((calls.all(workspace, since) as { use_id: string; calls: number }[]).map((row) => [row.use_id, Number(row.calls)])),
    usageSummaryByUse: (workspace, since) => usageSummaryOfRows(usageSummaryByUse.all(workspace, since) as UseUsageSummaryRow[]),
    features: (workspace) => (features.all(workspace) as FeatureRow[]).map(featureRow),
    feature: (workspace, id) => { const row = feature.get(workspace, id) as FeatureRow | undefined; return row && featureRow(row); },
    putFeature: (entry) => void putFeature.run(...featureValues(entry)),
    arrivals: () => (arrivals.all() as ArrivalRow[]).map(arrivalRow),
    putArrival: (entry) => void putArrival.run(...arrivalValues(entry)),
    pendingMoves: () => (pendingMoves.all() as { workspace_id: string }[]).map((row) => row.workspace_id),
    moved: (workspace) => void moved.run(workspace),
    usage: (workspace, { use: useId, outcome, meter, placeType, placeId, before, limit }) => {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (useId) { where.push("use_id = ?"); values.push(useId); }
      if (outcome) { where.push("outcome = ?"); values.push(outcome); }
      if (meter) { where.push("meter = ?"); values.push(meter); }
      if (placeType) { where.push("place_type = ?"); values.push(placeType); }
      if (placeId) { where.push("place_id = ?"); values.push(placeId); }
      if (typeof before === "number") { where.push("at < ?"); values.push(before); }
      else if (before) { where.push("(at, id) < (?, ?)"); values.push(before.at, before.id); }
      return (database.prepare(`SELECT * FROM models_usage WHERE ${where.join(" AND ")} ORDER BY at DESC, id DESC LIMIT ?`).all(...values, limit) as UsageRow[]).map(usageRow);
    },
  }, { readJoins: ["defaults", "role"] });
  return modelsWithBudgets(store);
}
