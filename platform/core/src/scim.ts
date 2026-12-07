import { API } from "./api.ts";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * Inbound SCIM 2.0 provisioning (BP31; RFC 7643 & RFC 7644 — Okta, Microsoft Entra ID, Google Cloud Identity):
 * scoped per-organization bearer tokens (shown once at creation, stored strictly as SHA-256 hash),
 * standard SCIM 2.0 Users, Enterprise User extension, Groups, ServiceProviderConfig, Schemas, and ResourceTypes
 * endpoints, plus audit and event contracts.
 */

export const SCIM_CONTENT_TYPE = "application/scim+json";

export const scimSchemas = {
  user: "urn:ietf:params:scim:schemas:core:2.0:User",
  enterpriseUser: "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User",
  group: "urn:ietf:params:scim:schemas:core:2.0:Group",
  listResponse: "urn:ietf:params:scim:api:messages:2.0:ListResponse",
  patchOp: "urn:ietf:params:scim:api:messages:2.0:PatchOp",
  error: "urn:ietf:params:scim:api:messages:2.0:Error",
  serviceProviderConfig: "urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig",
  schema: "urn:ietf:params:scim:schemas:core:2.0:Schema",
  resourceType: "urn:ietf:params:scim:schemas:core:2.0:ResourceType",
} as const;

export const SCIM_BASE = `${API}/scim/v2`;

export const scimRoutes = {
  base: SCIM_BASE,
  serviceProviderConfig: `${SCIM_BASE}/ServiceProviderConfig`,
  schemas: `${SCIM_BASE}/Schemas`,
  schema: (id: string) => `${SCIM_BASE}/Schemas/${id}`,
  resourceTypes: `${SCIM_BASE}/ResourceTypes`,
  resourceType: (id: string) => `${SCIM_BASE}/ResourceTypes/${id}`,
  users: `${SCIM_BASE}/Users`,
  user: (id: string) => `${SCIM_BASE}/Users/${id}`,
  groups: `${SCIM_BASE}/Groups`,
  group: (id: string) => `${SCIM_BASE}/Groups/${id}`,
} as const;

/** Resource type for SCIM bearer tokens in grants, events, and audit logs. */
export const SCIM_TOKEN_RESOURCE = "identity.scim.token";
/** Resource type for SCIM-provisioned directory entries in events and audit logs. */
export const SCIM_PROVISIONING_RESOURCE = "identity.scim";

/** Organization-scoped SCIM provisioning settings (BP51 §7.10). */
export const scimSettingKeys = {
  ownsDepartmentTree: "identity.scim.ownsDepartmentTree",
} as const;

/** Audit capability identifiers recorded for inbound SCIM 2.0 mutations. */
export const scimAuditActions = {
  userCreated: "identity.scim.user.create",
  userUpdated: "identity.scim.user.update",
  userDeactivated: "identity.scim.user.deactivate",
  groupCreated: "identity.scim.group.create",
  groupUpdated: "identity.scim.group.update",
  groupDeleted: "identity.scim.group.delete",
  authFailed: "identity.scim.auth.failed",
} as const;

/** A SCIM bearer token as administrators see it: never the raw token or its hash. */
export interface ScimTokenSummary {
  id: string;
  workspace: string;
  name: string;
  /** Non-secret display prefix (e.g. `owscim_ab12cd34`) to identify a token without exposing it. */
  prefix: string;
  createdBy: string;
  createdAt: number;
  lastUsedAt?: number;
  expiresAt?: number;
  revokedAt?: number;
  state: "active" | "revoked" | "expired";
}

/** Returned once when creating a SCIM bearer token. The bearer token is never returned again. */
export interface ScimTokenCreated {
  token: ScimTokenSummary;
  bearerToken: string;
  baseUrl: string;
}

export interface ScimTokenListView {
  baseUrl: string;
  tokens: ScimTokenSummary[];
}

export type ScimFilterOperator = "eq" | "co" | "sw" | "pr";

export interface ScimFilterClause {
  attribute: string;
  operator: ScimFilterOperator;
  value?: string | boolean;
}

/**
 * Parses a subset of RFC 7644 section 3.4.2.2 SCIM filters used by Okta, Microsoft Entra ID, and Google Cloud Identity:
 * simple comparisons (`userName eq "ada@acme.example"`, `externalId eq "ext-1"`, `active eq true`,
 * `emails[type eq "work"].value eq "ada@acme.example"`) and `and`-joined conjunctions.
 * Returns `undefined` when the filter is invalid or unsupported.
 */
function stripOuterParens(input: string): string {
  let text = input.trim();
  while (text.startsWith("(") && text.endsWith(")")) {
    let depth = 0;
    let inQuotes = false;
    let escaped = false;
    let balanced = true;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (escaped) { escaped = false; continue; }
      if (inQuotes) {
        if (ch === "\\") escaped = true;
        else if (ch === "\"") inQuotes = false;
        continue;
      }
      if (ch === "\"") { inQuotes = true; continue; }
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0 && i < text.length - 1) { balanced = false; break; }
        if (depth < 0) { balanced = false; break; }
      }
    }
    if (!balanced || depth !== 0) break;
    text = text.slice(1, -1).trim();
  }
  return text;
}

const SCIM_ATTR_PATTERN = "([A-Za-z](?:[A-Za-z0-9._:-]|\\[[^\\]]+\\])*)";
const SCIM_PR_RE = new RegExp(`^${SCIM_ATTR_PATTERN}\\s+pr$`, "i");
const SCIM_CMP_RE = new RegExp(`^${SCIM_ATTR_PATTERN}\\s+(eq|co|sw)\\s+(.+)$`, "i");

export function parseScimFilter(raw: string): ScimFilterClause[] | undefined {
  const trimmed = stripOuterParens(raw);
  if (!trimmed || trimmed.length > 512) return undefined;
  const parts: string[] = [];
  let depth = 0;
  let inQuotes = false;
  let escaped = false;
  let start = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (escaped) { escaped = false; continue; }
    if (inQuotes) {
      if (ch === "\\") escaped = true;
      else if (ch === "\"") inQuotes = false;
      continue;
    }
    if (ch === "\"") { inQuotes = true; continue; }
    if (ch === "(" || ch === "[") { depth++; continue; }
    if (ch === ")" || ch === "]") { depth--; if (depth < 0) return undefined; continue; }
    if (depth === 0 && /\s/.test(ch)) {
      const slice = trimmed.slice(i);
      const match = /^\s+and\s+/i.exec(slice);
      if (match) {
        parts.push(trimmed.slice(start, i).trim());
        i += match[0].length - 1;
        start = i + 1;
      }
    }
  }
  if (inQuotes || depth !== 0) return undefined;
  parts.push(trimmed.slice(start).trim());
  const clauses: ScimFilterClause[] = [];
  for (let part of parts) {
    part = stripOuterParens(part);
    if (!part) return undefined;
    const prMatch = SCIM_PR_RE.exec(part);
    if (prMatch) {
      clauses.push({ attribute: normalizeFilterAttribute(prMatch[1]), operator: "pr" });
      continue;
    }
    const cmpMatch = SCIM_CMP_RE.exec(part);
    if (!cmpMatch) return undefined;
    const attribute = normalizeFilterAttribute(cmpMatch[1]);
    const operator = cmpMatch[2].toLowerCase() as ScimFilterOperator;
    const rhs = cmpMatch[3].trim();
    if (rhs.startsWith("\"") && rhs.endsWith("\"") && rhs.length >= 2) {
      try {
        const parsed = JSON.parse(rhs) as unknown;
        if (typeof parsed !== "string") return undefined;
        clauses.push({ attribute, operator, value: parsed });
      } catch {
        return undefined;
      }
    } else if (/^(true|false)$/i.test(rhs)) {
      clauses.push({ attribute, operator, value: rhs.toLowerCase() === "true" });
    } else {
      return undefined;
    }
  }
  return clauses.length > 0 ? clauses : undefined;
}

function normalizeFilterAttribute(raw: string): string {
  const collapsed = raw.trim().replace(/\[[^\]]+\]/g, "");
  return collapsed.toLowerCase();
}

const common = {
  version: 1,
  module: "identity",
  execution: "inline",
  openWorld: false,
  administrative: true,
  channels: ["http", "cli"],
  leftOut: administrationLeftOut,
} as const;

const tokenSummarySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "workspace", "name", "prefix", "createdBy", "createdAt", "state"],
  properties: {
    id: { type: "string" },
    workspace: { type: "string" },
    name: { type: "string" },
    prefix: { type: "string", description: "Non-secret token prefix for identification." },
    createdBy: { type: "string" },
    createdAt: { type: "number" },
    lastUsedAt: { type: "number" },
    expiresAt: { type: "number" },
    revokedAt: { type: "number" },
    state: { type: "string", enum: ["active", "revoked", "expired"] },
  },
};

export const scimCapabilities = {
  list: {
    ...common,
    id: "identity.scim.token.list",
    kind: "query",
    effect: "none",
    idempotent: true,
    audited: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: SCIM_TOKEN_RESOURCE }],
    description: "Lists SCIM 2.0 bearer tokens configured for the caller's organization and returns the organization's SCIM 2.0 base URL. Never returns raw bearer tokens or hashes.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["baseUrl", "tokens"],
      properties: {
        baseUrl: { type: "string" },
        tokens: { type: "array", items: tokenSummarySchema },
      },
    },
  },
  create: {
    ...common,
    id: "identity.scim.token.create",
    kind: "command",
    effect: "write",
    idempotent: false,
    oneTimeResult: true,
    audited: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "create", resource: SCIM_TOKEN_RESOURCE, undo: "identity.scim.token.revoke" }],
    description: "Creates a high-entropy SCIM 2.0 bearer token bound strictly to the caller's organization for inbound provisioning from Okta, Microsoft Entra ID, or Google Cloud Identity. The bearer token is returned only once and stored strictly as its SHA-256 hash.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["name"],
      properties: {
        name: { type: "string", minLength: 1, maxLength: 100, description: "Label identifying the connected directory, such as Okta Production." },
        expiresInDays: { type: "integer", minimum: 1, maximum: 730, description: "Optional token lifetime in days (1 to 730)." },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["token", "bearerToken", "baseUrl"],
      properties: {
        token: tokenSummarySchema,
        bearerToken: { type: "string", description: "One-time SCIM bearer token; never shown again." },
        baseUrl: { type: "string" },
      },
    },
  },
  revoke: {
    ...common,
    id: "identity.scim.token.revoke",
    kind: "command",
    effect: "destructive",
    idempotent: true,
    audited: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "revoke", resource: SCIM_TOKEN_RESOURCE, target: "id" }],
    description: "Immediately revokes a SCIM 2.0 bearer token of the caller's organization so future SCIM requests presenting it are rejected with 401.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "string", minLength: 1, description: "The SCIM token id." },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["revoked"],
      properties: {
        revoked: { type: "boolean" },
      },
    },
  },
} satisfies Record<string, CapabilityDefinition>;

export const scimEvents = {
  tokenCreated: {
    type: "identity.scim.token.created",
    version: 1,
    resource: SCIM_TOKEN_RESOURCE,
    description: "An organization administrator created an inbound SCIM 2.0 bearer token.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["tokenId", "name"],
      properties: {
        tokenId: { type: "string" },
        name: { type: "string" },
      },
    },
  },
  tokenRevoked: {
    type: "identity.scim.token.revoked",
    version: 1,
    resource: SCIM_TOKEN_RESOURCE,
    description: "An organization administrator revoked an inbound SCIM 2.0 bearer token.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["tokenId"],
      properties: {
        tokenId: { type: "string" },
      },
    },
  },
  userProvisioned: {
    type: "identity.scim.user.provisioned",
    version: 1,
    resource: SCIM_PROVISIONING_RESOURCE,
    description: "An inbound SCIM 2.0 client provisioned a user into the organization.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["userId", "tokenId"],
      properties: {
        userId: { type: "string" },
        tokenId: { type: "string" },
        externalId: { type: "string" },
      },
    },
  },
  userUpdated: {
    type: "identity.scim.user.updated",
    version: 1,
    resource: SCIM_PROVISIONING_RESOURCE,
    description: "An inbound SCIM 2.0 client updated a user's profile, department, or status.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["userId", "tokenId"],
      properties: {
        userId: { type: "string" },
        tokenId: { type: "string" },
        active: { type: "boolean" },
      },
    },
  },
  userDeactivated: {
    type: "identity.scim.user.deactivated",
    version: 1,
    resource: SCIM_PROVISIONING_RESOURCE,
    description: "An inbound SCIM 2.0 client deactivated a user and revoked their active sessions and app tokens in the organization.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["userId", "tokenId"],
      properties: {
        userId: { type: "string" },
        tokenId: { type: "string" },
      },
    },
  },
  groupSynced: {
    type: "identity.scim.group.synced",
    version: 1,
    resource: SCIM_PROVISIONING_RESOURCE,
    description: "An inbound SCIM 2.0 client created, updated, or deleted a group.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["groupId", "tokenId", "action"],
      properties: {
        groupId: { type: "string" },
        tokenId: { type: "string" },
        action: { type: "string", enum: ["created", "updated", "deleted"] },
      },
    },
  },
} satisfies Record<string, EventDefinition>;
