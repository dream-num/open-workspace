import { administrationLeftOut, type CapabilityDefinition } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/** The directory identity shown with an explicit group administrator assignment. */
export interface GroupAdministrator { userId: string; name: string; email?: string }
export interface AdministeredGroup { id: string; name: string }
export interface GroupAdministratorChange { groupId: string; userId: string }

const id = { type: "string", minLength: 1 };
const group = { type: "object", additionalProperties: false, required: ["groupId"], properties: { groupId: id } } as const;
const assignment = {
  type: "object", additionalProperties: false, required: ["groupId", "userId"], properties: { groupId: id, userId: id },
} as const;
const changed = { type: "object", additionalProperties: false, required: ["changed"], properties: { changed: { type: "boolean" } } };
const base = {
  module: "organization", version: 1, channels: ["http", "cli"], leftOut: administrationLeftOut,
  administrative: true, execution: "inline", openWorld: false, idempotent: true,
} as const;
const command = { ...base, kind: "command", effect: "write", requires: { scopes: ["write"] }, input: assignment, output: changed } as const;
const query = { ...base, kind: "query", effect: "none", requires: { scopes: ["read"] } } as const;

export const groupAdminCapabilities = {
  add: {
    ...command, id: "organization.group.admin.add",
    acts: [{ act: "change_role", resource: "organization.group", reaches: ["people"], undo: "organization.group.admin.remove" }],
    description: "Grants an active organization member administration of the named group. Requires an organization administrator. Returns whether the assignment changed.",
  },
  remove: {
    ...command, id: "organization.group.admin.remove",
    acts: [{ act: "change_role", resource: "organization.group", undo: "organization.group.admin.add" }],
    description: "Revokes the named person's administration of one group. Requires an organization administrator. Returns whether the assignment changed.",
  },
  list: {
    ...query, id: "organization.group.admin.list", acts: [{ act: "read", resource: "organization.group" }], input: group,
    description: "Lists the administrators of one group. Available to administrators of the organization or the named group.",
    output: { type: "array", items: { type: "object", additionalProperties: false, required: ["userId", "name"],
      properties: { userId: id, name: { type: "string" }, email: { type: "string" } } } },
  },
  groups: {
    ...query, id: "organization.group.admin.groups", acts: [{ act: "read", resource: "organization.group" }],
    description: "Lists the groups that the current person has been explicitly assigned to administer in this organization.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: { type: "array", items: { type: "object", additionalProperties: false, required: ["id", "name"],
      properties: { id, name: { type: "string" } } } },
  },
} satisfies Record<string, CapabilityDefinition>;

export const groupAdminEvents = {
  added: {
    type: "organization.group.admin.added", version: 1, resource: "organization.group",
    description: "An organization administrator granted a member administration of the named group.", data: assignment,
  },
  removed: {
    type: "organization.group.admin.removed", version: 1, resource: "organization.group",
    description: "An organization administrator revoked a member's administration of the named group.", data: assignment,
  },
} satisfies Record<string, EventDefinition>;
