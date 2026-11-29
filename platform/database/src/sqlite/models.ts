import type { ModelsRepository } from "@open-workspace/models-server/repository";
import {
  arrivalRow, arrivalValues, connectionRow, connectionValues, defaultRow, defaultValues, featureRow, featureValues, modelRow, modelValues, usageRow, usageValues, useRow, useValues,
  type ArrivalRow, type ConnectionRow, type DefaultRow, type FeatureRow, type ModelRow, type UsageRow, type UseRow,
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
  const uses = sql("SELECT * FROM models_uses WHERE workspace_id = ? ORDER BY use_id");
  const use = sql("SELECT * FROM models_uses WHERE workspace_id = ? AND use_id = ?");
  const putUse = sql(`INSERT INTO models_uses (workspace_id, use_id, enabled, model, fallbacks, version, changed_at, changed_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, use_id) DO UPDATE SET enabled = excluded.enabled, model = excluded.model, fallbacks = excluded.fallbacks, version = excluded.version,
      changed_at = excluded.changed_at, changed_by = excluded.changed_by`);
  const addUsage = sql(`INSERT INTO models_usage (id, workspace_id, at, actor, module, use_id, connection_id, model, operation, input_tokens, output_tokens, cost_micros,
    duration_ms, outcome, detail, request_id, attempt, audio_seconds, meter, app) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const audioSeconds = sql("SELECT COALESCE(SUM(audio_seconds), 0) AS seconds FROM models_usage WHERE workspace_id = ? AND at >= ?");
  const calls = sql("SELECT use_id, COUNT(*) AS calls FROM models_usage WHERE workspace_id = ? AND at >= ? GROUP BY use_id");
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
  const spent = sql("SELECT COALESCE(SUM(cost_micros), 0) AS micros FROM models_usage WHERE workspace_id = ? AND at >= ?");
  const spentByMeter = sql("SELECT meter, COALESCE(SUM(cost_micros), 0) AS micros FROM models_usage WHERE workspace_id = ? AND at >= ? GROUP BY meter");
  // Who made a call is kept as the actor's JSON: a person's share is read from it.
  const spentBy = sql("SELECT COALESCE(SUM(cost_micros), 0) AS micros FROM models_usage WHERE workspace_id = ? AND at >= ? AND json_extract(actor, '$.id') = ?");
  return repositoryOf<ModelsRepository>(database, {
    connections: () => (connections.all() as ConnectionRow[]).map(connectionRow),
    connection: (id) => { const row = connection.get(id) as ConnectionRow | undefined; return row && connectionRow(row); },
    putConnection: (entry) => void putConnection.run(...connectionValues(entry)),
    removeConnection: (id) => void removeConnection.run(id),
    models: (connectionId) => ((connectionId ? modelsOf.all(connectionId) : allModels.all()) as ModelRow[]).map(modelRow),
    rest: (ref, until) => void rest.run(until, ref.connection, ref.model),
    resting: ref => (resting.get(ref.connection, ref.model) as { retry_at: number | null } | undefined)?.retry_at ?? undefined,
    putModel: (entry) => void putModel.run(...modelValues(entry)),
    removeModel: (connectionId, model) => void removeModel.run(connectionId, model),
    defaults: () => (defaults.all() as DefaultRow[]).map(defaultRow),
    putDefault: (entry) => void putDefault.run(...defaultValues(entry)),
    removeDefault: (kind) => void removeDefault.run(kind),
    uses: (workspace) => (uses.all(workspace) as UseRow[]).map(useRow),
    use: (workspace, id) => { const row = use.get(workspace, id) as UseRow | undefined; return row && useRow(row); },
    putUse: (entry) => void putUse.run(...useValues(entry)),
    audioSeconds: (workspace, since) => Number((audioSeconds.get(workspace, since) as { seconds: number }).seconds),
    spent: (workspace, since, actor) => Number(((actor ? spentBy.get(workspace, since, actor) : spent.get(workspace, since)) as { micros: number }).micros),
    spentByMeter: (workspace, since) => Object.fromEntries((spentByMeter.all(workspace, since) as { meter: string; micros: number }[]).map((row) => [row.meter, Number(row.micros)])),
    addUsage: (entry) => void addUsage.run(...usageValues(entry)),
    calls: (workspace, since) => Object.fromEntries((calls.all(workspace, since) as { use_id: string; calls: number }[]).map((row) => [row.use_id, Number(row.calls)])),
    features: (workspace) => (features.all(workspace) as FeatureRow[]).map(featureRow),
    feature: (workspace, id) => { const row = feature.get(workspace, id) as FeatureRow | undefined; return row && featureRow(row); },
    putFeature: (entry) => void putFeature.run(...featureValues(entry)),
    arrivals: () => (arrivals.all() as ArrivalRow[]).map(arrivalRow),
    putArrival: (entry) => void putArrival.run(...arrivalValues(entry)),
    pendingMoves: () => (pendingMoves.all() as { workspace_id: string }[]).map((row) => row.workspace_id),
    moved: (workspace) => void moved.run(workspace),
    usage: (workspace, { use: useId, outcome, meter, before, limit }) => {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (useId) { where.push("use_id = ?"); values.push(useId); }
      if (outcome) { where.push("outcome = ?"); values.push(outcome); }
      if (meter) { where.push("meter = ?"); values.push(meter); }
      if (typeof before === "number") { where.push("at < ?"); values.push(before); }
      else if (before) { where.push("(at, id) < (?, ?)"); values.push(before.at, before.id); }
      return (database.prepare(`SELECT * FROM models_usage WHERE ${where.join(" AND ")} ORDER BY at DESC, id DESC LIMIT ?`).all(...values, limit) as UsageRow[]).map(usageRow);
    },
  }, { readJoins: ["defaults"] });
}
