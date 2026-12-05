import type { User } from "@open-workspace/core/api";
import type { ScimRepository, ScimResourceKind, StoredScimMapping, StoredScimToken } from "@open-workspace/identity-server/scim-repository";
import { scimMappingRow, scimTokenRow, type ScimMappingDbRow, type ScimTokenDbRow } from "../schema/accounts.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

interface UserRow { id: string; name: string; email: string | null; picture: string | null }
const person = (row: UserRow | undefined): User | undefined =>
  row && { id: row.id, name: row.name, email: row.email ?? undefined, picture: row.picture ?? undefined };

/* Inbound SCIM 2.0 bearer tokens and externalId mappings, in PostgreSQL (BP31; migration 485). */
export function postgresScim(database: PostgresDatabase): ScimRepository {
  return repositoryOf<ScimRepository>(database, {
    listTokens: async (on, workspace) => (await on.query<ScimTokenDbRow>(
      "SELECT * FROM identity_scim_tokens WHERE workspace_id = $1 ORDER BY created_at DESC, id", [workspace],
    )).rows.map(scimTokenRow),
    async getToken(on, id) {
      const row = (await on.query<ScimTokenDbRow>("SELECT * FROM identity_scim_tokens WHERE id = $1", [id])).rows[0];
      return row && scimTokenRow(row);
    },
    async createToken(on, token: StoredScimToken) {
      await on.query(`INSERT INTO identity_scim_tokens
        (id, workspace_id, name, prefix, salt, token_hash, created_by, created_at, last_used_at, expires_at, revoked_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`, [
        token.id, token.workspace, token.name, token.prefix, token.salt, token.tokenHash,
        token.createdBy, token.createdAt, token.lastUsedAt ?? null, token.expiresAt ?? null, token.revokedAt ?? null,
      ]);
    },
    async touchToken(on, id, at) {
      await on.query("UPDATE identity_scim_tokens SET last_used_at = $1 WHERE id = $2", [at, id]);
    },
    async revokeToken(on, workspace, id, revokedAt) {
      const done = await on.query(
        "UPDATE identity_scim_tokens SET revoked_at = $1 WHERE workspace_id = $2 AND id = $3 AND revoked_at IS NULL",
        [revokedAt, workspace, id],
      );
      return (done.rowCount ?? 0) > 0;
    },

    async mappingByResource(on, workspace, resourceType: ScimResourceKind, resourceId) {
      const row = (await on.query<ScimMappingDbRow>(
        "SELECT * FROM identity_scim_mappings WHERE workspace_id = $1 AND resource_type = $2 AND resource_id = $3",
        [workspace, resourceType, resourceId],
      )).rows[0];
      return row && scimMappingRow(row);
    },
    async mappingByExternalId(on, workspace, resourceType: ScimResourceKind, externalId) {
      const row = (await on.query<ScimMappingDbRow>(
        "SELECT * FROM identity_scim_mappings WHERE workspace_id = $1 AND resource_type = $2 AND external_id = $3",
        [workspace, resourceType, externalId],
      )).rows[0];
      return row && scimMappingRow(row);
    },
    listMappings: async (on, workspace, resourceType: ScimResourceKind) => (await on.query<ScimMappingDbRow>(
      "SELECT * FROM identity_scim_mappings WHERE workspace_id = $1 AND resource_type = $2 ORDER BY resource_id",
      [workspace, resourceType],
    )).rows.map(scimMappingRow),
    async putMapping(on, mapping: StoredScimMapping) {
      await on.query(`INSERT INTO identity_scim_mappings (workspace_id, resource_type, resource_id, external_id, updated_at)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (workspace_id, resource_type, resource_id) DO UPDATE SET external_id = excluded.external_id, updated_at = excluded.updated_at`, [
        mapping.workspace, mapping.resourceType, mapping.resourceId, mapping.externalId, mapping.updatedAt,
      ]);
    },
    async removeMapping(on, workspace, resourceType: ScimResourceKind, resourceId) {
      await on.query(
        "DELETE FROM identity_scim_mappings WHERE workspace_id = $1 AND resource_type = $2 AND resource_id = $3",
        [workspace, resourceType, resourceId],
      );
    },
    userById: async (on, id) => person((await on.query<UserRow>("SELECT id, name, email, picture FROM users WHERE id = $1", [id])).rows[0]),
    userByEmail: async (on, email) => person((await on.query<UserRow>("SELECT id, name, email, picture FROM users WHERE lower(email) = $1 ORDER BY created_at, id LIMIT 1", [email.trim().toLowerCase()])).rows[0]),
  }, { lock: "identity" });
}
