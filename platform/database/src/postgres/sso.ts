import type { SsoProvidersRepository, StoredSsoProvider } from "@open-workspace/identity-server/sso-repository";
import { ssoProviderRow, type SsoProviderDbRow } from "../schema/accounts.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

/* Organization-managed SSO providers (OIDC and SAML 2.0 SP) and assertion replay cache, in PostgreSQL (BP18, ADP-060). */
export function postgresSso(database: PostgresDatabase): SsoProvidersRepository {
  return repositoryOf<SsoProvidersRepository>(database, {
    list: async (on, workspace) => (await on.query<SsoProviderDbRow>(
      "SELECT * FROM sso_providers WHERE workspace_id = $1 ORDER BY created_at, id", [workspace],
    )).rows.map(ssoProviderRow),
    async get(on, id) {
      const row = (await on.query<SsoProviderDbRow>("SELECT * FROM sso_providers WHERE id = $1", [id])).rows[0];
      return row && ssoProviderRow(row);
    },
    async byDomain(on, domain, includeDisabled = false) {
      const normalized = domain.trim().toLowerCase();
      if (!normalized) return [];
      const query = includeDisabled
        ? "SELECT * FROM sso_providers ORDER BY created_at, id"
        : "SELECT * FROM sso_providers WHERE enabled = 1 ORDER BY created_at, id";
      return (await on.query<SsoProviderDbRow>(query))
        .rows.map(ssoProviderRow)
        .filter((entry) => entry.domains.includes(normalized));
    },
    async create(on, entry: StoredSsoProvider) {
      await on.query(`INSERT INTO sso_providers
        (id, workspace_id, protocol, name, enabled, domains, issuer, client_id, client_secret_ref, scopes, idp_entity_id, sso_url, certificate_pem, version, created_by, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`, [
        entry.id, entry.workspace, entry.protocol, entry.name, entry.enabled ? 1 : 0, JSON.stringify(entry.domains),
        entry.issuer ?? null, entry.clientId ?? null, entry.clientSecretRef ?? null,
        entry.scopes ? JSON.stringify(entry.scopes) : null,
        entry.idpEntityId ?? null, entry.ssoUrl ?? null, entry.certificatePem ?? null,
        entry.version, entry.createdBy, entry.createdAt, entry.updatedAt,
      ]);
    },
    async update(on, entry: StoredSsoProvider, expectedVersion: number) {
      const done = await on.query(`UPDATE sso_providers SET
        name = $1, enabled = $2, domains = $3, issuer = $4, client_id = $5, client_secret_ref = $6, scopes = $7,
        idp_entity_id = $8, sso_url = $9, certificate_pem = $10, version = version + 1, updated_at = $11
        WHERE id = $12 AND workspace_id = $13 AND version = $14`, [
        entry.name, entry.enabled ? 1 : 0, JSON.stringify(entry.domains),
        entry.issuer ?? null, entry.clientId ?? null, entry.clientSecretRef ?? null,
        entry.scopes ? JSON.stringify(entry.scopes) : null,
        entry.idpEntityId ?? null, entry.ssoUrl ?? null, entry.certificatePem ?? null,
        entry.updatedAt, entry.id, entry.workspace, expectedVersion,
      ]);
      return (done.rowCount ?? 0) > 0;
    },
    async remove(on, workspace, id) {
      const done = await on.query("DELETE FROM sso_providers WHERE workspace_id = $1 AND id = $2", [workspace, id]);
      return (done.rowCount ?? 0) > 0;
    },
    async claimAssertion(on, providerId, assertionId, expiresAt, now) {
      const done = await on.query(`INSERT INTO saml_assertions (provider_id, assertion_id, expires_at) VALUES ($1, $2, $3)
        ON CONFLICT (provider_id, assertion_id) DO UPDATE SET expires_at = excluded.expires_at WHERE saml_assertions.expires_at <= $4`,
      [providerId, assertionId, expiresAt, now]);
      return (done.rowCount ?? 0) > 0;
    },
    async sweepAssertions(on, now) {
      await on.query("DELETE FROM saml_assertions WHERE expires_at <= $1", [now]);
    },
  }, { lock: "identity" });
}
