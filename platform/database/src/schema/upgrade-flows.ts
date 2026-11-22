import type { Migration } from "./migration.ts";

/** The same inserts backfill W7 and service new requests in its original API form. All run inside the caller's transaction. */
export const w7DocumentInserts = (where: string) => [
  `INSERT INTO files (workspace_id, id, owner, kind, name, created_at, modified_at)
   SELECT workspace_id, id, owner_id, 'flow', name, created_at, created_at FROM automation_w7_definitions ${where}`,
  `INSERT INTO file_contents (workspace_id, file_id, kind, body)
   SELECT workspace_id, id, 'snapshot', definition FROM automation_w7_definitions ${where}`,
  `INSERT INTO automation_documents (workspace_id, id, name, owner, created_at, enabled, active_revision, enabled_by, starter_event)
   SELECT workspace_id, id, name, owner, created_at, enabled, created_at, owner, starter_event FROM automation_w7_definitions ${where}`,
  `INSERT INTO automation_revisions (workspace_id, flow_id, revision, definition, saved_at, saved_by, verified)
   SELECT workspace_id, id, created_at, definition, created_at, owner, enabled FROM automation_w7_definitions ${where}`,
];

function upgrade(postgres: boolean) {
  const obj = postgres ? "jsonb_build_object" : "json_object";
  const ownerId = postgres ? "(owner::jsonb ->> 'id')" : "json_extract(owner, '$.id')";
  const actorField = (field: string) => postgres ? `t.actor::jsonb ->> '${field}'` : `json_extract(t.actor, '$.${field}')`;
  const taskActor = `CAST(${obj}('id', ${actorField("id")}, 'name', ${actorField("name")}) AS TEXT)`;
  const data = postgres ? "COALESCE(starter::jsonb -> 'where', '{}'::jsonb)" : "json(COALESCE(json_extract(starter, '$.where'), '{}'))";
  const tasks = postgres
    ? `(SELECT jsonb_agg(jsonb_build_object('step' || n, jsonb_build_object('call', (value->>'capability') || ':1@default', 'with', value->'input')) ORDER BY n)
        FROM jsonb_array_elements(steps::jsonb) WITH ORDINALITY AS step(value,n))`
    : `json((SELECT json_group_array(json_object('step' || (key+1), json_object('call', json_extract(value,'$.capability') || ':1@default', 'with', json_extract(value,'$.input'))))
        FROM json_each(steps)))`;
  // W7 did not pin function versions. Its inherited revision retains that behavior until a user activates a new revision.
  const definition = `${obj}('document', ${obj}('dsl','1.0.0','namespace','workspace','name','workflow','title',name,'version','1.0.0'),
    'schedule', ${obj}('on', ${obj}('one', ${obj}('with', ${obj}('type', starter_event, 'data', ${data})))), 'do', ${tasks})`;
  const updateRun = `UPDATE automation_document_runs SET state = NEW.state, error = NEW.error, ended_at = NEW.ended_at
    WHERE workspace_id = NEW.workspace_id AND task_id = NEW.id`;
  // Tasks can expire. Copy each change into run history while its W7 worker is still responsible for the task.
  const trackTask = postgres
    ? `CREATE FUNCTION automation_track_w7_task() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN ${updateRun}; RETURN NEW; END; $$;
       CREATE TRIGGER automation_track_w7_task AFTER UPDATE OF state, error, ended_at ON tasks
         FOR EACH ROW WHEN (NEW.kind = 'automation.flow.run') EXECUTE FUNCTION automation_track_w7_task();`
    : `CREATE TRIGGER automation_track_w7_task AFTER UPDATE OF state, error, ended_at ON tasks
         WHEN NEW.kind = 'automation.flow.run' BEGIN ${updateRun}; END;`;
  return `
    ALTER TABLE automation_flows ADD COLUMN file_backed INTEGER NOT NULL DEFAULT 0;
    CREATE VIEW automation_w7_definitions AS SELECT id, workspace_id, name, owner, ${ownerId} AS owner_id,
      starter_event, created_at, enabled, CAST(${definition} AS TEXT) AS definition FROM automation_flows;
    ${w7DocumentInserts("").join(";\n")};
    UPDATE automation_flows SET file_backed = 1;
    CREATE VIEW automation_w7_api AS
      SELECT l.id, l.workspace_id, COALESCE(f.name, l.name) AS name, l.owner, l.starter_event, l.starter, l.steps,
        CASE WHEN l.file_backed = 1 THEN d.enabled ELSE l.enabled END AS enabled, l.created_at
      FROM automation_flows l LEFT JOIN automation_documents d ON d.id = l.id AND d.workspace_id = l.workspace_id
      LEFT JOIN files f ON f.id = d.id AND f.workspace_id = d.workspace_id
      WHERE l.file_backed = 0 OR (d.id IS NOT NULL AND f.kind = 'flow' AND f.trashed_at IS NULL);
    INSERT INTO automation_document_runs (id, flow_id, workspace_id, revision, mode, state, at, ended_at,
      event_id, correlation_id, task_id, actor, actor_id, reason, error)
      SELECT r.id, r.flow_id, r.workspace_id, COALESCE(f.created_at, 0), 'live', CASE WHEN r.suppressed IS NOT NULL THEN 'suppressed' ELSE COALESCE(t.state, 'queued') END,
        r.at, t.ended_at, r.event_id, r.correlation_id, r.task_id, COALESCE(f.owner, ${taskActor}), COALESCE(f.owner_id, ${actorField("id")}), r.suppressed, t.error
      FROM automation_runs r LEFT JOIN automation_w7_definitions f ON f.id = r.flow_id AND f.workspace_id = r.workspace_id
      LEFT JOIN tasks t ON t.id = r.task_id AND t.workspace_id = r.workspace_id AND t.kind = 'automation.flow.run'
      WHERE f.id IS NOT NULL OR (${actorField("kind")} = 'person' AND ${actorField("id")} IS NOT NULL AND ${actorField("name")} IS NOT NULL);
    ${trackTask}
  `;
}

export const w7FlowUpgrade: Migration = {
  id: 71, name: "carry W7 flows, revisions and run history into Drive", sqlite: upgrade(false), postgres: upgrade(true),
};
