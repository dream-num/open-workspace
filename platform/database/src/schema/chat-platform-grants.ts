import type { Migration } from "./migration.ts";

const tables = `
  INSERT INTO oauth_clients (id, name, redirect_uris, created_at)
    SELECT id, app_name, '[]', created_at FROM chat_platform_installations;
  ALTER TABLE chat_platform_link_addresses ADD COLUMN installation_id TEXT REFERENCES chat_platform_installations(id) ON DELETE CASCADE;
  ALTER TABLE chat_platform_deliveries ADD COLUMN reply_item TEXT REFERENCES oauth_grant_items(id) ON DELETE SET NULL;
  ALTER TABLE chat_platform_deliveries ADD COLUMN lapse_notified INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX chat_platform_deliveries_by_item ON chat_platform_deliveries(reply_item) WHERE reply_item IS NOT NULL;
  CREATE TABLE chat_platform_link_grants (
    workspace_id TEXT NOT NULL, platform TEXT NOT NULL, speaker_team TEXT NOT NULL, speaker_user TEXT NOT NULL,
    grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
    reply_item TEXT NOT NULL REFERENCES oauth_grant_items(id) ON DELETE CASCADE,
    PRIMARY KEY (workspace_id, platform, speaker_team, speaker_user, grant_id),
    FOREIGN KEY (workspace_id, platform, speaker_team, speaker_user)
      REFERENCES chat_platform_links(workspace_id, platform, speaker_team, speaker_user) ON DELETE CASCADE
  );
`;
// A removed installation's dedicated client cannot keep standing through its grants or tokens.
const removeClient = "DELETE FROM oauth_clients WHERE id = OLD.id";
// AP1 can reuse a revoked parent's id on fresh consent. Earlier deliveries must not inherit it.
const endDeliveries = "UPDATE chat_platform_deliveries SET reply_item = NULL WHERE reply_item IN (SELECT id FROM oauth_grant_items WHERE grant_id = OLD.id)";
export const platformGrantsMigrations: Migration[] = [{
  id: 242, name: "identity: bind chat consent and delegated deliveries to the installation client",
  sqlite: tables + `CREATE TRIGGER chat_platform_remove_client AFTER DELETE ON chat_platform_installations
    BEGIN ${removeClient}; END;
    CREATE TRIGGER chat_platform_end_deliveries AFTER UPDATE OF revoked_at ON oauth_grants
      WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL BEGIN ${endDeliveries}; END;`,
  postgres: tables + `CREATE FUNCTION chat_platform_remove_client() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN ${removeClient}; RETURN OLD; END; $$;
    CREATE TRIGGER chat_platform_remove_client AFTER DELETE ON chat_platform_installations
      FOR EACH ROW EXECUTE FUNCTION chat_platform_remove_client();
    CREATE FUNCTION chat_platform_end_deliveries() RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN ${endDeliveries}; RETURN NEW; END; $$;
    CREATE TRIGGER chat_platform_end_deliveries AFTER UPDATE OF revoked_at ON oauth_grants
      FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL) EXECUTE FUNCTION chat_platform_end_deliveries();`,
}];
export const platformGrantsTables = ["chat_platform_link_grants"];

/** The person's choice to post an answer their agent kept for them alone (requirements-agent-permissions, section 11
 * item 28): when a platform does not prove who spoke, an answer with their data is posted only if they choose so. */
export const platformPostChoiceMigration: Migration = {
  id: 274, name: "identity: keep a person's choice to post a privately kept platform answer",
  sqlite: "ALTER TABLE chat_platform_deliveries ADD COLUMN post_chosen_at INTEGER",
  postgres: "ALTER TABLE chat_platform_deliveries ADD COLUMN post_chosen_at BIGINT",
};
