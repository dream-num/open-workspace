import type { SsoProvidersRepository, StoredSsoProvider } from "@open-workspace/identity-server/sso-repository";
import { ssoProviderRow, type SsoProviderDbRow } from "../schema/accounts.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

/* Organization-managed SSO providers (OIDC and SAML 2.0 SP) and assertion replay cache, in SQLite (BP18, ADP-060). */
export function sqliteSso(database: SqliteDatabase): SsoProvidersRepository {
  const sql = (text: string) => database.prepare(text);
  const list = sql("SELECT * FROM sso_providers WHERE workspace_id = ? ORDER BY created_at, id");
  const get = sql("SELECT * FROM sso_providers WHERE id = ?");
  const enabledAll = sql("SELECT * FROM sso_providers WHERE enabled = 1 ORDER BY created_at, id");
  const allProviders = sql("SELECT * FROM sso_providers ORDER BY created_at, id");
  const create = sql(`INSERT INTO sso_providers
    (id, workspace_id, protocol, name, enabled, domains, issuer, client_id, client_secret_ref, scopes, idp_entity_id, sso_url, certificate_pem, version, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const update = sql(`UPDATE sso_providers SET
    name = ?, enabled = ?, domains = ?, issuer = ?, client_id = ?, client_secret_ref = ?, scopes = ?,
    idp_entity_id = ?, sso_url = ?, certificate_pem = ?, version = version + 1, updated_at = ?
    WHERE id = ? AND workspace_id = ? AND version = ?`);
  const remove = sql("DELETE FROM sso_providers WHERE workspace_id = ? AND id = ?");
  const claimAssertion = sql(`INSERT INTO saml_assertions (provider_id, assertion_id, expires_at) VALUES (?, ?, ?)
    ON CONFLICT (provider_id, assertion_id) DO UPDATE SET expires_at = excluded.expires_at WHERE saml_assertions.expires_at <= ?`);
  const sweepAssertions = sql("DELETE FROM saml_assertions WHERE expires_at <= ?");

  return repositoryOf<SsoProvidersRepository>(database, {
    list: (workspace) => (list.all(workspace) as unknown as SsoProviderDbRow[]).map(ssoProviderRow),
    get: (id) => {
      const row = get.get(id) as SsoProviderDbRow | undefined;
      return row && ssoProviderRow(row);
    },
    byDomain: (domain, includeDisabled = false) => {
      const normalized = domain.trim().toLowerCase();
      if (!normalized) return [];
      const rows = (includeDisabled ? allProviders.all() : enabledAll.all()) as unknown as SsoProviderDbRow[];
      return rows.map(ssoProviderRow).filter((entry) => entry.domains.includes(normalized));
    },
    create: (entry: StoredSsoProvider) => void create.run(
      entry.id, entry.workspace, entry.protocol, entry.name, entry.enabled ? 1 : 0, JSON.stringify(entry.domains),
      entry.issuer ?? null, entry.clientId ?? null, entry.clientSecretRef ?? null,
      entry.scopes ? JSON.stringify(entry.scopes) : null,
      entry.idpEntityId ?? null, entry.ssoUrl ?? null, entry.certificatePem ?? null,
      entry.version, entry.createdBy, entry.createdAt, entry.updatedAt,
    ),
    update: (entry: StoredSsoProvider, expectedVersion: number) => Number(update.run(
      entry.name, entry.enabled ? 1 : 0, JSON.stringify(entry.domains),
      entry.issuer ?? null, entry.clientId ?? null, entry.clientSecretRef ?? null,
      entry.scopes ? JSON.stringify(entry.scopes) : null,
      entry.idpEntityId ?? null, entry.ssoUrl ?? null, entry.certificatePem ?? null,
      entry.updatedAt, entry.id, entry.workspace, expectedVersion,
    ).changes) > 0,
    remove: (workspace, id) => Number(remove.run(workspace, id).changes) > 0,
    claimAssertion: (providerId, assertionId, expiresAt, now) => Number(claimAssertion.run(providerId, assertionId, expiresAt, now).changes) > 0,
    sweepAssertions: (now) => void sweepAssertions.run(now),
  });
}
