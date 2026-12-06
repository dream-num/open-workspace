import { Ajv, type ValidateFunction } from "ajv";
import { ORGANIZATION_ROLE_SUBJECT } from "./access.ts";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * Organization functional roles, department holders, Workday-style inheritance, approval limits,
 * and Separation of Duties (BP57 Step B; decision 0076; ROL-BP-005 to ROL-BP-007).
 *
 * An organization role carries NO permission by itself. It answers "who serves as Finance partner
 * (or HR partner, Legal, Purchasing) for this department?" Permissions are granted to
 * `organization.role:<id>` through the one authorization service, just like a group.
 */

export { ORGANIZATION_ROLE_SUBJECT };

export const ORGANIZATION_ROLE_RESOURCE = "organization.role";
export const ORG_ROLE_NAME_MAX = 80;
export const ORG_ROLE_DESCRIPTION_MAX = 400;
export const ORG_ROLE_REASON_MAX = 300;
export const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/;

/** Delegation-of-Authority (DoA) approval limit carried on an organization role (used by BP55 chains). */
export interface ApprovalLimit {
  amount: number;
  /** Uppercase ISO 4217 3-letter currency code, e.g. `USD`, `CNY`, `EUR`. */
  currency: string;
}

/** Optional attributes stored on an organization role definition. */
export interface OrganizationRoleAttributes {
  approvalLimit?: ApprovalLimit;
  [key: string]: unknown;
}

/** A functional organization role definition (e.g. Finance partner, HR partner, Legal, Purchasing). */
export interface OrganizationRole {
  id: string;
  workspaceId: string;
  name: string;
  description: string;
  approvalLimit?: ApprovalLimit;
  attributes?: OrganizationRoleAttributes;
  holderCount?: number;
  createdAt: number;
  createdBy: string;
  updatedAt: number;
  version: number;
}

export const organizationRoleScopes = ["department_only", "department_and_below"] as const;
export type OrganizationRoleScope = (typeof organizationRoleScopes)[number];

/** Assignment of a named person as a holder of an organization role at a department or org root (`departmentId: null`). */
export interface OrganizationRoleHolder {
  id: string;
  workspaceId: string;
  roleId: string;
  roleName?: string;
  /** Target department id, or `null` for the organization root default fallback. */
  departmentId: string | null;
  departmentName?: string;
  departmentPath?: string;
  userId: string;
  userName?: string;
  userEmail?: string;
  scope: OrganizationRoleScope;
  createdAt: number;
  createdBy: string;
  updatedAt: number;
}

/** A Separation of Duties (SoD) conflict pair refusing one person from holding both roles in the same department. */
export interface OrganizationRoleConflict {
  id: string;
  workspaceId: string;
  roleAId: string;
  roleAName?: string;
  roleBId: string;
  roleBName?: string;
  reason: string;
  createdAt: number;
  createdBy: string;
}

/** One resolved active holder returned by `organization.role.resolve` and `ORGANIZATION_ROLES.resolveHolders`. */
export interface ResolvedRoleHolder {
  userId: string;
  name: string;
  email?: string;
  assignmentId: string;
  assignedDepartmentId: string | null;
  assignedDepartmentPath?: string;
  scope: OrganizationRoleScope;
}

/** Resolution result for `(roleId, departmentId)` using Workday-style nearest-ancestor inheritance + root fallback. */
export interface ResolvedRoleHolders {
  role: OrganizationRole;
  departmentId: string | null;
  source: "direct" | "inherited" | "root_default" | "none";
  matchedDepartmentId: string | null;
  matchedDepartmentPath?: string;
  approvalLimit?: ApprovalLimit;
  holders: ResolvedRoleHolder[];
}

/** Row result for `organization.role.import.csv`. */
export interface OrgRoleCsvImportRowResult {
  row: number;
  role: string;
  email: string;
  departmentPath: string;
  scope: OrganizationRoleScope;
  action: "assign" | "unchanged" | "error";
  error?: string;
}

/** Result of dry-run or applied CSV import of organization role holders. */
export interface OrgRoleCsvImportResult {
  dryRun: boolean;
  totalRows: number;
  assigned: number;
  unchanged: number;
  errors: number;
  rows: OrgRoleCsvImportRowResult[];
}

// Runtime JSON Schemas

export const approvalLimitSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["amount", "currency"],
  properties: {
    amount: { type: "number", minimum: 0, description: "Maximum monetary amount this role may approve." },
    currency: { type: "string", pattern: "^[A-Z]{3}$", description: "Uppercase ISO 4217 currency code, such as USD or CNY." },
  },
};

export const organizationRoleSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "workspaceId", "name", "description", "createdAt", "createdBy", "updatedAt", "version"],
  properties: {
    id: { type: "string", minLength: 1, description: "Unique organization role id." },
    workspaceId: { type: "string", minLength: 1, description: "Organization id." },
    name: { type: "string", minLength: 1, maxLength: ORG_ROLE_NAME_MAX, description: "Unique role name, such as Finance partner or HR partner." },
    description: { type: "string", maxLength: ORG_ROLE_DESCRIPTION_MAX, description: "Description of the role's function." },
    approvalLimit: approvalLimitSchema,
    attributes: { type: "object", additionalProperties: true, description: "Optional structured attributes carried on the role." },
    holderCount: { type: "integer", minimum: 0, description: "Number of active holder assignments for this role." },
    createdAt: { type: "integer", minimum: 0, description: "Creation timestamp in milliseconds." },
    createdBy: { type: "string", minLength: 1, description: "User id of who created this role." },
    updatedAt: { type: "integer", minimum: 0, description: "Last update timestamp in milliseconds." },
    version: { type: "integer", minimum: 1, description: "Optimistic concurrency version." },
  },
};

export const organizationRoleHolderSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "workspaceId", "roleId", "departmentId", "userId", "scope", "createdAt", "createdBy", "updatedAt"],
  properties: {
    id: { type: "string", minLength: 1, description: "Unique holder assignment id." },
    workspaceId: { type: "string", minLength: 1, description: "Organization id." },
    roleId: { type: "string", minLength: 1, description: "Organization role id." },
    roleName: { type: "string", description: "Display name of the organization role." },
    departmentId: { type: ["string", "null"], description: "Department id, or null for the organization root default." },
    departmentName: { type: "string", description: "Department display name, when assigned to a department." },
    departmentPath: { type: "string", description: "Google-style department display path, or / for organization root." },
    userId: { type: "string", minLength: 1, description: "User id of the role holder." },
    userName: { type: "string", description: "Display name of the role holder." },
    userEmail: { type: "string", description: "Email address of the role holder." },
    scope: { enum: [...organizationRoleScopes], description: "Whether this holder covers only this department or this department and descendants." },
    createdAt: { type: "integer", minimum: 0, description: "Creation timestamp in milliseconds." },
    createdBy: { type: "string", minLength: 1, description: "User id of who created this holder assignment." },
    updatedAt: { type: "integer", minimum: 0, description: "Last update timestamp in milliseconds." },
  },
};

export const organizationRoleConflictSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "workspaceId", "roleAId", "roleBId", "reason", "createdAt", "createdBy"],
  properties: {
    id: { type: "string", minLength: 1, description: "Unique SoD conflict rule id." },
    workspaceId: { type: "string", minLength: 1, description: "Organization id." },
    roleAId: { type: "string", minLength: 1, description: "First conflicting organization role id." },
    roleAName: { type: "string", description: "Display name of the first conflicting role." },
    roleBId: { type: "string", minLength: 1, description: "Second conflicting organization role id." },
    roleBName: { type: "string", description: "Display name of the second conflicting role." },
    reason: { type: "string", maxLength: ORG_ROLE_REASON_MAX, description: "Policy reason for the separation of duties conflict." },
    createdAt: { type: "integer", minimum: 0, description: "Creation timestamp in milliseconds." },
    createdBy: { type: "string", minLength: 1, description: "User id of who created this conflict rule." },
  },
};

export const resolvedRoleHoldersSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["role", "departmentId", "source", "matchedDepartmentId", "holders"],
  properties: {
    role: organizationRoleSchema,
    departmentId: { type: ["string", "null"], description: "Queried department id, or null for organization root." },
    source: { enum: ["direct", "inherited", "root_default", "none"], description: "How the effective holders were resolved." },
    matchedDepartmentId: { type: ["string", "null"], description: "Department id whose holders matched, or null for root default/none." },
    matchedDepartmentPath: { type: "string", description: "Display path of the matched department, or / for root default." },
    approvalLimit: approvalLimitSchema,
    holders: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["userId", "name", "assignmentId", "assignedDepartmentId", "scope"],
        properties: {
          userId: { type: "string", description: "Holder user id." },
          name: { type: "string", description: "Holder display name." },
          email: { type: "string", description: "Holder email address." },
          assignmentId: { type: "string", description: "Underlying holder assignment id." },
          assignedDepartmentId: { type: ["string", "null"], description: "Department id where this holder is assigned, or null for root." },
          assignedDepartmentPath: { type: "string", description: "Display path where this holder is assigned." },
          scope: { enum: [...organizationRoleScopes], description: "Assignment scope." },
        },
      },
    },
  },
};

export const orgRoleCsvImportResultSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["dryRun", "totalRows", "assigned", "unchanged", "errors", "rows"],
  properties: {
    dryRun: { type: "boolean", description: "True when previewed without writing changes." },
    totalRows: { type: "integer", minimum: 0, description: "Total CSV data rows processed." },
    assigned: { type: "integer", minimum: 0, description: "Number of role holder assignments planned or applied." },
    unchanged: { type: "integer", minimum: 0, description: "Number of rows already matching existing assignments." },
    errors: { type: "integer", minimum: 0, description: "Number of rows rejected due to validation or SoD conflicts." },
    rows: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["row", "role", "email", "departmentPath", "scope", "action"],
        properties: {
          row: { type: "integer", minimum: 1 },
          role: { type: "string" },
          email: { type: "string" },
          departmentPath: { type: "string" },
          scope: { enum: [...organizationRoleScopes] },
          action: { enum: ["assign", "unchanged", "error"] },
          error: { type: "string" },
        },
      },
    },
  },
};

let ajvInstance: Ajv | undefined;
function lazyValidator<T>(schema: JsonSchema): (value: unknown) => value is T {
  let compiled: ValidateFunction<T> | undefined;
  return (value: unknown): value is T => {
    compiled ??= (ajvInstance ??= new Ajv()).compile<T>(schema);
    return compiled(value);
  };
}

export const isValidOrganizationRole = lazyValidator<OrganizationRole>(organizationRoleSchema);
export const isValidOrganizationRoleHolder = lazyValidator<OrganizationRoleHolder>(organizationRoleHolderSchema);
export const isValidResolvedRoleHolders = lazyValidator<ResolvedRoleHolders>(resolvedRoleHoldersSchema);

// Capabilities & Events

const base = { version: 1, module: "organization", execution: "inline", openWorld: false } as const;
const directoryChannels = { channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] } } as const;
const adminReadChannels = { channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true, audited: true, requires: { scopes: ["read"] } } as const;
const adminWriteChannels = { channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true, audited: true, requires: { scopes: ["write"] } } as const;

export const orgRoleCapabilities = {
  list: {
    ...base, ...directoryChannels, id: "organization.role.list", kind: "query", effect: "none", idempotent: true,
    acts: [{ act: "read", resource: ORGANIZATION_ROLE_RESOURCE }],
    description: "Lists functional organization roles in the caller's organization (such as Finance partner, HR partner, Legal, Purchasing) along with their descriptions, optional approval limits, and active holder counts. Guests do not see directory roles.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        search: { type: "string", maxLength: 200, description: "Optional case-insensitive filter matching role name or description." },
      },
    },
    output: {
      type: "object", additionalProperties: false, required: ["roles"],
      properties: { roles: { type: "array", items: organizationRoleSchema } },
    },
  },
  get: {
    ...base, ...directoryChannels, id: "organization.role.get", kind: "query", effect: "none", idempotent: true,
    acts: [{ act: "read", resource: ORGANIZATION_ROLE_RESOURCE, target: "id" }],
    description: "Returns a single functional organization role by id, including its approval limit, attributes, and active holder count. Guests do not see directory roles.",
    input: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: { id: { type: "string", minLength: 1, description: "Organization role id." } },
    },
    output: organizationRoleSchema,
  },
  resolve: {
    ...base, ...directoryChannels, id: "organization.role.resolve", kind: "query", effect: "none", idempotent: true,
    acts: [{ act: "read", resource: ORGANIZATION_ROLE_RESOURCE, target: "roleId" }],
    description: "Resolves the effective active holders and approval limit of an organization role for a target department (or organization root) using Workday-style inheritance: direct department holders first, else nearest ancestor with department_and_below, else organization root default. Supports multiple holders and is usable from Flows, approvals, and programs.",
    input: {
      type: "object", additionalProperties: false, required: ["roleId"],
      properties: {
        roleId: { type: "string", minLength: 1, description: "Organization role id to resolve." },
        departmentId: { type: ["string", "null"], description: "Target department id, or null/omitted to resolve the organization root default." },
        userId: { type: "string", minLength: 1, description: "Optional member user id; when departmentId is omitted, resolves using this member's primary department." },
      },
    },
    output: resolvedRoleHoldersSchema,
  },
  create: {
    ...base, ...adminWriteChannels, id: "organization.role.create", kind: "command", effect: "write", idempotent: false,
    acts: [{ act: "create", resource: ORGANIZATION_ROLE_RESOURCE }],
    description: "Creates a new functional organization role definition (such as Finance partner, HR partner, Legal, or Purchasing) with an optional DoA approval limit (amount and currency) and custom attributes.",
    input: {
      type: "object", additionalProperties: false, required: ["name"],
      properties: {
        name: { type: "string", minLength: 1, maxLength: ORG_ROLE_NAME_MAX, description: "Unique display name for the organization role." },
        description: { type: "string", maxLength: ORG_ROLE_DESCRIPTION_MAX, description: "Optional description of the role's function." },
        approvalLimit: { anyOf: [approvalLimitSchema, { type: "null" }], description: "Optional monetary approval limit for DoA chains." },
        attributes: { type: "object", additionalProperties: true, description: "Optional extra structured attributes." },
      },
    },
    output: organizationRoleSchema,
  },
  update: {
    ...base, ...adminWriteChannels, id: "organization.role.update", kind: "command", effect: "write", idempotent: true,
    acts: [{ act: "edit", resource: ORGANIZATION_ROLE_RESOURCE, target: "id" }],
    description: "Updates an organization role's name, description, approval limit, or attributes with optional optimistic concurrency version checking.",
    input: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: {
        id: { type: "string", minLength: 1, description: "Organization role id to update." },
        name: { type: "string", minLength: 1, maxLength: ORG_ROLE_NAME_MAX, description: "Updated display name." },
        description: { type: "string", maxLength: ORG_ROLE_DESCRIPTION_MAX, description: "Updated description." },
        approvalLimit: { anyOf: [approvalLimitSchema, { type: "null" }], description: "Updated monetary approval limit, or null to clear it." },
        attributes: { type: "object", additionalProperties: true, description: "Updated structured attributes." },
        expectedVersion: { type: "integer", minimum: 1, description: "Optional optimistic concurrency version." },
      },
    },
    output: organizationRoleSchema,
  },
  delete: {
    ...base, ...adminWriteChannels, id: "organization.role.delete", kind: "command", effect: "destructive", idempotent: true,
    acts: [{ act: "delete", resource: ORGANIZATION_ROLE_RESOURCE, target: "id" }],
    description: "Deletes a functional organization role along with its holder assignments and separation-of-duties conflict pairs.",
    input: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: { id: { type: "string", minLength: 1, description: "Organization role id to delete." } },
    },
    output: {
      type: "object", additionalProperties: false, required: ["deleted"],
      properties: { deleted: { type: "string", description: "Deleted organization role id." } },
    },
  },
  holderList: {
    ...base, ...adminReadChannels, id: "organization.role.holder.list", kind: "query", effect: "none", idempotent: true,
    acts: [{ act: "read", resource: ORGANIZATION_ROLE_RESOURCE }],
    description: "Lists holder assignments for organization roles in the caller's organization, optionally filtered by roleId, departmentId, or userId.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        roleId: { type: "string", minLength: 1, description: "Optional organization role id filter." },
        departmentId: { type: ["string", "null"], description: "Optional department id filter (null filters root defaults)." },
        userId: { type: "string", minLength: 1, description: "Optional user id filter." },
      },
    },
    output: {
      type: "object", additionalProperties: false, required: ["holders"],
      properties: { holders: { type: "array", items: organizationRoleHolderSchema } },
    },
  },
  holderAssign: {
    ...base, ...adminWriteChannels, id: "organization.role.holder.assign", kind: "command", effect: "write", idempotent: true,
    acts: [{ act: "change_role", resource: ORGANIZATION_ROLE_RESOURCE, target: "roleId" }],
    description: "Assigns an active non-guest member as a holder of an organization role at a specific department (department_only or department_and_below) or at the organization root default (departmentId null). Refuses any assignment that violates Separation of Duties (SoD) conflict rules in an effective department.",
    input: {
      type: "object", additionalProperties: false, required: ["roleId", "userId"],
      properties: {
        roleId: { type: "string", minLength: 1, description: "Organization role id." },
        userId: { type: "string", minLength: 1, description: "Active non-guest member user id." },
        departmentId: { type: ["string", "null"], description: "Target department id, or null/omitted for the organization root default." },
        scope: { enum: [...organizationRoleScopes], description: "department_only or department_and_below (defaults to department_and_below)." },
      },
    },
    output: organizationRoleHolderSchema,
  },
  holderRemove: {
    ...base, ...adminWriteChannels, id: "organization.role.holder.remove", kind: "command", effect: "destructive", idempotent: true,
    acts: [{ act: "revoke", resource: ORGANIZATION_ROLE_RESOURCE, target: "id" }],
    description: "Removes an organization role holder assignment by id, immediately updating role resolution and any access granted through organization.role.",
    input: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: { id: { type: "string", minLength: 1, description: "Holder assignment id to remove." } },
    },
    output: {
      type: "object", additionalProperties: false, required: ["removed"],
      properties: { removed: { type: "string", description: "Removed holder assignment id." } },
    },
  },
  conflictList: {
    ...base, ...adminReadChannels, id: "organization.role.conflict.list", kind: "query", effect: "none", idempotent: true,
    acts: [{ act: "read", resource: ORGANIZATION_ROLE_RESOURCE }],
    description: "Lists all Separation of Duties (SoD) conflicting organization role pairs configured in the caller's organization.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: {
      type: "object", additionalProperties: false, required: ["conflicts"],
      properties: { conflicts: { type: "array", items: organizationRoleConflictSchema } },
    },
  },
  conflictAdd: {
    ...base, ...adminWriteChannels, id: "organization.role.conflict.add", kind: "command", effect: "write", idempotent: true,
    acts: [{ act: "edit", resource: ORGANIZATION_ROLE_RESOURCE }],
    description: "Defines a Separation of Duties (SoD) conflict pair between two organization roles so no person may hold both roles effectively in the same department. Refuses if an existing holder already violates the pair.",
    input: {
      type: "object", additionalProperties: false, required: ["roleAId", "roleBId"],
      properties: {
        roleAId: { type: "string", minLength: 1, description: "First conflicting organization role id." },
        roleBId: { type: "string", minLength: 1, description: "Second conflicting organization role id." },
        reason: { type: "string", maxLength: ORG_ROLE_REASON_MAX, description: "Optional explanation of why these roles conflict." },
      },
    },
    output: organizationRoleConflictSchema,
  },
  conflictRemove: {
    ...base, ...adminWriteChannels, id: "organization.role.conflict.remove", kind: "command", effect: "destructive", idempotent: true,
    acts: [{ act: "delete", resource: ORGANIZATION_ROLE_RESOURCE, target: "id" }],
    description: "Removes a Separation of Duties (SoD) conflict pair by id so the two organization roles are no longer mutually exclusive in the same department, and returns the removed conflict id.",
    input: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: { id: { type: "string", minLength: 1, description: "Conflict rule id to remove." } },
    },
    output: {
      type: "object", additionalProperties: false, required: ["removed"],
      properties: { removed: { type: "string", description: "Removed conflict rule id." } },
    },
  },
  importCsv: {
    ...base, ...adminWriteChannels, id: "organization.role.import.csv", kind: "command", effect: "write", idempotent: false,
    acts: [{ act: "edit", resource: ORGANIZATION_ROLE_RESOURCE }],
    description: "Imports organization role holder assignments from CSV (columns: role, email, optional department_path, optional scope). Supports dryRun preview without mutating data and enforces Separation of Duties (SoD) across existing holders and within the CSV batch.",
    input: {
      type: "object", additionalProperties: false, required: ["csv"],
      properties: {
        csv: { type: "string", minLength: 1, description: "CSV text with header row containing role and email, plus optional department_path (/ for root) and scope (department_only or department_and_below)." },
        dryRun: { type: "boolean", description: "When true (default), previews assignments and errors without saving." },
      },
    },
    output: orgRoleCsvImportResultSchema,
  },
} as const satisfies Record<string, CapabilityDefinition>;

export const orgRoleEvents = {
  roleChanged: {
    type: "organization.role.changed", version: 1, resource: ORGANIZATION_ROLE_RESOURCE,
    description: "A functional organization role was created, updated, or deleted.",
    data: {
      type: "object" as const, required: ["action", "roleId", "name"], additionalProperties: false,
      properties: {
        action: { enum: ["created", "updated", "deleted"], description: "Lifecycle change applied to the organization role." },
        roleId: { type: "string", description: "Organization role id." },
        name: { type: "string", description: "Role name." },
        approvalLimit: approvalLimitSchema,
        version: { type: "integer", description: "Role version after the change." },
      },
    },
  },
  holderChanged: {
    type: "organization.role.holder.changed", version: 1, resource: ORGANIZATION_ROLE_RESOURCE,
    description: "An organization role holder assignment was created, updated, or removed.",
    data: {
      type: "object" as const, required: ["action", "assignmentId", "roleId", "userId"], additionalProperties: false,
      properties: {
        action: { enum: ["assigned", "removed"], description: "Whether the holder was assigned or removed." },
        assignmentId: { type: "string", description: "Holder assignment id." },
        roleId: { type: "string", description: "Organization role id." },
        departmentId: { type: ["string", "null"], description: "Assigned department id, or null for root default." },
        userId: { type: "string", description: "Holder user id." },
        scope: { enum: [...organizationRoleScopes], description: "Assignment scope." },
      },
    },
  },
  conflictChanged: {
    type: "organization.role.conflict.changed", version: 1, resource: ORGANIZATION_ROLE_RESOURCE,
    description: "A Separation of Duties conflict pair between two organization roles was added or removed.",
    data: {
      type: "object" as const, required: ["action", "conflictId", "roleAId", "roleBId"], additionalProperties: false,
      properties: {
        action: { enum: ["added", "removed"], description: "Whether the conflict pair was added or removed." },
        conflictId: { type: "string", description: "Conflict pair id." },
        roleAId: { type: "string", description: "First conflicting role id." },
        roleBId: { type: "string", description: "Second conflicting role id." },
      },
    },
  },
} as const satisfies Record<string, EventDefinition>;
