import { administrationLeftOut, type CapabilityDefinition } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/** A registered event type and its availability in this organization. */
export interface CatalogEvent extends EventDefinition { module: string; on: boolean }

/** Public facts about one person's active grant. Credential material never enters the developer catalog. */
export interface OrganizationAppGrant {
  id: string;
  app: string;
  user: { id: string; name: string };
  scopes: string[];
  grantedAt: number;
  usedAt?: number;
}
export interface OrganizationGrantPage { grants: OrganizationAppGrant[]; nextCursor?: string }

const id = { type: "string", minLength: 1 };
const entry = {
  type: "object", required: ["id", "app", "user", "scopes", "grantedAt"], additionalProperties: false,
  properties: {
    id, app: id, user: { type: "object", required: ["id", "name"], additionalProperties: false, properties: { id, name: { type: "string" } } },
    scopes: { type: "array", items: { type: "string" } }, grantedAt: { type: "number" }, usedAt: { type: "number" },
  },
};
const common = { version: 1, execution: "inline", openWorld: false, idempotent: true } as const;
const admin = { ...common, module: "identity", administrative: true, channels: ["http", "cli"], leftOut: administrationLeftOut } as const;

export const developerCapabilities = {
  events: {
    ...common, id: "workspace.eventtype.list", module: "workspace", kind: "query", effect: "none", requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "workspace.catalog" }],
    channels: ["http", "mcp", "cli"], leftOut: { automation: "Lists the event types a flow can start from for the people and programs that define it." },
    description: "Lists the event types declared by this installation with their version, data schema, resource type and whether their module is enabled in the current organization.",
    input: { type: "object", additionalProperties: false, properties: { module: { ...id, description: "Only the events of this module." } } },
    output: { type: "array", items: {
      type: "object", required: ["type", "module", "version", "description", "data", "on"],
      properties: { type: id, module: id, version: { type: "integer" }, description: { type: "string" }, resource: id, data: { type: "object" }, on: { type: "boolean" } },
    } },
  },
  grants: {
    ...admin, id: "identity.grant.list", kind: "query", effect: "none", requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "identity.grant" }],
    description: "Lists the active grants of one OAuth app in the caller's organization, with the person, scopes and times. Continue after the last returned grant using its cursor.",
    input: { type: "object", required: ["app"], additionalProperties: false, properties: { app: id, after: id, limit: { type: "integer", minimum: 1, maximum: 100 } } },
    output: { type: "object", additionalProperties: false, required: ["grants"], properties: { grants: { type: "array", items: entry }, nextCursor: id } },
  },
  revoke: {
    ...admin, id: "identity.grant.revoke", kind: "command", effect: "write", requires: { scopes: ["write"] },
    acts: [{ act: "revoke", resource: "identity.grant" }],
    description: "Revokes one person's OAuth grant in the administrator's current organization. Tokens issued under the grant stop working immediately; other people and organizations keep their own grants.",
    input: { type: "object", additionalProperties: false, required: ["grant", "expectedWorkspace"], properties: { grant: id, expectedWorkspace: id, expectedGrantedAt: { type: "number", description: "When supplied, refuses if the person has since granted the app access again." } } },
    output: { type: "object", required: ["revoked"], additionalProperties: false, properties: { revoked: { type: "boolean" } } },
  },
} satisfies Record<string, CapabilityDefinition>;

export const organizationGrantRevoked = {
  type: "identity.grant.revoked", version: 1, resource: "identity.grant",
  description: "An organization administrator revoked one person's grant to an app in that organization.",
  data: { type: "object", additionalProperties: false, required: ["grant", "app", "user"], properties: { grant: id, app: id, user: id } },
} satisfies EventDefinition;
