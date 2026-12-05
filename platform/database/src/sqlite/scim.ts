import type { User } from "@open-workspace/core/api";
import type { ScimRepository, ScimResourceKind, StoredScimMapping, StoredScimToken } from "@open-workspace/identity-server/scim-repository";
import { scimMappingRow, scimTokenRow, type ScimMappingDbRow, type ScimTokenDbRow } from "../schema/accounts.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

interface UserRow { id: string; name: string; email: string | null; picture: string | null }
const person = (row: UserRow | undefined): User | undefined =>
  row && { id: row.id, name: row.name, email: row.email ?? undefined, picture: row.picture ?? undefined };

/* Inbound SCIM 2.0 bearer tokens and externalId mappings, in SQLite (BP31; migration 485). */
export function sqliteScim(database: SqliteDatabase): ScimRepository {
  const sql = (text: string) => database.prepare(text);
  const listTokens = sql("SELECT * FROM identity_scim_tokens WHERE workspace_id = ? ORDER BY created_at DESC, id");
  const getToken = sql("SELECT * FROM identity_scim_tokens WHERE id = ?");
  const createToken = sql(`INSERT INTO identity_scim_tokens
    (id, workspace_id, name, prefix, salt, token_hash, created_by, created_at, last_used_at, expires_at, revoked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const touchToken = sql("UPDATE identity_scim_tokens SET last_used_at = ? WHERE id = ?");
  const revokeToken = sql("UPDATE identity_scim_tokens SET revoked_at = ? WHERE workspace_id = ? AND id = ? AND revoked_at IS NULL");

  const mappingByResource = sql("SELECT * FROM identity_scim_mappings WHERE workspace_id = ? AND resource_type = ? AND resource_id = ?");
  const mappingByExternalId = sql("SELECT * FROM identity_scim_mappings WHERE workspace_id = ? AND resource_type = ? AND external_id = ?");
  const listMappings = sql("SELECT * FROM identity_scim_mappings WHERE workspace_id = ? AND resource_type = ? ORDER BY resource_id");
  const putMapping = sql(`INSERT INTO identity_scim_mappings (workspace_id, resource_type, resource_id, external_id, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, resource_type, resource_id) DO UPDATE SET external_id = excluded.external_id, updated_at = excluded.updated_at`);
  const removeMapping = sql("DELETE FROM identity_scim_mappings WHERE workspace_id = ? AND resource_type = ? AND resource_id = ?");
  const userById = sql("SELECT id, name, email, picture FROM users WHERE id = ?");
  const userByEmail = sql("SELECT id, name, email, picture FROM users WHERE lower(email) = ? ORDER BY created_at, id LIMIT 1");

  return repositoryOf<ScimRepository>(database, {
    listTokens: (workspace) => (listTokens.all(workspace) as unknown as ScimTokenDbRow[]).map(scimTokenRow),
    getToken: (id) => {
      const row = getToken.get(id) as ScimTokenDbRow | undefined;
      return row && scimTokenRow(row);
    },
    createToken: (token: StoredScimToken) => void createToken.run(
      token.id, token.workspace, token.name, token.prefix, token.salt, token.tokenHash,
      token.createdBy, token.createdAt, token.lastUsedAt ?? null, token.expiresAt ?? null, token.revokedAt ?? null,
    ),
    touchToken: (id, at) => void touchToken.run(at, id),
    revokeToken: (workspace, id, revokedAt) => Number(revokeToken.run(revokedAt, workspace, id).changes) > 0,

    mappingByResource: (workspace, resourceType: ScimResourceKind, resourceId) => {
      const row = mappingByResource.get(workspace, resourceType, resourceId) as ScimMappingDbRow | undefined;
      return row && scimMappingRow(row);
    },
    mappingByExternalId: (workspace, resourceType: ScimResourceKind, externalId) => {
      const row = mappingByExternalId.get(workspace, resourceType, externalId) as ScimMappingDbRow | undefined;
      return row && scimMappingRow(row);
    },
    listMappings: (workspace, resourceType: ScimResourceKind) => (listMappings.all(workspace, resourceType) as unknown as ScimMappingDbRow[]).map(scimMappingRow),
    putMapping: (mapping: StoredScimMapping) => void putMapping.run(
      mapping.workspace, mapping.resourceType, mapping.resourceId, mapping.externalId, mapping.updatedAt,
    ),
    removeMapping: (workspace, resourceType: ScimResourceKind, resourceId) => void removeMapping.run(workspace, resourceType, resourceId),
    userById: (id) => person(userById.get(id) as UserRow | undefined),
    userByEmail: (email) => person(userByEmail.get(email.trim().toLowerCase()) as UserRow | undefined),
  });
}
