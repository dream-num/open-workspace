import { Ajv, type ValidateFunction } from "ajv";
import { administrationLeftOut, type CapabilityAct, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import { adminScopeTargetSchema, delegatableAdminPrivileges, type AdminScopeTarget } from "./departments.ts";
import type { EventDefinition } from "./event.ts";

/*
 * Privilege catalog and admin roles (BP57 Step A; decision 0076; ROL-BP-001 to ROL-BP-004):
 * - Every server module declares its administrative privileges in its manifest (`AdminPrivilegeDefinition`).
 * - Eight read-only prebuilt admin roles (`Super administrator`, `User management`, `Groups`, `Help desk`,
 *   `Security`, `Services`, `Audit reader`, `Department administrator`) plus custom admin roles assembled
 *   from any declared subset of privileges.
 * - Scoped role assignments bind a prebuilt or custom role to a user or group over the whole organization
 *   or over specific departments (`includeDescendants`).
 */

export const ADMIN_ROLE_RESOURCE = "admin.role";
export const ADMIN_ROLE_ASSIGNMENT_RESOURCE = "admin.role.assignment";

/** Well-known privilege IDs referenced by client Admin navigation guards. */
export const adminPrivilegeIds = {
  adminDecisionsManage: "admin.decisions.manage",
  adminEmergencyStopManage: "admin.emergencystop.manage",
  adminIncidentsManage: "admin.incidents.manage",
  adminRetentionManage: "admin.retention.manage",
  adminRolesManage: "admin.roles.manage",
  adminReportsRead: "admin.reports.read",
  adminSecurityManage: "admin.security.manage",
  adminServicesManage: "admin.services.manage",
  adminSettingsManage: "admin.settings.manage",
  adminSetupManage: "admin.setup.manage",
  adminStorageManage: "admin.storage.manage",
  adminTasksManage: "admin.tasks.manage",
  approvalsTemplatesManage: "approvals.templates.manage",
  auditRead: "audit.read",
  authorizationDecisionRightsManage: "authorization.decisionRights.manage",
  authorizationReviewRead: "authorization.review.read",
  automationConnectionsManage: "automation.connections.manage",
  automationFlowsManage: "automation.flows.manage",
  calendarProvidersManage: "calendar.providers.manage",
  chatPolicyManage: "chat.policy.manage",
  copilotAgentsManage: "copilot.agents.manage",
  mailPolicyManage: "mail.policy.manage",
  modelsAssetsManage: "models.assets.manage",
  modelsBudgetManage: "models.budget.manage",
  modelsConnectionsManage: "models.connections.manage",
  modelsDisclosureManage: "models.disclosure.manage",
  modelsFeaturesManage: "models.features.manage",
  modelsLearningManage: "models.learning.manage",
  modelsProcessManage: "models.process.manage",
  modelsReleasePromote: "models.release.promote",
  modelsTraceRead: "models.trace.read",
  notificationsAttentionAdmin: "notifications.attention.admin",
  organizationPrivacyManage: "organization.privacy.manage",
  organizationRolesManage: "organization.roles.manage",
  workspaceServicesManage: "workspace.services.manage",
} as const;

export const PRIVILEGE_ID_PATTERN = /^[a-z][a-z0-9]*(?:\.[a-z][a-zA-Z0-9]*)+$/;

export const ADMIN_ROLE_NAME_MAX = 80;
export const ADMIN_ROLE_DESCRIPTION_MAX = 400;

/**
 * One administrative privilege declared by a server module in its manifest (`ROL-BP-001`).
 * `scripts/capabilities.mjs` verifies that every administrative capability is covered by at least
 * one declared privilege and that privilege IDs are unique and well-formed.
 */
export interface AdminPrivilegeDefinition {
  /** Unique privilege id, such as `chat.policy.manage`, `drive.sharing.manage`, `audit.read`, `models.budget.manage`, or BP51's `people.manage`. */
  id: string;
  /** Declaring module id (filled from `manifest.id` when registered on a module manifest). */
  module?: string;
  /** Short human-readable display name shown in the Admin role privilege picker. */
  name?: string;
  /** Clear English description of what this privilege allows. */
  description: string;
  /** Grant acts covered by this privilege (e.g. `["read", "edit"]`, or `["*"]` for all acts on its resource kinds). */
  acts: readonly string[];
  /** Grant resource kinds covered by this privilege (e.g. `["chat.conversation", "workspace.module"]`, or `["*"]`). */
  resourceKinds: readonly string[];
  /** Whether this privilege can be assigned scoped to departments (`true`) or is organization-wide only (`false`). */
  departmentScopable: boolean;
  /** Optional setting key prefixes governed by this privilege in `admin.setting.*` (e.g. `["chat."]`, `["files.", "authorization."]`, or `["*"]`). */
  settingPrefixes?: readonly string[];
  /** Optional explicit capability ids covered by this privilege (for cross-module or shared-resource capabilities). */
  capabilities?: readonly string[];
  /** When true, privilege matches capabilities in any module whose acts/resourceKinds match (used by cross-module platform privileges). */
  crossModule?: boolean;
  /** When true, this privilege requires deployment-level `admin` scope and cannot be granted via organization custom roles. */
  deploymentOnly?: boolean;
}

/** Normalized catalog entry returned by `admin.privileges.list`. */
export interface AdminPrivilegeCatalogEntry extends AdminPrivilegeDefinition {
  module: string;
  name: string;
}

/** The eight immutable read-only prebuilt administrator role ids (`ROL-BP-002`). */
export const prebuiltAdminRoleIds = [
  "prebuilt:super_admin",
  "prebuilt:user_management",
  "prebuilt:groups",
  "prebuilt:help_desk",
  "prebuilt:security",
  "prebuilt:services",
  "prebuilt:audit_reader",
  "prebuilt:department_admin",
] as const;
export type PrebuiltAdminRoleId = (typeof prebuiltAdminRoleIds)[number];

export const SUPER_ADMIN_ROLE_ID: PrebuiltAdminRoleId = "prebuilt:super_admin";
export const DEPARTMENT_ADMIN_ROLE_ID: PrebuiltAdminRoleId = "prebuilt:department_admin";

export function isPrebuiltAdminRoleId(id: string): id is PrebuiltAdminRoleId {
  return (prebuiltAdminRoleIds as readonly string[]).includes(id);
}

/** Immutable definition of a prebuilt admin role. */
export interface PrebuiltAdminRoleDefinition {
  id: PrebuiltAdminRoleId;
  name: string;
  description: string;
  /** When true, automatically grants every non-deployment-only privilege in the catalog. */
  allPrivileges?: true;
  /** Explicit privilege ids granted when `allPrivileges` is not true. */
  privileges: readonly string[];
  /** Whether assignments of this role may be scoped to specific departments. */
  departmentScopable: boolean;
}

/** The eight read-only prebuilt admin roles (`ROL-BP-002`, A.3.1). */
export const prebuiltAdminRoles: readonly PrebuiltAdminRoleDefinition[] = [
  {
    id: "prebuilt:super_admin",
    name: "Super administrator",
    description: "Holds every organization administrative privilege across all modules, settings, roles, and data.",
    allPrivileges: true,
    privileges: [],
    departmentScopable: false,
  },
  {
    id: "prebuilt:user_management",
    name: "User management",
    description: "Manages organization members, invitations, profiles, departments, organization roles, and directory settings.",
    privileges: [
      "people.manage",
      "departments.manage",
      "departments.membership",
      "organization.directory.manage",
      "organization.roles.manage",
    ],
    departmentScopable: false,
  },
  {
    id: "prebuilt:groups",
    name: "Groups",
    description: "Creates, edits, deletes, and manages organization groups, memberships, and preset sharing target audiences.",
    privileges: [
      "organization.groups.manage",
      "groups.department",
    ],
    departmentScopable: false,
  },
  {
    id: "prebuilt:help_desk",
    name: "Help desk",
    description: "Supports members with active sessions, sign-in recovery, and member profile assistance.",
    privileges: [
      "identity.sessions.manage",
      "people.manage",
    ],
    departmentScopable: true,
  },
  {
    id: "prebuilt:security",
    name: "Security",
    description: "Manages security posture, alerts, SSO, SCIM, trusted domains, retention, legal holds, apps, service accounts, data exports, admin roles, and audit logs.",
    privileges: [
      "admin.security.manage",
      "admin.emergencystop.manage",
      "admin.incidents.manage",
      "admin.retention.manage",
      "admin.decisions.manage",
      "admin.export.manage",
      "admin.roles.manage",
      "admin.access.read",
      "authorization.grants.read",
      "authorization.review.read",
      "authorization.decisionRights.manage",
      "audit.read",
      "identity.sso.manage",
      "identity.scim.manage",
      "identity.apps.manage",
      "identity.serviceaccounts.manage",
      "identity.sessions.manage",
      "identity.transport.read",
      "organization.privacy.manage",
      "organization.trusteddomains.manage",
    ],
    departmentScopable: false,
  },
  {
    id: "prebuilt:services",
    name: "Services",
    description: "Configures workspace apps and services including Drive, Office, Chat, Mail, Calendar, Contacts, Sites, Automation, Copilot, Models, Knowledge, Localization, and Regions.",
    privileges: [
      "workspace.services.manage",
      "admin.settings.manage",
      "admin.incidents.manage",
      "admin.brand.manage",
      "admin.storage.manage",
      "admin.indexing.manage",
      "admin.setup.manage",
      "drive.sharing.manage",
      "drive.drives.manage",
      "drive.labels.manage",
      "office.templates.manage",
      "chat.policy.manage",
      "chat.spaces.manage",
      "mail.policy.manage",
      "mail.mailboxes.manage",
      "mail.import.manage",
      "calendar.resources.manage",
      "calendar.providers.manage",
      "contacts.external.manage",
      "sites.home.manage",
      "forms.policy.manage",
      "automation.flows.manage",
      "automation.connections.manage",
      "approvals.templates.manage",
      "admin.decisions.manage",
      "copilot.agents.manage",
      "copilot.skills.manage",
      "models.connections.manage",
      "models.disclosure.manage",
      "models.budget.manage",
      "models.features.manage",
      "models.learning.manage",
      "models.release.promote",
      "models.process.manage",
      "models.assets.manage",
      "knowledge.ontology.manage",
      "localization.packs.manage",
      "region.residency.manage",
      "outbound.mail.manage",
    ],
    departmentScopable: false,
  },
  {
    id: "prebuilt:audit_reader",
    name: "Audit reader",
    description: "Reads and exports audit logs, trends, app adoption reports, activity reports, and workspace events without modifying configuration.",
    privileges: [
      "audit.read",
      "admin.reports.read",
      "admin.events.read",
      "admin.access.read",
      "authorization.grants.read",
      "authorization.review.read",
    ],
    departmentScopable: false,
  },
  {
    id: "prebuilt:department_admin",
    name: "Department administrator",
    description: "Delegated department administration covering BP51's nine department-scopable privileges and department-scoped decision rights.",
    privileges: [...delegatableAdminPrivileges, "authorization.decisionRights.manage"],
    departmentScopable: true,
  },
];

/** An admin role (prebuilt or custom) as returned over the API. */
export interface AdminRole {
  id: string;
  workspaceId?: string;
  name: string;
  description: string;
  prebuilt: boolean;
  allPrivileges?: boolean;
  privileges: string[];
  departmentScopable: boolean;
  createdAt?: number;
  createdBy?: string;
  updatedAt?: number;
  version: number;
}

export const adminRoleScopeKinds = ["organization", "department"] as const;
export type AdminRoleScopeKind = (typeof adminRoleScopeKinds)[number];

/** Scoped assignment of a prebuilt or custom admin role to a user or group (`ROL-BP-003`). */
export interface AdminRoleAssignment {
  id: string;
  workspaceId: string;
  roleId: string;
  roleName?: string;
  rolePrebuilt?: boolean;
  principalKind: "user" | "group";
  principalId: string;
  principalName?: string;
  principalEmail?: string;
  scopeKind: AdminRoleScopeKind;
  scopes: AdminScopeTarget[];
  /** Present only for upgraded legacy `workspace_admin_scopes` bindings with a narrowed subset of `Department administrator` privileges. */
  privilegesOverride?: string[];
  /** Effective privilege ids granted by this assignment (resolved from role or override). */
  effectivePrivileges?: string[];
  createdAt: number;
  createdBy: string;
  updatedAt: number;
  version: number;
}

/** One active administrative role standing returned by `admin.me` (SR-I.2, Part O.1). */
export interface AdminMeRoleEntry {
  assignmentId?: string;
  roleId: string;
  roleName: string;
  prebuilt: boolean;
  source: "workspace_role" | "direct" | "group";
  viaGroupId?: string;
  viaGroupName?: string;
  scopeKind: AdminRoleScopeKind;
  scopes: AdminScopeTarget[];
  privileges: string[];
}

/** Caller's effective administrative standing returned by `admin.me` (SR-I.2, Part O.1/O.6). */
export interface AdminMeResult {
  workspace: string;
  userId: string;
  workspaceRole: string;
  isUnrestrictedAdmin: boolean;
  hasAnyAdminAccess: boolean;
  /** Declared privileges the caller holds across the entire organization. */
  orgWidePrivileges: string[];
  /** Union of all declared privileges the caller holds (organization-wide or department-scoped). */
  privileges: string[];
  /** Department scopes grouped per privilege for department-scoped grants. */
  departmentScopes: { privilege: string; scopes: AdminScopeTarget[] }[];
  /** Effective admin roles held by the caller, including baseline owner/admin standing and scoped assignments. */
  roles: AdminMeRoleEntry[];
}

/** One active person holding a queried administrative privilege returned by `admin.whoCan` (SR-I.2, Part O.6). */
export interface AdminWhoCanHolder {
  userId: string;
  name: string;
  email?: string;
  workspaceRole: string;
  scopeKind: AdminRoleScopeKind;
  scopes: AdminScopeTarget[];
  via: {
    source: "workspace_role" | "direct" | "group";
    roleId: string;
    roleName: string;
    assignmentId?: string;
    groupId?: string;
    groupName?: string;
  }[];
}

/** Result of `admin.whoCan`: every active person who holds a privilege in the organization or department (SR-I.2, Part O.6). */
export interface AdminWhoCanResult {
  workspace: string;
  privilege: string;
  departmentId?: string;
  holders: AdminWhoCanHolder[];
}

/**
 * Pure coverage check shared between the runtime capability pipeline and `scripts/capabilities.mjs`:
 * returns true if `privilege` covers every `{ act, resource }` declared on `capability`.
 */
export function privilegeCoversCapability(
  privilege: Pick<AdminPrivilegeDefinition, "module" | "acts" | "resourceKinds" | "capabilities" | "crossModule">,
  capability: { id: string; module: string; acts: readonly CapabilityAct[] },
): boolean {
  if (privilege.capabilities && privilege.capabilities.length > 0) {
    if (privilege.capabilities.includes(capability.id)) return true;
  }
  const sameModule = !privilege.module || privilege.module === capability.module;
  if (!sameModule && !privilege.crossModule) return false;
  if (!capability.acts.length) return false;
  return capability.acts.every(({ act, resource }) => {
    const actMatch = privilege.acts.includes("*") || privilege.acts.includes(act);
    const resMatch = privilege.resourceKinds.includes("*") || privilege.resourceKinds.includes(resource);
    return actMatch && resMatch;
  });
}

/** Returns true if `privilege` governs the configuration setting `settingKey` (used by `admin.setting.*`). */
export function privilegeCoversSettingKey(
  privilege: Pick<AdminPrivilegeDefinition, "settingPrefixes">,
  settingKey: string,
): boolean {
  if (!privilege.settingPrefixes || privilege.settingPrefixes.length === 0) return false;
  return privilege.settingPrefixes.some((prefix) => prefix === "*" || settingKey === prefix || settingKey.startsWith(prefix));
}

// Runtime JSON Schemas

export const adminPrivilegeSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "module", "name", "description", "acts", "resourceKinds", "departmentScopable"],
  properties: {
    id: { type: "string", minLength: 1, description: "Unique declared privilege id, such as chat.policy.manage or audit.read." },
    module: { type: "string", minLength: 1, description: "Module that declares this privilege." },
    name: { type: "string", minLength: 1, description: "Human-readable name of this privilege." },
    description: { type: "string", minLength: 1, description: "What this privilege allows an administrator to do." },
    acts: { type: "array", items: { type: "string" }, description: "Capability acts covered by this privilege." },
    resourceKinds: { type: "array", items: { type: "string" }, description: "Capability resource kinds covered by this privilege." },
    departmentScopable: { type: "boolean", description: "Whether this privilege can be scoped to departments." },
    settingPrefixes: { type: "array", items: { type: "string" }, description: "Setting key prefixes governed by this privilege." },
    capabilities: { type: "array", items: { type: "string" }, description: "Explicit capability ids covered by this privilege." },
    crossModule: { type: "boolean", description: "Whether this privilege spans capabilities across modules." },
    deploymentOnly: { type: "boolean", description: "Whether this privilege requires deployment-level admin scope." },
  },
};

export const adminRoleSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "name", "description", "prebuilt", "privileges", "departmentScopable", "version"],
  properties: {
    id: { type: "string", minLength: 1, description: "Unique admin role id (prebuilt:* for read-only built-in roles, UUID for custom roles)." },
    workspaceId: { type: "string", minLength: 1, description: "Organization id for custom roles." },
    name: { type: "string", minLength: 1, maxLength: ADMIN_ROLE_NAME_MAX, description: "Display name of the admin role." },
    description: { type: "string", maxLength: ADMIN_ROLE_DESCRIPTION_MAX, description: "Description of what this admin role permits." },
    prebuilt: { type: "boolean", description: "True for immutable built-in roles; false for organization custom roles." },
    allPrivileges: { type: "boolean", description: "True when the role automatically includes every organization privilege in the catalog." },
    privileges: { type: "array", items: { type: "string", minLength: 1 }, description: "Declared privilege ids granted by this role." },
    departmentScopable: { type: "boolean", description: "True when every privilege in this role may be scoped to departments." },
    createdAt: { type: "integer", minimum: 0, description: "Creation timestamp in milliseconds." },
    createdBy: { type: "string", description: "User id of who created the custom role." },
    updatedAt: { type: "integer", minimum: 0, description: "Last modification timestamp in milliseconds." },
    version: { type: "integer", minimum: 1, description: "Optimistic concurrency version." },
  },
};

export const adminRoleAssignmentSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "workspaceId", "roleId", "principalKind", "principalId", "scopeKind", "scopes", "createdAt", "createdBy", "updatedAt", "version"],
  properties: {
    id: { type: "string", minLength: 1, description: "Unique role assignment id." },
    workspaceId: { type: "string", minLength: 1, description: "Organization id." },
    roleId: { type: "string", minLength: 1, description: "Assigned prebuilt or custom admin role id." },
    roleName: { type: "string", description: "Display name of the assigned admin role." },
    rolePrebuilt: { type: "boolean", description: "Whether the assigned role is a prebuilt role." },
    principalKind: { enum: ["user", "group"], description: "Whether the role is assigned to a user or a group." },
    principalId: { type: "string", minLength: 1, description: "User id or group id receiving the role." },
    principalName: { type: "string", description: "Display name of the assigned user or group." },
    principalEmail: { type: "string", description: "Email address of the assigned user or group, when set." },
    scopeKind: { enum: [...adminRoleScopeKinds], description: "Whether the role applies to the whole organization or to specific departments." },
    scopes: { type: "array", items: adminScopeTargetSchema, description: "Department targets when scopeKind is department; empty when organization." },
    privilegesOverride: { type: "array", items: { type: "string" }, description: "Optional narrowed privilege list carried over from legacy BP51 department admin scopes." },
    effectivePrivileges: { type: "array", items: { type: "string" }, description: "Resolved privilege ids granted by this assignment." },
    createdAt: { type: "integer", minimum: 0, description: "Creation timestamp in milliseconds." },
    createdBy: { type: "string", minLength: 1, description: "User id of the administrator who created this assignment." },
    updatedAt: { type: "integer", minimum: 0, description: "Last modification timestamp in milliseconds." },
    version: { type: "integer", minimum: 1, description: "Optimistic concurrency version." },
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

export const isValidAdminRole = lazyValidator<AdminRole>(adminRoleSchema);
export const isValidAdminRoleAssignment = lazyValidator<AdminRoleAssignment>(adminRoleAssignmentSchema);

export const adminMeRoleEntrySchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["roleId", "roleName", "prebuilt", "source", "scopeKind", "scopes", "privileges"],
  properties: {
    assignmentId: { type: "string" },
    roleId: { type: "string" },
    roleName: { type: "string" },
    prebuilt: { type: "boolean" },
    source: { enum: ["workspace_role", "direct", "group"] },
    viaGroupId: { type: "string" },
    viaGroupName: { type: "string" },
    scopeKind: { enum: [...adminRoleScopeKinds] },
    scopes: { type: "array", items: adminScopeTargetSchema },
    privileges: { type: "array", items: { type: "string" } },
  },
};

export const adminMeResultSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["workspace", "userId", "workspaceRole", "isUnrestrictedAdmin", "hasAnyAdminAccess", "orgWidePrivileges", "privileges", "departmentScopes", "roles"],
  properties: {
    workspace: { type: "string" },
    userId: { type: "string" },
    workspaceRole: { type: "string" },
    isUnrestrictedAdmin: { type: "boolean" },
    hasAnyAdminAccess: { type: "boolean" },
    orgWidePrivileges: { type: "array", items: { type: "string" } },
    privileges: { type: "array", items: { type: "string" } },
    departmentScopes: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["privilege", "scopes"],
        properties: {
          privilege: { type: "string" },
          scopes: { type: "array", items: adminScopeTargetSchema },
        },
      },
    },
    roles: { type: "array", items: adminMeRoleEntrySchema },
  },
};

export const adminWhoCanHolderSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["userId", "name", "workspaceRole", "scopeKind", "scopes", "via"],
  properties: {
    userId: { type: "string" },
    name: { type: "string" },
    email: { type: "string" },
    workspaceRole: { type: "string" },
    scopeKind: { enum: [...adminRoleScopeKinds] },
    scopes: { type: "array", items: adminScopeTargetSchema },
    via: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["source", "roleId", "roleName"],
        properties: {
          source: { enum: ["workspace_role", "direct", "group"] },
          roleId: { type: "string" },
          roleName: { type: "string" },
          assignmentId: { type: "string" },
          groupId: { type: "string" },
          groupName: { type: "string" },
        },
      },
    },
  },
};

export const adminWhoCanResultSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["workspace", "privilege", "holders"],
  properties: {
    workspace: { type: "string" },
    privilege: { type: "string" },
    departmentId: { type: "string" },
    holders: { type: "array", items: adminWhoCanHolderSchema },
  },
};

// Capabilities & Events

const base = {
  version: 1, module: "admin", execution: "inline", openWorld: false,
  channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true, audited: true,
} as const;

export const adminRoleCapabilities = {
  privilegesList: {
    ...base, id: "admin.privileges.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: ADMIN_ROLE_RESOURCE }],
    description: "Lists every declared administrative privilege in the workspace privilege catalog, grouped by module, showing the acts, resource kinds, setting prefixes, and whether each privilege can be scoped to departments.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        module: { type: "string", description: "Optional module id filter." },
        departmentScopableOnly: { type: "boolean", description: "When true, returns only privileges that may be scoped to departments." },
      },
    },
    output: {
      type: "object", additionalProperties: false, required: ["privileges"],
      properties: { privileges: { type: "array", items: adminPrivilegeSchema } },
    },
  },
  list: {
    ...base, id: "admin.role.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: ADMIN_ROLE_RESOURCE }],
    description: "Lists all read-only prebuilt administrator roles and organization custom administrator roles along with their declared privilege sets and whether each role can be scoped to departments.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: {
      type: "object", additionalProperties: false, required: ["roles"],
      properties: { roles: { type: "array", items: adminRoleSchema } },
    },
  },
  get: {
    ...base, id: "admin.role.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: ADMIN_ROLE_RESOURCE, target: "id" }],
    description: "Returns a single prebuilt or custom administrator role definition by id, including its privileges, read-only prebuilt flag, and whether it can be scoped to departments.",
    input: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: { id: { type: "string", minLength: 1, description: "Role id, as returned by admin.role.list." } },
    },
    output: adminRoleSchema,
  },
  create: {
    ...base, id: "admin.role.create", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "create", resource: ADMIN_ROLE_RESOURCE }],
    description: "Creates a new custom administrator role from a subset of declared administrative privileges. Enforces the privilege ceiling so nobody can include a privilege they do not hold themselves, and writes an audit record.",
    input: {
      type: "object", additionalProperties: false, required: ["name", "privileges"],
      properties: {
        name: { type: "string", minLength: 1, maxLength: ADMIN_ROLE_NAME_MAX, description: "Unique display name for the custom admin role." },
        description: { type: "string", maxLength: ADMIN_ROLE_DESCRIPTION_MAX, description: "Optional description of the custom admin role." },
        privileges: { type: "array", minItems: 1, items: { type: "string", minLength: 1 }, description: "Declared privilege ids included in this custom role." },
      },
    },
    output: adminRoleSchema,
  },
  update: {
    ...base, id: "admin.role.update", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: ADMIN_ROLE_RESOURCE, target: "id" }],
    description: "Updates a custom administrator role's name, description, or privilege set. Prebuilt roles are immutable and refused. Enforces the privilege ceiling so nobody can grant a privilege they do not hold, immediately invalidates permission caches, and writes an audit record.",
    input: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: {
        id: { type: "string", minLength: 1, description: "Custom role id to update." },
        name: { type: "string", minLength: 1, maxLength: ADMIN_ROLE_NAME_MAX, description: "Updated display name." },
        description: { type: "string", maxLength: ADMIN_ROLE_DESCRIPTION_MAX, description: "Updated description." },
        privileges: { type: "array", minItems: 1, items: { type: "string", minLength: 1 }, description: "Replacement list of declared privilege ids." },
        expectedVersion: { type: "integer", minimum: 1, description: "Optional optimistic concurrency version." },
      },
    },
    output: adminRoleSchema,
  },
  delete: {
    ...base, id: "admin.role.delete", kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "delete", resource: ADMIN_ROLE_RESOURCE, target: "id" }],
    description: "Deletes a custom administrator role and revokes all of its assignments atomically, taking effect immediately. Prebuilt roles cannot be deleted. Writes an audit record.",
    input: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: { id: { type: "string", minLength: 1, description: "Custom role id to delete." } },
    },
    output: {
      type: "object", additionalProperties: false, required: ["deleted", "revokedAssignments"],
      properties: {
        deleted: { type: "string", description: "Deleted custom role id." },
        revokedAssignments: { type: "integer", minimum: 0, description: "Number of assignments revoked alongside the role." },
      },
    },
  },
  assignmentList: {
    ...base, id: "admin.role.assignment.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: ADMIN_ROLE_ASSIGNMENT_RESOURCE }],
    description: "Lists scoped administrator role assignments in the caller's organization, optionally filtered by roleId, principalId, departmentId, or mine (caller's own active assignments).",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        roleId: { type: "string", minLength: 1, description: "Optional admin role id filter." },
        principalId: { type: "string", minLength: 1, description: "Optional user or group id filter." },
        departmentId: { type: "string", minLength: 1, description: "Optional department id filter." },
        mine: { type: "boolean", description: "When true, returns only the caller's own active role assignments (direct and via groups)." },
      },
    },
    output: {
      type: "object", additionalProperties: false, required: ["assignments"],
      properties: { assignments: { type: "array", items: adminRoleAssignmentSchema } },
    },
  },
  assignmentAssign: {
    ...base, id: "admin.role.assignment.assign", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "change_role", resource: ADMIN_ROLE_ASSIGNMENT_RESOURCE }],
    description: "Assigns a prebuilt or custom administrator role to an active non-guest user or a group, scoped either to the entire organization or to specific departments with includeDescendants. Enforces that nobody grants a privilege or scope they do not hold, takes effect immediately, and writes an audit record.",
    input: {
      type: "object", additionalProperties: false, required: ["roleId", "principalKind", "principalId", "scopeKind"],
      properties: {
        id: { type: "string", minLength: 1, description: "Optional existing assignment id to update in place." },
        roleId: { type: "string", minLength: 1, description: "Prebuilt or custom admin role id to assign." },
        principalKind: { enum: ["user", "group"], description: "Whether the assignee is a user or a group." },
        principalId: { type: "string", minLength: 1, description: "User id or group id receiving the role." },
        scopeKind: { enum: [...adminRoleScopeKinds], description: "Whether the assignment applies organization-wide or to specific departments." },
        scopes: { type: "array", items: adminScopeTargetSchema, description: "Required non-empty list of department targets when scopeKind is department." },
        expectedVersion: { type: "integer", minimum: 1, description: "Optional optimistic concurrency version when updating." },
      },
    },
    output: adminRoleAssignmentSchema,
  },
  assignmentRevoke: {
    ...base, id: "admin.role.assignment.revoke", kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "revoke", resource: ADMIN_ROLE_ASSIGNMENT_RESOURCE, target: "id" }],
    description: "Revokes an administrator role assignment immediately (taking effect within 5 seconds across all nodes), enforcing scope ceilings and recording the revocation in the audit log.",
    input: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: { id: { type: "string", minLength: 1, description: "Role assignment id to revoke." } },
    },
    output: {
      type: "object", additionalProperties: false, required: ["revoked"],
      properties: { revoked: { type: "string", description: "Revoked role assignment id." } },
    },
  },
  me: {
    version: 1, module: "admin", execution: "inline", openWorld: false,
    channels: ["http", "mcp", "cli", "automation"],
    id: "admin.me", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: ADMIN_ROLE_ASSIGNMENT_RESOURCE }],
    description: "Returns the signed-in caller's effective administrative standing in the active organization: effective admin roles (direct, via groups, or baseline owner/admin), declared privileges, organization-wide vs department scopes, and whether they hold unrestricted organization administration. Callable by any active signed-in member so the Admin UI and Workspace Agent know what the caller can administer.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: adminMeResultSchema,
  },
  whoCan: {
    ...base, id: "admin.whoCan", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: ADMIN_ROLE_ASSIGNMENT_RESOURCE }],
    description: "Lists every active person in the caller's organization who holds a given administrative privilege across the organization or over an optional department, explaining whether each person holds it as an unrestricted administrator, directly, or through an admin-role group. Used for delegation discovery, access audits, and escalation routing.",
    input: {
      type: "object", additionalProperties: false, required: ["privilege"],
      properties: {
        privilege: { type: "string", minLength: 1, description: "Declared administrative privilege id to look up, such as admin.roles.manage or chat.policy.manage." },
        departmentId: { type: "string", minLength: 1, description: "Optional department id; when supplied, returns everyone who holds the privilege over this department (including organization-wide holders)." },
      },
    },
    output: adminWhoCanResultSchema,
  },
} as const satisfies Record<string, CapabilityDefinition>;

export const adminRoleEvents = {
  roleChanged: {
    type: "admin.role.changed", version: 1, resource: ADMIN_ROLE_RESOURCE,
    description: "A custom administrator role was created, updated, or deleted.",
    data: {
      type: "object" as const, required: ["action", "roleId", "name"], additionalProperties: false,
      properties: {
        action: { enum: ["created", "updated", "deleted"], description: "Lifecycle change applied to the custom admin role." },
        roleId: { type: "string", description: "Custom role id." },
        name: { type: "string", description: "Role display name." },
        privileges: { type: "array", items: { type: "string" }, description: "Declared privileges held by the role." },
        version: { type: "integer", description: "Role version after the change." },
      },
    },
  },
  assignmentChanged: {
    type: "admin.role.assignment.changed", version: 1, resource: ADMIN_ROLE_ASSIGNMENT_RESOURCE,
    description: "An administrator role assignment was granted, updated, or revoked.",
    data: {
      type: "object" as const, required: ["action", "assignmentId", "roleId", "principalKind", "principalId", "scopeKind"], additionalProperties: false,
      properties: {
        action: { enum: ["assigned", "updated", "revoked"], description: "Lifecycle change applied to the assignment." },
        assignmentId: { type: "string", description: "Role assignment id." },
        roleId: { type: "string", description: "Admin role id." },
        principalKind: { enum: ["user", "group"], description: "Assignee kind." },
        principalId: { type: "string", description: "Assignee id." },
        scopeKind: { enum: [...adminRoleScopeKinds], description: "Organization or department scope." },
        scopes: { type: "array", items: adminScopeTargetSchema, description: "Department targets when scoped to departments." },
      },
    },
  },
} as const satisfies Record<string, EventDefinition>;
