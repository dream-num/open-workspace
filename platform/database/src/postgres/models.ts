import { modelBudgetPart, modelsWithBudgets, type ModelsRepository, type ModelStore } from "@open-workspace/models-server/repository";
import {
  allowanceUsedArguments, allowanceUsedSql, budgetColumns, budgetOfRow, budgetTotalsSql, budgetUsageColumns, budgetValues, totalsArguments, totalsOfRow, type BudgetRow, type TotalsRow,
  arrivalRow, arrivalValues, connectionRow, connectionValues, defaultRow, defaultValues, featureRow, featureValues, modelRow, modelValues, roleBindingRow, roleBindingValues, usageRow, usageSummaryOfRows, usageValues, useRow, useValues,
  type ArrivalRow, type ConnectionRow, type DefaultRow, type FeatureRow, type ModelRow, type RoleBindingRow, type UsageRow, type UseRow, type UseUsageSummaryRow,
} from "../schema/models.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresModels(database: PostgresDatabase): ModelsRepository {
  const placeholders = (count: number) => Array.from({ length: count }, (_, i) => "$" + (i + 1)).join(", ");
  const totals = budgetTotalsSql("postgres");
  const allowanceUsed = allowanceUsedSql("postgres");
  const store = repositoryOf<ModelStore>(database, {
    async hold(on, _period, id) {
      const row = (await on.query<BudgetRow>("SELECT * FROM models_budget_reservations WHERE id = $1", [id])).rows[0];
      return row && budgetOfRow(row);
    },
    async putHold(on, hold) {
      await on.query(`INSERT INTO models_budget_reservations (${budgetColumns}) VALUES (${placeholders(11)})`, budgetValues(hold));
    },
    async totals(on, hold) { return totalsOfRow((await on.query<TotalsRow>(totals, totalsArguments(hold))).rows[0]); },
    async receipt(on, _period, id) {
      const row = (await on.query<UsageRow>("SELECT * FROM models_usage WHERE budget_reservation_id = $1", [id])).rows[0];
      return row && usageRow(row);
    },
    async charge(on, id, usage) {
      await on.query(`INSERT INTO models_usage (${budgetUsageColumns}, budget_reservation_id) VALUES (${placeholders(24)})`, [...usageValues(usage), id]);
    },
    async removeHold(on, _period, id) { await on.query("DELETE FROM models_budget_reservations WHERE id = $1", [id]); },
    connections: async (on) => (await on.query<ConnectionRow>("SELECT * FROM models_connections ORDER BY created_at, id")).rows.map(connectionRow),
    connection: async (on, id) => { const row = (await on.query<ConnectionRow>("SELECT * FROM models_connections WHERE id = $1", [id])).rows[0]; return row && connectionRow(row); },
    async putConnection(on, entry) {
      // An update in place, never a replacement: replacing the row would take its models and defaults with it.
      await on.query(`INSERT INTO models_connections (id, name, preset, address, key_ref, region, private, limits, enabled, health, version, created_at, changed_at, changed_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
        ON CONFLICT (id) DO UPDATE SET name = excluded.name, preset = excluded.preset, address = excluded.address, key_ref = excluded.key_ref, region = excluded.region,
          private = excluded.private, limits = excluded.limits, enabled = excluded.enabled, health = excluded.health, version = excluded.version,
          changed_at = excluded.changed_at, changed_by = excluded.changed_by`, connectionValues(entry));
    },
    async removeConnection(on, id) {
      await on.query("DELETE FROM models_connections WHERE id = $1", [id]);
      await on.query(
        `DELETE FROM models_role_bindings
         WHERE (connection_id = $1 AND (fallback_connection_id IS NULL OR fallback_connection_id = $1))
            OR (connection_id IS NULL AND fallback_connection_id = $1)`,
        [id],
      );
      await on.query("UPDATE models_role_bindings SET connection_id = NULL, model_id = NULL WHERE connection_id = $1", [id]);
      await on.query("UPDATE models_role_bindings SET fallback_connection_id = NULL, fallback_model_id = NULL WHERE fallback_connection_id = $1", [id]);
    },
    models: async (on, connectionId) => (connectionId
      ? await on.query<ModelRow>("SELECT * FROM models_models WHERE connection_id = $1 ORDER BY model", [connectionId])
      : await on.query<ModelRow>("SELECT * FROM models_models ORDER BY connection_id, model")).rows.map(modelRow),
    async rest(on, ref, until) {
      await on.query("UPDATE models_models SET retry_at = GREATEST(retry_at, $3) WHERE connection_id = $1 AND model = $2", [ref.connection, ref.model, until]);
    },
    async resting(on, ref) {
      const row = (await on.query<{ retry_at: string | null }>("SELECT retry_at FROM models_models WHERE connection_id = $1 AND model = $2", [ref.connection, ref.model])).rows[0];
      return row?.retry_at == null ? undefined : Number(row.retry_at);
    },
    async putModel(on, entry) {
      await on.query(`INSERT INTO models_models (connection_id, model, name, capabilities, corrected, context_length, price, enabled) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (connection_id, model) DO UPDATE SET name = excluded.name, capabilities = excluded.capabilities, corrected = excluded.corrected,
          context_length = excluded.context_length, price = excluded.price, enabled = excluded.enabled`, modelValues(entry));
    },
    async removeModel(on, connectionId, model) {
      await on.query("DELETE FROM models_models WHERE connection_id = $1 AND model = $2", [connectionId, model]);
      await on.query(
        `DELETE FROM models_role_bindings
         WHERE (connection_id = $1 AND model_id = $2 AND (fallback_connection_id IS NULL OR (fallback_connection_id = $1 AND fallback_model_id = $2)))
            OR (connection_id IS NULL AND fallback_connection_id = $1 AND fallback_model_id = $2)`,
        [connectionId, model],
      );
      await on.query("UPDATE models_role_bindings SET connection_id = NULL, model_id = NULL WHERE connection_id = $1 AND model_id = $2", [connectionId, model]);
      await on.query("UPDATE models_role_bindings SET fallback_connection_id = NULL, fallback_model_id = NULL WHERE fallback_connection_id = $1 AND fallback_model_id = $2", [connectionId, model]);
    },
    defaults: async (on) => (await on.query<DefaultRow>("SELECT * FROM models_defaults ORDER BY kind")).rows.map(defaultRow),
    async putDefault(on, entry) {
      await on.query(`INSERT INTO models_defaults (kind, connection_id, model, changed_at, changed_by) VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (kind) DO UPDATE SET connection_id = excluded.connection_id, model = excluded.model, changed_at = excluded.changed_at, changed_by = excluded.changed_by`,
      defaultValues(entry));
    },
    async removeDefault(on, kind) { await on.query("DELETE FROM models_defaults WHERE kind = $1", [kind]); },
    roles: async (on, workspace) => (await on.query<RoleBindingRow>('SELECT * FROM models_role_bindings WHERE workspace_id = $1 ORDER BY role_kind COLLATE "C"', [workspace])).rows.map(roleBindingRow),
    role: async (on, workspace, kind) => {
      const row = (await on.query<RoleBindingRow>("SELECT * FROM models_role_bindings WHERE workspace_id = $1 AND role_kind = $2", [workspace, kind])).rows[0];
      return row && roleBindingRow(row);
    },
    async putRole(on, entry) {
      await on.query(`INSERT INTO models_role_bindings (workspace_id, role_kind, connection_id, model_id, fallback_connection_id, fallback_model_id, reasoning_effort, version, updated_by, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        ON CONFLICT (workspace_id, role_kind) DO UPDATE SET connection_id = excluded.connection_id, model_id = excluded.model_id,
          fallback_connection_id = excluded.fallback_connection_id, fallback_model_id = excluded.fallback_model_id,
          reasoning_effort = excluded.reasoning_effort,
          version = excluded.version, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      roleBindingValues(entry));
    },
    async removeRole(on, workspace, kind) { await on.query("DELETE FROM models_role_bindings WHERE workspace_id = $1 AND role_kind = $2", [workspace, kind]); },
    pendingRoleMoves: async (on) => (await on.query<{ workspace_id: string }>('SELECT workspace_id FROM models_role_moves ORDER BY workspace_id COLLATE "C"')).rows.map((row) => row.workspace_id),
    async roleMoved(on, workspace) { await on.query("DELETE FROM models_role_moves WHERE workspace_id = $1", [workspace]); },
    uses: async (on, workspace) => (await on.query<UseRow>("SELECT * FROM models_uses WHERE workspace_id = $1 ORDER BY use_id", [workspace])).rows.map(useRow),
    use: async (on, workspace, id) => { const row = (await on.query<UseRow>("SELECT * FROM models_uses WHERE workspace_id = $1 AND use_id = $2", [workspace, id])).rows[0]; return row && useRow(row); },
    async putUse(on, entry) {
      await on.query(`INSERT INTO models_uses (workspace_id, use_id, enabled, model, fallbacks, follows_role, override_reason, override_by, override_at, reasoning_effort, version, changed_at, changed_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
        ON CONFLICT (workspace_id, use_id) DO UPDATE SET enabled = excluded.enabled, model = excluded.model, fallbacks = excluded.fallbacks,
          follows_role = excluded.follows_role, override_reason = excluded.override_reason, override_by = excluded.override_by, override_at = excluded.override_at,
          reasoning_effort = excluded.reasoning_effort,
          version = excluded.version, changed_at = excluded.changed_at, changed_by = excluded.changed_by`, useValues(entry));
    },
    async addUsage(on, entry) {
      await on.query(`INSERT INTO models_usage (${budgetUsageColumns}) VALUES (${placeholders(23)})`, usageValues(entry));
    },
    usage: async (on, workspace, { use: useId, outcome, meter, placeType, placeId, before, limit }) => {
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      if (useId) { values.push(useId); where.push(`use_id = $${values.length}`); }
      if (outcome) { values.push(outcome); where.push(`outcome = $${values.length}`); }
      if (meter) { values.push(meter); where.push(`meter = $${values.length}`); }
      if (placeType) { values.push(placeType); where.push(`place_type = $${values.length}`); }
      if (placeId) { values.push(placeId); where.push(`place_id = $${values.length}`); }
      if (typeof before === "number") where.push(`at < $${values.push(before)}`);
      else if (before) {
        const time = values.push(before.at);
        const id = values.push(before.id);
        where.push(`(at, id) < ($${time}, $${id})`);
      }
      values.push(limit);
      return (await on.query<UsageRow>(`SELECT * FROM models_usage WHERE ${where.join(" AND ")} ORDER BY at DESC, id DESC LIMIT $${values.length}`, values)).rows.map(usageRow);
    },
    calls: async (on, workspace, since) => Object.fromEntries((await on.query<{ use_id: string; calls: number | string }>(
      "SELECT use_id, COUNT(*) AS calls FROM models_usage WHERE workspace_id = $1 AND at >= $2 GROUP BY use_id", [workspace, since])).rows.map((row) => [row.use_id, Number(row.calls)])),
    usageSummaryByUse: async (on, workspace, since) => usageSummaryOfRows((await on.query<UseUsageSummaryRow>(
      `SELECT use_id, COUNT(*) AS calls, COALESCE(SUM(cost_micros), 0) AS cost_micros,
        COALESCE(SUM(input_tokens), 0) AS input_tokens, COALESCE(SUM(output_tokens), 0) AS output_tokens
       FROM models_usage WHERE workspace_id = $1 AND at >= $2 GROUP BY use_id`, [workspace, since])).rows),
    features: async (on, workspace) => (await on.query<FeatureRow>("SELECT * FROM models_features WHERE workspace_id = $1 ORDER BY feature_id", [workspace])).rows.map(featureRow),
    feature: async (on, workspace, id) => {
      const row = (await on.query<FeatureRow>("SELECT * FROM models_features WHERE workspace_id = $1 AND feature_id = $2", [workspace, id])).rows[0];
      return row && featureRow(row);
    },
    async putFeature(on, entry) {
      await on.query(`INSERT INTO models_features (workspace_id, feature_id, enabled, noticed, version, changed_at, changed_by) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (workspace_id, feature_id) DO UPDATE SET enabled = excluded.enabled, noticed = excluded.noticed, version = excluded.version,
          changed_at = excluded.changed_at, changed_by = excluded.changed_by`, featureValues(entry));
    },
    arrivals: async (on) => (await on.query<ArrivalRow>("SELECT * FROM models_feature_arrivals ORDER BY feature_id")).rows.map(arrivalRow),
    async putArrival(on, entry) {
      await on.query(`INSERT INTO models_feature_arrivals (feature_id, arrived_at, announced) VALUES ($1, $2, $3)
        ON CONFLICT (feature_id) DO UPDATE SET arrived_at = excluded.arrived_at, announced = excluded.announced`, arrivalValues(entry));
    },
    pendingMoves: async (on) => (await on.query<{ workspace_id: string }>("SELECT workspace_id FROM models_feature_moves ORDER BY workspace_id")).rows.map((row) => row.workspace_id),
    async moved(on, workspace) { await on.query("DELETE FROM models_feature_moves WHERE workspace_id = $1", [workspace]); },
    async spent(on, workspace, since, actor, meter, place) {
      const predicates = ["workspace_id = $1", "at >= $2"];
      const values: (string | number)[] = [workspace, since];
      if (actor !== undefined) predicates.push(`(actor::json->>'id') = $${values.push(actor)}`);
      if (meter !== undefined) {
        const list = Array.isArray(meter) ? meter : [meter];
        if (list.length === 1) predicates.push(`meter = $${values.push(list[0])}`);
        else if (list.length > 1) predicates.push(`meter IN (${list.map((m) => `$${values.push(m)}`).join(", ")})`);
      }
      if (place !== undefined) {
        predicates.push(`place_type = $${values.push(place.type)}`);
        predicates.push(`place_id = $${values.push(place.id)}`);
      }
      return Number((await on.query<{ micros: string | number }>(`SELECT COALESCE(SUM(cost_micros), 0) AS micros FROM models_usage WHERE ${predicates.join(" AND ")}`, values)).rows[0].micros);
    },
    spentByMeter: async (on, workspace, since) => Object.fromEntries((await on.query<{ meter: string; micros: number | string }>(
      "SELECT meter, COALESCE(SUM(cost_micros), 0) AS micros FROM models_usage WHERE workspace_id = $1 AND at >= $2 GROUP BY meter", [workspace, since])).rows.map((row) => [row.meter, Number(row.micros)])),
    allowanceUsed: async (on, workspace, actor, allowance, periodStart, periodEnd, now) =>
      Number((await on.query<{ used: number | string }>(allowanceUsed, allowanceUsedArguments(workspace, actor, allowance, periodStart, periodEnd, now))).rows[0].used),
    audioSeconds: async (on, workspace, since) =>
      Number((await on.query<{ seconds: number | string }>("SELECT COALESCE(SUM(audio_seconds), 0) AS seconds FROM models_usage WHERE workspace_id = $1 AND at >= $2", [workspace, since])).rows[0].seconds),
  }, { lock: "models", partOf: modelBudgetPart, late: ["usage"], readJoins: ["defaults", "role"] });
  return modelsWithBudgets(store);
}
