import type { User } from "@open-workspace/core/api";

/*
 * Storage contract for inbound SCIM 2.0 bearer tokens and externalId resource mappings (BP31; migration 485).
 *
 * Raw bearer tokens are never persisted: only a non-secret display prefix, per-token random salt, and
 * SHA-256 hash are stored, strictly scoped to a single organization (`workspace`).
 */

export type ScimResourceKind = "User" | "Group";

export interface StoredScimToken {
  id: string;
  workspace: string;
  name: string;
  prefix: string;
  salt: string;
  tokenHash: string;
  createdBy: string;
  createdAt: number;
  lastUsedAt?: number;
  expiresAt?: number;
  revokedAt?: number;
}

export interface StoredScimMapping {
  workspace: string;
  resourceType: ScimResourceKind;
  resourceId: string;
  externalId: string;
  updatedAt: number;
}

export interface ScimRepository {
  /** Lists all SCIM tokens for one organization, newest first. */
  listTokens(workspace: string): Promise<StoredScimToken[]>;
  /** Looks up one token by its unique id (for Bearer authentication). */
  getToken(id: string): Promise<StoredScimToken | undefined>;
  /** Stores a newly created SCIM token. */
  createToken(token: StoredScimToken): Promise<void>;
  /** Updates the lastUsedAt timestamp on a token. */
  touchToken(id: string, at: number): Promise<void>;
  /** Immediately revokes a token belonging to `workspace`. Returns whether a row was updated. */
  revokeToken(workspace: string, id: string, revokedAt: number): Promise<boolean>;

  /** Finds a mapping by internal resource id. */
  mappingByResource(workspace: string, resourceType: ScimResourceKind, resourceId: string): Promise<StoredScimMapping | undefined>;
  /** Finds a mapping by IdP externalId within one workspace. */
  mappingByExternalId(workspace: string, resourceType: ScimResourceKind, externalId: string): Promise<StoredScimMapping | undefined>;
  /** Lists all mappings of a resource type in one workspace. */
  listMappings(workspace: string, resourceType: ScimResourceKind): Promise<StoredScimMapping[]>;
  /** Upserts a mapping between internal resource id and externalId within one workspace. */
  putMapping(mapping: StoredScimMapping): Promise<void>;
  /** Deletes a mapping for a removed resource. */
  removeMapping(workspace: string, resourceType: ScimResourceKind, resourceId: string): Promise<void>;
  /** Reads a stored user by id, if present. */
  userById(id: string): Promise<User | undefined>;
  /** Reads a stored user by normalized lowercase email, if present. */
  userByEmail(email: string): Promise<User | undefined>;
  /** Runs reads and writes atomically in one transaction. */
  atomically<T>(work: (store: ScimRepository) => Promise<T>): Promise<T>;
}
