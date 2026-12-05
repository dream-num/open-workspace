import { Ajv } from "ajv";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * Departments (BP51; decision 0074; DEP-001 to DEP-030): an organization's rooted department tree,
 * primary and secondary department membership, department heads, member profile fields (title,
 * manager, employee id, cost center), department audience selectors (`includeDescendants`), and
 * Google-style `/Sales/East` department path formatting and validation.
 */

/** The resource kind for departments in grants, events and the audit log. */
export const DEPARTMENT_RESOURCE = "organization.department";

/** Setting keys owned by the organization module for departments. */
export const departmentSettingKeys = {
  /** Maximum depth of the department tree (Feishu default: 15). */
  depthLimit: "organization.departmentDepthLimit",
} as const;

/** Default maximum department tree depth (Feishu's limit, DEP-005). */
export const DEFAULT_DEPARTMENT_DEPTH_LIMIT = 15;
export const MIN_DEPARTMENT_DEPTH_LIMIT = 1;
export const MAX_DEPARTMENT_DEPTH_LIMIT = 50;

export const DEPARTMENT_NAME_MAX = 120;
export const DEPARTMENT_CODE_MAX = 64;
export const PROFILE_FIELD_MAX = 200;

export const departmentStates = ["active", "archived"] as const;
export type DepartmentState = (typeof departmentStates)[number];

/** A validated Google-style department path, such as `/Sales/East` or `/` for root. */
export type DepartmentPath = `/${string}`;

/** A department head: business-role leader of a department, separate from IT administrators. */
export interface DepartmentHead {
  departmentId: string;
  memberId: string;
  sortOrder: number;
  name?: string;
  email?: string;
  picture?: string;
}

/** A department node in an organization's rooted tree. */
export interface Department {
  id: string;
  workspaceId: string;
  parentId: string | null;
  name: string;
  code?: string;
  sortOrder: number;
  /** Indexed ancestor-id chain from root to this department, e.g. `/rootId/childId`. */
  path: string;
  /** Human-readable Google-style name path, e.g. `/Sales/East`, when resolved. */
  displayPath?: DepartmentPath;
  state: DepartmentState;
  createdAt: number;
  updatedAt: number;
  version: number;
  heads?: DepartmentHead[];
  directMemberCount?: number;
}

/** A member assigned to a department (primary or secondary). */
export interface DepartmentMember {
  departmentId: string;
  departmentName?: string;
  departmentPath?: DepartmentPath;
  memberId: string;
  isPrimary: boolean;
  addedAt: number;
  name: string;
  email?: string;
  picture?: string;
  title?: string;
  managerId?: string | null;
  employeeId?: string;
  costCenter?: string;
}

/** Organization profile fields attached to a member (BP51; DEP-010). */
export interface MemberProfileFields {
  title?: string | null;
  managerId?: string | null;
  employeeId?: string | null;
  costCenter?: string | null;
}

/** A member's department assignments: one primary and zero or more secondary departments. */
export interface MemberDepartments {
  userId: string;
  primaryDepartmentId: string | null;
  secondaryDepartmentIds: string[];
}

/**
 * Audience selector for a department (DEP-012): "this department and below" (`includeDescendants: true`,
 * the default) or "this department only" (`includeDescendants: false`).
 */
export interface DepartmentAudience {
  departmentId: string;
  includeDescendants?: boolean;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const CODE_PATTERN = /^[^\s\u0000-\u001f\u007f/]+$/;

/** Returns true when `segment` is a valid single department name segment. */
export function isValidDepartmentSegment(segment: string): boolean {
  const trimmed = segment.trim();
  if (!trimmed || trimmed.length > DEPARTMENT_NAME_MAX) return false;
  if (trimmed.includes("/") || CONTROL_CHARS.test(trimmed)) return false;
  return true;
}

/** Normalizes and validates a department name, returning undefined if invalid. */
export function normalizeDepartmentName(name: string): string | undefined {
  if (typeof name !== "string") return undefined;
  const trimmed = name.trim();
  return isValidDepartmentSegment(trimmed) ? trimmed : undefined;
}

/** Normalizes and validates an optional department code (returns undefined when invalid or empty). */
export function normalizeDepartmentCode(code: string | null | undefined): string | undefined {
  if (typeof code !== "string") return undefined;
  const trimmed = code.trim();
  if (!trimmed || trimmed.length > DEPARTMENT_CODE_MAX || !CODE_PATTERN.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Parses a Google-style department path (`/Sales/East`) into normalized name segments.
 * Returns `[]` for `"/"` (organization root) and `undefined` for malformed paths.
 */
export function parseDepartmentPath(input: string): string[] | undefined {
  if (typeof input !== "string" || !input.startsWith("/")) return undefined;
  if (input === "/") return [];
  if (input.endsWith("/")) return undefined;
  const raw = input.slice(1).split("/");
  const segments: string[] = [];
  for (const part of raw) {
    const trimmed = part.trim();
    if (!trimmed || trimmed !== part || !isValidDepartmentSegment(trimmed)) return undefined;
    segments.push(trimmed);
  }
  return segments;
}

/** Formats department name segments into a Google-style path (`/Sales/East`, or `/` if empty). */
export function formatDepartmentPath(segments: readonly string[]): DepartmentPath {
  if (segments.length === 0) return "/";
  const cleaned = segments.map((segment) => {
    const normalized = normalizeDepartmentName(segment);
    if (!normalized) throw new Error(`Invalid department path segment: ${JSON.stringify(segment)}`);
    return normalized;
  });
  return `/${cleaned.join("/")}`;
}

/** Returns true when `value` is a valid Google-style department path. */
export function isDepartmentPath(value: string): value is DepartmentPath {
  return parseDepartmentPath(value) !== undefined;
}

/** Normalizes a department audience selector, applying the default `includeDescendants: true`. */
export function normalizeDepartmentAudience(audience: DepartmentAudience): Required<DepartmentAudience> {
  return {
    departmentId: audience.departmentId.trim(),
    includeDescendants: audience.includeDescendants ?? true,
  };
}

/** Builds an indexed ancestor-id path from a parent's id path and this department's id. */
export function departmentIdPath(parentPath: string | null | undefined, id: string): string {
  const cleanId = id.trim();
  if (!cleanId || cleanId.includes("/")) throw new Error(`Invalid department id for path: ${JSON.stringify(id)}`);
  return parentPath ? `${parentPath}/${cleanId}` : `/${cleanId}`;
}

/** Returns the 1-based depth of an ancestor-id path (`/root` -> 1, `/root/child` -> 2). */
export function departmentDepth(idPath: string): number {
  return ancestorIdsOf(idPath).length;
}

/** Splits an ancestor-id path into ordered department ids from root to node. */
export function ancestorIdsOf(idPath: string): string[] {
  return idPath.split("/").filter(Boolean);
}

/** Returns true if `candidatePath` is inside `ancestorPath` (equal or strict descendant). */
export function isDescendantPath(candidatePath: string, ancestorPath: string, strict = false): boolean {
  if (candidatePath === ancestorPath) return !strict;
  return candidatePath.startsWith(`${ancestorPath}/`);
}

/** Rewrites a descendant's ancestor-id path when moving a subtree from `oldPrefix` to `newPrefix`. */
export function rewriteSubtreePath(nodePath: string, oldPrefix: string, newPrefix: string): string {
  if (nodePath === oldPrefix) return newPrefix;
  if (nodePath.startsWith(`${oldPrefix}/`)) return `${newPrefix}${nodePath.slice(oldPrefix.length)}`;
  throw new Error(`Path ${nodePath} is not within subtree ${oldPrefix}`);
}

// Runtime JSON Schemas

export const departmentHeadSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["departmentId", "memberId", "sortOrder"],
  properties: {
    departmentId: { type: "string", minLength: 1, description: "Department id." },
    memberId: { type: "string", minLength: 1, description: "User id of the department head." },
    sortOrder: { type: "integer", minimum: 0, description: "Display order among heads of this department." },
    name: { type: "string", description: "Display name of the head." },
    email: { type: "string", description: "Email address of the head." },
    picture: { type: "string", description: "Avatar URL of the head." },
  },
};

export const departmentSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "workspaceId", "parentId", "name", "sortOrder", "path", "state", "createdAt", "updatedAt", "version"],
  properties: {
    id: { type: "string", minLength: 1, description: "Department id." },
    workspaceId: { type: "string", minLength: 1, description: "Organization id." },
    parentId: { type: ["string", "null"], description: "Parent department id, or null for a top-level department." },
    name: { type: "string", minLength: 1, maxLength: DEPARTMENT_NAME_MAX, description: "Department name, unique among active siblings." },
    code: { type: "string", minLength: 1, maxLength: DEPARTMENT_CODE_MAX, description: "Optional stable code unique within the organization." },
    sortOrder: { type: "integer", description: "Sort order among sibling departments." },
    path: { type: "string", minLength: 2, description: "Indexed ancestor id path from root to this department." },
    displayPath: { type: "string", minLength: 1, description: "Google-style name path, such as /Sales/East." },
    state: { enum: [...departmentStates], description: "Lifecycle state: active or archived." },
    createdAt: { type: "integer", minimum: 0, description: "Creation timestamp in milliseconds." },
    updatedAt: { type: "integer", minimum: 0, description: "Last update timestamp in milliseconds." },
    version: { type: "integer", minimum: 1, description: "Optimistic concurrency version." },
    heads: { type: "array", items: departmentHeadSchema, description: "Ordered business-role heads of this department." },
    directMemberCount: { type: "integer", minimum: 0, description: "Number of direct primary and secondary members." },
  },
};

export const departmentMemberSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["departmentId", "memberId", "isPrimary", "addedAt", "name"],
  properties: {
    departmentId: { type: "string", minLength: 1, description: "Department id this membership record belongs to." },
    departmentName: { type: "string", description: "Name of the department this membership record belongs to." },
    departmentPath: { type: "string", description: "Google-style display path of the department." },
    memberId: { type: "string", minLength: 1, description: "User id of the organization member." },
    isPrimary: { type: "boolean", description: "Whether this is the member's primary department." },
    addedAt: { type: "integer", minimum: 0, description: "Timestamp in milliseconds when membership was added." },
    name: { type: "string", description: "Display name of the member." },
    email: { type: "string", description: "Email address of the member." },
    picture: { type: "string", description: "Avatar URL of the member." },
    title: { type: "string", description: "Member's job title." },
    managerId: { type: ["string", "null"], description: "User id of the member's manager, or null." },
    employeeId: { type: "string", description: "Member's employee identifier." },
    costCenter: { type: "string", description: "Member's cost center." },
  },
};

export const memberProfileFieldsSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  properties: {
    title: { type: ["string", "null"], maxLength: PROFILE_FIELD_MAX, description: "Job title; null or empty string clears it." },
    managerId: { type: ["string", "null"], description: "User id of the member's manager in the same organization; null clears it." },
    employeeId: { type: ["string", "null"], maxLength: PROFILE_FIELD_MAX, description: "Employee identifier; null or empty string clears it." },
    costCenter: { type: ["string", "null"], maxLength: PROFILE_FIELD_MAX, description: "Cost center; null or empty string clears it." },
  },
};

export const memberDepartmentsSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["userId", "primaryDepartmentId", "secondaryDepartmentIds"],
  properties: {
    userId: { type: "string", minLength: 1, description: "User id of the organization member." },
    primaryDepartmentId: { type: ["string", "null"], description: "Primary department id, or null when unassigned." },
    secondaryDepartmentIds: { type: "array", items: { type: "string", minLength: 1 }, description: "Ordered secondary department ids." },
  },
};

export const departmentAudienceSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["departmentId"],
  properties: {
    departmentId: { type: "string", minLength: 1, description: "Target department id." },
    includeDescendants: { type: "boolean", default: true, description: "Whether to include descendant departments (defaults to true)." },
  },
};

export const departmentPathSchema: JsonSchema = {
  type: "string", minLength: 1, pattern: "^/(?:[^/\\x00-\\x1f\\x7f]+(?:/[^/\\x00-\\x1f\\x7f]+)*)?$",
  description: "Google-style department path, such as /Sales/East or / for the root.",
};

const ajv = new Ajv();
const validateDepartment = ajv.compile<Department>(departmentSchema);
const validateDepartmentMember = ajv.compile<DepartmentMember>(departmentMemberSchema);
const validateDepartmentHead = ajv.compile<DepartmentHead>(departmentHeadSchema);
const validateMemberProfileFields = ajv.compile<MemberProfileFields>(memberProfileFieldsSchema);
const validateDepartmentAudience = ajv.compile<DepartmentAudience>(departmentAudienceSchema);

export const isValidDepartment = (value: unknown): value is Department => validateDepartment(value);
export const isValidDepartmentMember = (value: unknown): value is DepartmentMember => validateDepartmentMember(value);
export const isValidDepartmentHead = (value: unknown): value is DepartmentHead => validateDepartmentHead(value);
export const isValidMemberProfileFields = (value: unknown): value is MemberProfileFields => validateMemberProfileFields(value);
export const isValidDepartmentAudience = (value: unknown): value is DepartmentAudience => validateDepartmentAudience(value);

// Capabilities & Events

const base = { version: 1, module: "organization", execution: "inline", openWorld: false } as const;
const directoryChannels = { channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] } } as const;
const adminChannels = { channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true, requires: { scopes: ["write"] } } as const;

const memberProfileOutputSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["userId", "name", "role", "state", "source", "joinedAt"],
  properties: {
    userId: { type: "string" },
    name: { type: "string" },
    email: { type: "string" },
    picture: { type: "string" },
    reading: { type: "string" },
    role: { enum: ["owner", "admin", "member", "guest"] },
    state: { enum: ["active", "suspended"] },
    source: { type: "string" },
    joinedAt: { type: "number" },
    title: { type: "string" },
    managerId: { type: "string" },
    employeeId: { type: "string" },
    costCenter: { type: "string" },
    primaryDepartmentId: { type: "string" },
    secondaryDepartmentIds: { type: "array", items: { type: "string" } },
  },
};

export const departmentCapabilities = {
  list: {
    ...base, ...directoryChannels, id: "organization.department.list", kind: "query", effect: "none", idempotent: true,
    acts: [{ act: "read", resource: DEPARTMENT_RESOURCE }],
    description: "Lists departments in the caller's organization with their ancestor path, Google-style display path, heads and direct member counts. Supports optional filtering by parentId, search query, and whether archived departments are included. Guests do not see the directory.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        parentId: { type: ["string", "null"], description: "Filter to direct children of this department id, or null for top-level departments. Omit to list the entire tree." },
        search: { type: "string", maxLength: 200, description: "Optional case-insensitive filter matching department name, code or display path." },
        includeArchived: { type: "boolean", description: "Include archived departments alongside active ones. Defaults to false." },
      },
    },
    output: {
      type: "object", additionalProperties: false, required: ["departments"],
      properties: { departments: { type: "array", items: departmentSchema } },
    },
  },
  get: {
    ...base, ...directoryChannels, id: "organization.department.get", kind: "query", effect: "none", idempotent: true,
    acts: [{ act: "read", resource: DEPARTMENT_RESOURCE, target: "id" }],
    description: "Returns a single department in the caller's organization by id, including its ancestor path, Google-style display path, ordered department heads and direct member count. Guests do not see the directory.",
    input: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: { id: { type: "string", minLength: 1, description: "Department id, as returned by organization.department.list." } },
    },
    output: departmentSchema,
  },
  create: {
    ...base, ...adminChannels, id: "organization.department.create", kind: "command", effect: "write", idempotent: false,
    acts: [{ act: "create", resource: DEPARTMENT_RESOURCE }],
    description: "Creates a new active department at the top level or under an active parent department. Enforces sibling name uniqueness, optional unique department code per organization, and the organization's department depth limit (organization.departmentDepthLimit, default 15). For organization administrators.",
    input: {
      type: "object", additionalProperties: false, required: ["name"],
      properties: {
        name: { type: "string", minLength: 1, maxLength: DEPARTMENT_NAME_MAX, description: "Department name, unique among active siblings." },
        parentId: { type: ["string", "null"], description: "Parent department id, or null/omitted for a top-level department." },
        code: { type: ["string", "null"], maxLength: DEPARTMENT_CODE_MAX, description: "Optional unique code for stable imports across renames." },
        sortOrder: { type: "integer", description: "Optional sort order among siblings; defaults to 0." },
        headIds: { type: "array", items: { type: "string", minLength: 1 }, description: "Optional ordered list of organization member user ids to designate as department heads." },
      },
    },
    output: departmentSchema,
  },
  update: {
    ...base, ...adminChannels, id: "organization.department.update", kind: "command", effect: "write", idempotent: true,
    acts: [{ act: "edit", resource: DEPARTMENT_RESOURCE, target: "id" }],
    description: "Updates an active department's name, optional code, sort order or ordered list of department heads. Enforces sibling name uniqueness, code uniqueness and optional optimistic version check. For organization administrators.",
    input: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: {
        id: { type: "string", minLength: 1, description: "Department id to update." },
        name: { type: "string", minLength: 1, maxLength: DEPARTMENT_NAME_MAX, description: "New department name, unique among active siblings." },
        code: { type: ["string", "null"], maxLength: DEPARTMENT_CODE_MAX, description: "New department code, or null to clear it." },
        sortOrder: { type: "integer", description: "New sort order among siblings." },
        headIds: { type: "array", items: { type: "string", minLength: 1 }, description: "Replaces the ordered list of department head user ids." },
        expectedVersion: { type: "integer", minimum: 1, description: "Optional expected version for optimistic concurrency." },
      },
    },
    output: departmentSchema,
  },
  move: {
    ...base, ...adminChannels, id: "organization.department.move", kind: "command", effect: "write", idempotent: true,
    acts: [{ act: "move", resource: DEPARTMENT_RESOURCE, target: "id" }],
    description: "Re-parents an active department and its entire subtree under another active department or the organization root (parentId: null). Atomically rewrites ancestor paths for the whole subtree while refusing cycles, sibling name collisions and moves that would exceed organization.departmentDepthLimit. For organization administrators.",
    input: {
      type: "object", additionalProperties: false, required: ["id", "parentId"],
      properties: {
        id: { type: "string", minLength: 1, description: "Department id to move." },
        parentId: { type: ["string", "null"], description: "New parent department id, or null to move to the top level." },
        sortOrder: { type: "integer", description: "Optional new sort order among the destination siblings." },
        expectedVersion: { type: "integer", minimum: 1, description: "Optional expected version for optimistic concurrency." },
      },
    },
    output: departmentSchema,
  },
  archive: {
    ...base, ...adminChannels, id: "organization.department.archive", kind: "command", effect: "destructive", idempotent: true,
    acts: [{ act: "disable", resource: DEPARTMENT_RESOURCE, target: "id" }],
    description: "Archives a department while preserving its history for reports and the audit log. Refused while the department still has assigned members or active sub-departments. Permanent deletion is not offered. For organization administrators.",
    input: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: {
        id: { type: "string", minLength: 1, description: "Department id to archive." },
        expectedVersion: { type: "integer", minimum: 1, description: "Optional expected version for optimistic concurrency." },
      },
    },
    output: departmentSchema,
  },
  members: {
    ...base, ...directoryChannels, id: "organization.department.members", kind: "query", effect: "none", idempotent: true,
    acts: [{ act: "read", resource: DEPARTMENT_RESOURCE, target: "id" }],
    description: "Lists members assigned to a department, including their primary/secondary flag and profile fields. By default includeDescendants is true, returning members in this department and all descendant departments; set includeDescendants to false for direct members only. Guests do not see the directory.",
    input: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: {
        id: { type: "string", minLength: 1, description: "Department id whose members to list." },
        includeDescendants: { type: "boolean", description: "Include members of descendant departments (defaults to true)." },
      },
    },
    output: {
      type: "object", additionalProperties: false, required: ["departmentId", "includeDescendants", "members"],
      properties: {
        departmentId: { type: "string" },
        includeDescendants: { type: "boolean" },
        members: { type: "array", items: departmentMemberSchema },
      },
    },
  },
  setMemberDepartments: {
    ...base, ...adminChannels, id: "organization.member.departments.set", kind: "command", effect: "write", idempotent: true,
    acts: [{ act: "edit", resource: "organization.member", target: "userId", reaches: ["people"] }],
    description: "Sets an organization member's primary department and zero or more secondary departments in one transaction. Enforces that a member has exactly one primary department whenever any secondary departments are assigned, and emits organization.member.changed with the updated departments. For organization administrators.",
    input: {
      type: "object", additionalProperties: false, required: ["userId", "primaryDepartmentId"],
      properties: {
        userId: { type: "string", minLength: 1, description: "Member user id." },
        primaryDepartmentId: { type: ["string", "null"], description: "Primary department id, or null to clear all department memberships." },
        secondaryDepartmentIds: { type: "array", items: { type: "string", minLength: 1 }, description: "Optional list of additional active secondary department ids." },
      },
    },
    output: memberDepartmentsSchema,
  },
  updateMemberProfile: {
    ...base, ...adminChannels, id: "organization.member.profile.update", kind: "command", effect: "write", idempotent: true,
    acts: [{ act: "edit", resource: "organization.member", target: "userId", reaches: ["people"] }],
    description: "Updates an organization member's profile fields (title, managerId, employeeId, costCenter). Validates that managerId belongs to the same organization and refuses self-management or transitive reporting cycles, emitting organization.member.changed. For organization administrators.",
    input: {
      type: "object", additionalProperties: false, required: ["userId"],
      properties: {
        userId: { type: "string", minLength: 1, description: "Member user id." },
        title: { type: ["string", "null"], maxLength: PROFILE_FIELD_MAX, description: "Job title; null or empty clears it." },
        managerId: { type: ["string", "null"], description: "Manager's user id in the same organization; null clears it." },
        employeeId: { type: ["string", "null"], maxLength: PROFILE_FIELD_MAX, description: "Employee identifier; null or empty clears it." },
        costCenter: { type: ["string", "null"], maxLength: PROFILE_FIELD_MAX, description: "Cost center; null or empty clears it." },
      },
    },
    output: memberProfileOutputSchema,
  },
} satisfies Record<string, CapabilityDefinition>;

export const departmentEvents = {
  created: {
    type: "organization.department.created", version: 1, resource: DEPARTMENT_RESOURCE,
    description: "A new department was created in the organization's department tree.",
    data: {
      type: "object", additionalProperties: false, required: ["departmentId", "parentId", "name", "path", "sortOrder", "version"],
      properties: {
        departmentId: { type: "string", description: "Id of the created department." },
        parentId: { type: ["string", "null"], description: "Parent department id, or null if top-level." },
        name: { type: "string", description: "Department name." },
        code: { type: "string", description: "Optional department code." },
        path: { type: "string", description: "Ancestor id path of the department." },
        sortOrder: { type: "integer", description: "Sort order among siblings." },
        version: { type: "integer", description: "Version number of the department." },
      },
    },
  },
  changed: {
    type: "organization.department.changed", version: 1, resource: DEPARTMENT_RESOURCE,
    description: "A department's name, code, sort order or heads were updated.",
    data: {
      type: "object", additionalProperties: false, required: ["departmentId", "fields", "version"],
      properties: {
        departmentId: { type: "string", description: "Id of the updated department." },
        fields: { type: "array", items: { enum: ["name", "code", "sortOrder", "heads"] }, description: "Which fields changed." },
        name: { type: "string", description: "Updated department name." },
        code: { type: ["string", "null"], description: "Updated department code, or null if cleared." },
        sortOrder: { type: "integer", description: "Updated sort order." },
        headIds: { type: "array", items: { type: "string" }, description: "Updated ordered head user ids." },
        version: { type: "integer", description: "Version number after the change." },
      },
    },
  },
  moved: {
    type: "organization.department.moved", version: 1, resource: DEPARTMENT_RESOURCE,
    description: "A department and its subtree were moved to a new parent in the department tree.",
    data: {
      type: "object", additionalProperties: false,
      required: ["departmentId", "previousParentId", "parentId", "previousPath", "path", "affectedDepartmentIds", "version"],
      properties: {
        departmentId: { type: "string", description: "Id of the moved department." },
        previousParentId: { type: ["string", "null"], description: "Previous parent department id, or null." },
        parentId: { type: ["string", "null"], description: "New parent department id, or null." },
        previousPath: { type: "string", description: "Previous ancestor id path." },
        path: { type: "string", description: "New ancestor id path." },
        affectedDepartmentIds: { type: "array", items: { type: "string" }, description: "All department ids in the moved subtree whose paths changed." },
        version: { type: "integer", description: "Version number of the moved department." },
      },
    },
  },
  archived: {
    type: "organization.department.archived", version: 1, resource: DEPARTMENT_RESOURCE,
    description: "An empty department with no active sub-departments was archived.",
    data: {
      type: "object", additionalProperties: false, required: ["departmentId", "parentId", "path", "version"],
      properties: {
        departmentId: { type: "string", description: "Id of the archived department." },
        parentId: { type: ["string", "null"], description: "Parent department id, or null." },
        path: { type: "string", description: "Ancestor id path of the archived department." },
        version: { type: "integer", description: "Version number after archiving." },
      },
    },
  },
} satisfies Record<string, EventDefinition>;
