import type { Migration } from "./migration.ts";

// A collision can only cause an extra refresh. Bound the revision table even
// when a workspace creates and deletes millions of resources over its lifetime.
function track(table: string, kind: string, id?: string, roles = false) {
  const slot = (prefix: string) => id ? `left(md5(${prefix}.${id}), 2)` : "''";
  const keys = (prefix: string) => `SELECT ${prefix}.workspace_id, ${slot(prefix)} AS slot`;
  const mark = (changed: string) => `
    INSERT INTO authorization_revisions (workspace_id, kind, slot)
    SELECT DISTINCT changed.workspace_id, '${kind}', changed.slot FROM (${changed}) changed
    JOIN workspaces w ON w.id = changed.workspace_id ORDER BY 1, 3
    ON CONFLICT (workspace_id, kind, slot) DO UPDATE SET revision = excluded.revision;`;
  const fields = ["workspace_id", ...(id ? [id] : []), "user_id", "state", "role"];
  const values = (prefix: string) => fields.map(field => prefix + "." + field).join(", ");
  const update = roles ? "UPDATE OF " + fields.join(", ") : "UPDATE";
  const when = roles ? `WHEN ((${values("OLD")}) IS DISTINCT FROM (${values("NEW")}))` : "";
  // Bulk imports touch each slot once. Per-row updates also handle moves
  // between scopes. A workspace cascade must never recreate a deleted marker.
  return `
    CREATE FUNCTION ${table}_revision() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP = 'INSERT' THEN ${mark(keys("added") + " FROM added")}
      ELSIF TG_OP = 'DELETE' THEN ${mark(keys("removed") + " FROM removed")}
      ELSIF TG_OP = 'TRUNCATE' THEN
        UPDATE authorization_revisions SET revision = gen_random_uuid() WHERE kind = '${kind}';
      ELSE ${mark(keys("OLD") + " UNION ALL " + keys("NEW"))}
      END IF;
      RETURN NULL;
    END $$;
    CREATE TRIGGER ${table}_revision_insert AFTER INSERT ON ${table} REFERENCING NEW TABLE AS added
      FOR EACH STATEMENT EXECUTE FUNCTION ${table}_revision();
    CREATE TRIGGER ${table}_revision_delete AFTER DELETE ON ${table} REFERENCING OLD TABLE AS removed
      FOR EACH STATEMENT EXECUTE FUNCTION ${table}_revision();
    CREATE TRIGGER ${table}_revision_update AFTER ${update} ON ${table}
      FOR EACH ROW ${when} EXECUTE FUNCTION ${table}_revision();
    CREATE TRIGGER ${table}_revision_truncate AFTER TRUNCATE ON ${table}
      FOR EACH STATEMENT EXECUTE FUNCTION ${table}_revision();
    ${mark(keys("existing") + " FROM " + table + " existing")}`;
}

export const authorizationRevisions: Migration = {
  id: 852, name: "validate authorization inputs against transactionally updated revisions",
  dataMigration: {
    strategy: "backfill",
    description: "Populate revision slots from existing authorization inputs. AFTER TRUNCATE names a trigger event. The migration preserves every source row.",
  },
  // SQLite reads the original rows locally and retains no shared input cache.
  sqlite: "SELECT 1;",
  postgres: `
    CREATE TABLE authorization_revisions (
      workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      slot TEXT NOT NULL,
      revision UUID NOT NULL DEFAULT gen_random_uuid(),
      PRIMARY KEY (workspace_id, kind, slot)
    );
    ${track("grants", "rules", "resource_id")}
    ${track("resource_settings", "rules", "resource_id")}
    ${track("memberships", "organization", undefined, true)}
    ${track("chat_members", "conversation", "conversation_id", true)}`,
};
