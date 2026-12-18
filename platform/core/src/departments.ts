import { Ajv, type ValidateFunction } from "ajv";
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
/** The resource kind for delegated department admin scopes in grants, events and the audit log. */
export const ADMIN_SCOPE_RESOURCE = "organization.adminscope";

/** Setting keys owned by the organization module for departments and directory visibility. */
export const departmentSettingKeys = {
  /** Maximum depth of the department tree (Feishu default: 15). */
  depthLimit: "organization.departmentDepthLimit",
  /** Who sees the department structure in the directory, API, MCP and exports (DEP-021). */
  directoryVisibility: "organization.directoryVisibility",
  /** Department ids visible when `organization.directoryVisibility` is `selected_departments`. */
  directoryVisibleDepartments: "organization.directoryVisibleDepartments",
} as const;

/** Who may see the department structure in the directory (DEP-021). */
export const directoryVisibilities = ["everyone", "own_and_descendants", "selected_departments"] as const;
export type DirectoryVisibility = (typeof directoryVisibilities)[number];

/** Privileges that may be delegated to a department administrator over their department scope (BP51, 7.6; BP52, 4.1). */
export const departmentAdminPrivileges = [
  "people.manage",
  "departments.manage",
  "departments.membership",
  "settings.department",
  "reports.read",
  "groups.department",
  "adminscopes.manage",
  "departments.connections",
  "departments.nodeGrants",
] as const;
// Optional applications must not expand an existing department administrator's grants.
export const delegatableAdminPrivileges = [
  ...departmentAdminPrivileges,
  "approvals.templates.manage",
  "projects.policies.draft",
  "identity.sharedagents.manage",
] as const;
export type DelegatableAdminPrivilege = (typeof delegatableAdminPrivileges)[number];

/** Default role name for a full delegated department administrator. */
export const DEFAULT_DEPARTMENT_ADMIN_ROLE = "department_admin";

/** One department target inside a delegated administrator's scope (DEP-019). */
export interface AdminScopeTarget {
  departmentId: string;
  includeDescendants: boolean;
}

/** A delegated department administrator binding stored in `workspace_admin_scopes` (BP51 Step B; DEP-019, DEP-020). */
export interface AdminScope {
  id: string;
  workspaceId: string;
  principalKind: "user" | "group";
  principalId: string;
  principalName?: string;
  principalEmail?: string;
  role: string;
  scopes: AdminScopeTarget[];
  privileges: DelegatableAdminPrivilege[];
  createdAt: number;
  createdBy: string;
  updatedAt: number;
  version: number;
}

/** Default maximum department tree depth (Feishu's limit, DEP-005). */
export const DEFAULT_DEPARTMENT_DEPTH_LIMIT = 15;
export const MIN_DEPARTMENT_DEPTH_LIMIT = 1;
export const MAX_DEPARTMENT_DEPTH_LIMIT = 50;

export const DEPARTMENT_NAME_MAX = 120;
export const DEPARTMENT_CODE_MAX = 64;
export const PROFILE_FIELD_MAX = 200;
/** Maximum byte length accepted for a department/member CSV import payload (2 MiB). */
export const CSV_IMPORT_MAX_BYTES = 2 * 1024 * 1024;
/** Maximum number of data rows accepted in one department/member CSV import payload. */
export const CSV_IMPORT_MAX_ROWS = 5_000;
/** SCIM 2.0 Enterprise User Extension schema URI (RFC 7643; DEP-027). */
export const SCIM_ENTERPRISE_USER_SCHEMA = "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User";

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
  /** Automatic system-managed group id for "this department and below" (`includeDescendants: true`, DEP-022). */
  groupId?: string;
  /** Automatic system-managed group id for "this department only" (`includeDescendants: false`, DEP-022). */
  directGroupId?: string;
  /** Optional linked Chat space conversation id (DEP-023). */
  chatSpaceId?: string | null;
  /** Whether the optional linked Chat space includes descendant departments (defaults to true). */
  chatSpaceIncludeDescendants?: boolean;
}

/** A department summary shown inside an org chart node. */
export interface OrgChartDepartmentRef {
  id: string;
  name: string;
  displayPath?: DepartmentPath;
}

/** One person in the interactive org chart (BP51 Step C; DEP-024). */
export interface OrgChartPerson {
  userId: string;
  name: string;
  email?: string;
  picture?: string;
  title?: string;
  managerId?: string | null;
  employeeId?: string;
  costCenter?: string;
  directReportCount: number;
  primaryDepartment?: OrgChartDepartmentRef;
  secondaryDepartments?: OrgChartDepartmentRef[];
  isDepartmentHead?: boolean;
}

/** Reporting chain, peers, direct reports and department heads returned by `organization.orgchart.get` (DEP-024). */
export interface OrgChartView {
  focus?: OrgChartPerson;
  /** Ordered reporting chain from highest manager down to the focus person's direct manager. */
  managers: OrgChartPerson[];
  /** Active colleagues who share the same direct manager as the focus person (excluding focus). */
  peers: OrgChartPerson[];
  /** Active members who report directly to the focus person. */
  directReports: OrgChartPerson[];
  /** Top-level people with no manager (or reporting roots within the filtered department). */
  roots: OrgChartPerson[];
  /** Focused or primary department metadata and ordered department heads, when visible to the caller. */
  department?: {
    id: string;
    name: string;
    displayPath?: DepartmentPath;
    heads: OrgChartPerson[];
  };
  /** True when `organization.directoryVisibility` restricts the caller to a subset of departments/members. */
  directoryRestricted?: boolean;
}

/** A single department change planned or applied by `organization.department.import.csv` (DEP-026). */
export interface CsvImportDepartmentChange {
  row: number;
  action: "create" | "update" | "move" | "unchanged";
  displayPath: DepartmentPath;
  departmentId?: string;
  code?: string;
  previousPath?: DepartmentPath;
}

/** A single member assignment/profile change planned or applied by `organization.department.import.csv` (DEP-026). */
export interface CsvImportMemberChange {
  row: number;
  action: "update" | "unchanged";
  userId: string;
  email?: string;
  primaryDepartmentPath?: DepartmentPath | null;
  secondaryDepartmentPaths?: DepartmentPath[];
  fieldsChanged: string[];
}

/** A row-level warning or validation error returned by `organization.department.import.csv`. */
export interface CsvImportIssue {
  row: number;
  column?: string;
  code: string;
  message: string;
}

/** Result of dry-run preview or atomic apply for `organization.department.import.csv` (DEP-026, DAT-12). */
export interface CsvDepartmentImportResult {
  dryRun: boolean;
  applied: boolean;
  summary: {
    rows: number;
    departmentsCreated: number;
    departmentsUpdated: number;
    departmentsMoved: number;
    departmentsUnchanged: number;
    membersUpdated: number;
    membersUnchanged: number;
    warningCount: number;
    errorCount: number;
  };
  departments: CsvImportDepartmentChange[];
  members: CsvImportMemberChange[];
  warnings: CsvImportIssue[];
  errors: CsvImportIssue[];
}

/** Inbound SCIM 2.0 enterprise user attributes accepted by `mapScimEnterpriseUser` (BP51 Step C; DEP-027). */
export interface ScimEnterpriseUserInput {
  department?: string | readonly string[] | null;
  departmentCode?: string | null;
  division?: string | null;
  organization?: string | null;
  employeeNumber?: string | null;
  costCenter?: string | null;
  title?: string | null;
  manager?: string | { value?: string | null; $ref?: string | null; displayName?: string | null } | null;
}

/** Normalized workspace department & member profile attributes mapped from SCIM 2.0 enterprise fields. */
export interface MappedScimEnterpriseUser {
  departmentPath?: DepartmentPath;
  departmentSegments: string[];
  departmentCode?: string;
  employeeId?: string | null;
  costCenter?: string | null;
  title?: string | null;
  managerRef?: string | null;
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

/** Organization profile fields attached to a member (BP51; DEP-010; BP57 Step C). */
export interface MemberProfileFields {
  title?: string | null;
  managerId?: string | null;
  employeeId?: string | null;
  costCenter?: string | null;
  employeeType?: string | null;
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

/**
 * Pure SCIM 2.0 department path mapper (BP51 Step C; DEP-027, DAT-12).
 * Accepts `"Engineering/Backend"`, `"/Engineering/Backend"`, `"Engineering\\Backend"`, or `["Engineering", "Backend"]`,
 * returning validated segments and a Google-style `DepartmentPath` (`"/Engineering/Backend"`), or `undefined` when empty/invalid.
 */
export function mapScimDepartmentPath(
  input: string | readonly string[] | null | undefined,
): { segments: string[]; displayPath: DepartmentPath } | undefined {
  if (input === null || input === undefined) return undefined;
  let rawSegments: string[];
  if (Array.isArray(input)) {
    rawSegments = input.map((item) => (typeof item === "string" ? item.trim() : ""));
    if (rawSegments.length === 0) return undefined;
  } else if (typeof input === "string") {
    const trimmed = input.trim().replaceAll("\\", "/");
    if (!trimmed || trimmed === "/") return undefined;
    const withoutLeading = trimmed.startsWith("/") ? trimmed.slice(1) : trimmed;
    const withoutTrailing = withoutLeading.endsWith("/") ? withoutLeading.slice(0, -1) : withoutLeading;
    if (!withoutTrailing) return undefined;
    rawSegments = withoutTrailing.split("/").map((part) => part.trim());
  } else {
    return undefined;
  }
  const segments: string[] = [];
  for (const part of rawSegments) {
    if (!part || !isValidDepartmentSegment(part)) return undefined;
    segments.push(part);
  }
  return { segments, displayPath: formatDepartmentPath(segments) };
}

/**
 * Extracts and normalizes SCIM 2.0 Enterprise User Extension attributes (`department`, `manager`, `employeeNumber`,
 * `costCenter`, `title`) from either a flat `ScimEnterpriseUserInput` or a full SCIM 2.0 User payload carrying
 * `urn:ietf:params:scim:schemas:extension:enterprise:2.0:User` (BP51 Step C; DEP-027, DAT-12).
 */
export function mapScimEnterpriseUser(input: ScimEnterpriseUserInput | Record<string, unknown>): MappedScimEnterpriseUser {
  const record = input as Record<string, unknown>;
  const extRaw = record[SCIM_ENTERPRISE_USER_SCHEMA];
  const ext = extRaw && typeof extRaw === "object" && !Array.isArray(extRaw) ? (extRaw as ScimEnterpriseUserInput) : undefined;
  const flat = input as ScimEnterpriseUserInput;

  const rawDept = ext?.department !== undefined ? ext.department
    : flat.department !== undefined ? flat.department
    : ext?.division !== undefined ? ext.division
    : flat.division;
  const mappedDept = mapScimDepartmentPath(rawDept);

  const rawCode = ext?.departmentCode ?? flat.departmentCode;
  const departmentCode = typeof rawCode === "string" ? normalizeDepartmentCode(rawCode) : undefined;

  const cleanText = (value: unknown): string | null | undefined => {
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, PROFILE_FIELD_MAX) : null;
  };

  const title = cleanText(flat.title !== undefined ? flat.title : ext?.title);
  const employeeId = cleanText(ext?.employeeNumber !== undefined ? ext.employeeNumber : flat.employeeNumber);
  const costCenter = cleanText(ext?.costCenter !== undefined ? ext.costCenter : flat.costCenter);

  const rawManager = ext?.manager !== undefined ? ext.manager : flat.manager;
  let managerRef: string | null | undefined;
  if (rawManager === null) {
    managerRef = null;
  } else if (typeof rawManager === "string") {
    managerRef = rawManager.trim() || null;
  } else if (rawManager && typeof rawManager === "object") {
    const val = (rawManager as { value?: unknown }).value;
    if (val === null) managerRef = null;
    else if (typeof val === "string") managerRef = val.trim() || null;
  }

  return {
    ...(mappedDept ? { departmentPath: mappedDept.displayPath, departmentSegments: mappedDept.segments } : { departmentSegments: [] }),
    ...(departmentCode ? { departmentCode } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(employeeId !== undefined ? { employeeId } : {}),
    ...(costCenter !== undefined ? { costCenter } : {}),
    ...(managerRef !== undefined ? { managerRef } : {}),
  };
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
    groupId: { type: "string", minLength: 1, description: "Automatic department group id covering this department and all descendants (DEP-022)." },
    directGroupId: { type: "string", minLength: 1, description: "Automatic department group id covering direct members of this department only (DEP-022)." },
    chatSpaceId: { type: ["string", "null"], description: "Optional linked Chat space conversation id, or null when disabled (DEP-023)." },
    chatSpaceIncludeDescendants: { type: "boolean", description: "Whether the linked Chat space tracks descendant departments (defaults to true)." },
  },
};

export const orgChartDepartmentRefSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["id", "name"],
  properties: {
    id: { type: "string", minLength: 1 },
    name: { type: "string", minLength: 1 },
    displayPath: { type: "string", minLength: 1 },
  },
};

export const orgChartPersonSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["userId", "name", "directReportCount"],
  properties: {
    userId: { type: "string", minLength: 1 },
    name: { type: "string" },
    email: { type: "string" },
    picture: { type: "string" },
    title: { type: "string" },
    managerId: { type: ["string", "null"] },
    employeeId: { type: "string" },
    costCenter: { type: "string" },
    directReportCount: { type: "integer", minimum: 0 },
    primaryDepartment: orgChartDepartmentRefSchema,
    secondaryDepartments: { type: "array", items: orgChartDepartmentRefSchema },
    isDepartmentHead: { type: "boolean" },
  },
};

export const orgChartViewSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["managers", "peers", "directReports", "roots"],
  properties: {
    focus: orgChartPersonSchema,
    managers: { type: "array", items: orgChartPersonSchema },
    peers: { type: "array", items: orgChartPersonSchema },
    directReports: { type: "array", items: orgChartPersonSchema },
    roots: { type: "array", items: orgChartPersonSchema },
    department: {
      type: "object", additionalProperties: false, required: ["id", "name", "heads"],
      properties: {
        id: { type: "string", minLength: 1 },
        name: { type: "string", minLength: 1 },
        displayPath: { type: "string", minLength: 1 },
        heads: { type: "array", items: orgChartPersonSchema },
      },
    },
    directoryRestricted: { type: "boolean" },
  },
};

export const csvDepartmentImportResultSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["dryRun", "applied", "summary", "departments", "members", "warnings", "errors"],
  properties: {
    dryRun: { type: "boolean" },
    applied: { type: "boolean" },
    summary: {
      type: "object", additionalProperties: false,
      required: ["rows", "departmentsCreated", "departmentsUpdated", "departmentsMoved", "departmentsUnchanged", "membersUpdated", "membersUnchanged", "warningCount", "errorCount"],
      properties: {
        rows: { type: "integer", minimum: 0 },
        departmentsCreated: { type: "integer", minimum: 0 },
        departmentsUpdated: { type: "integer", minimum: 0 },
        departmentsMoved: { type: "integer", minimum: 0 },
        departmentsUnchanged: { type: "integer", minimum: 0 },
        membersUpdated: { type: "integer", minimum: 0 },
        membersUnchanged: { type: "integer", minimum: 0 },
        warningCount: { type: "integer", minimum: 0 },
        errorCount: { type: "integer", minimum: 0 },
      },
    },
    departments: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["row", "action", "displayPath"],
        properties: {
          row: { type: "integer", minimum: 1 },
          action: { enum: ["create", "update", "move", "unchanged"] },
          displayPath: { type: "string", minLength: 1 },
          departmentId: { type: "string" },
          code: { type: "string" },
          previousPath: { type: "string" },
        },
      },
    },
    members: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["row", "action", "userId", "fieldsChanged"],
        properties: {
          row: { type: "integer", minimum: 1 },
          action: { enum: ["update", "unchanged"] },
          userId: { type: "string" },
          email: { type: "string" },
          primaryDepartmentPath: { type: ["string", "null"] },
          secondaryDepartmentPaths: { type: "array", items: { type: "string" } },
          fieldsChanged: { type: "array", items: { type: "string" } },
        },
      },
    },
    warnings: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["row", "code", "message"],
        properties: { row: { type: "integer", minimum: 0 }, column: { type: "string" }, code: { type: "string" }, message: { type: "string" } },
      },
    },
    errors: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["row", "code", "message"],
        properties: { row: { type: "integer", minimum: 0 }, column: { type: "string" }, code: { type: "string" }, message: { type: "string" } },
      },
    },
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
    employeeType: { type: ["string", "null"], maxLength: PROFILE_FIELD_MAX, description: "Employee type (e.g. full_time, contractor); null or empty string clears it." },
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

export const adminScopeTargetSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["departmentId", "includeDescendants"],
  properties: {
    departmentId: { type: "string", minLength: 1, description: "Department id covered by this administrative scope." },
    includeDescendants: { type: "boolean", description: "Whether descendant departments under this department are included." },
  },
};

export const adminScopeSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "workspaceId", "principalKind", "principalId", "role", "scopes", "privileges", "createdAt", "createdBy", "updatedAt", "version"],
  properties: {
    id: { type: "string", minLength: 1, description: "Unique admin scope assignment id." },
    workspaceId: { type: "string", minLength: 1, description: "Organization id." },
    principalKind: { enum: ["user", "group"], description: "Whether the delegated administrator is a user or a group." },
    principalId: { type: "string", minLength: 1, description: "User id or group id receiving the delegated scope." },
    principalName: { type: "string", description: "Display name of the user or group." },
    principalEmail: { type: "string", description: "Email address of the user or group, when set." },
    role: { type: "string", minLength: 1, maxLength: 80, description: "Named delegated administrative role, such as department_admin." },
    scopes: { type: "array", minItems: 1, items: adminScopeTargetSchema, description: "Departments covered by this administrative scope." },
    privileges: { type: "array", minItems: 1, items: { enum: [...delegatableAdminPrivileges] }, description: "Scoped privileges granted to this administrator." },
    createdAt: { type: "integer", minimum: 0, description: "Creation timestamp in milliseconds." },
    createdBy: { type: "string", minLength: 1, description: "User id of the administrator who created this scope." },
    updatedAt: { type: "integer", minimum: 0, description: "Last update timestamp in milliseconds." },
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

export const isValidDepartment = lazyValidator<Department>(departmentSchema);
export const isValidDepartmentMember = lazyValidator<DepartmentMember>(departmentMemberSchema);
export const isValidDepartmentHead = lazyValidator<DepartmentHead>(departmentHeadSchema);
export const isValidMemberProfileFields = lazyValidator<MemberProfileFields>(memberProfileFieldsSchema);
export const isValidDepartmentAudience = lazyValidator<DepartmentAudience>(departmentAudienceSchema);
export const isValidAdminScope = lazyValidator<AdminScope>(adminScopeSchema);
export const isValidOrgChartView = lazyValidator<OrgChartView>(orgChartViewSchema);
export const isValidCsvDepartmentImportResult = lazyValidator<CsvDepartmentImportResult>(csvDepartmentImportResultSchema);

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
    employeeType: { type: "string" },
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
    description: "Updates an organization member's profile fields (title, managerId, employeeId, costCenter). Validates that managerId belongs to the same organization and refuses self-management or transitive reporting cycles, emitting organization.member.changed. For organization or scoped department administrators.",
    input: {
      type: "object", additionalProperties: false, required: ["userId"],
      properties: {
        userId: { type: "string", minLength: 1, description: "Member user id." },
        title: { type: ["string", "null"], maxLength: PROFILE_FIELD_MAX, description: "Job title; null or empty clears it." },
        managerId: { type: ["string", "null"], description: "Manager's user id in the same organization; null clears it." },
        employeeId: { type: ["string", "null"], maxLength: PROFILE_FIELD_MAX, description: "Employee identifier; null or empty clears it." },
        costCenter: { type: ["string", "null"], maxLength: PROFILE_FIELD_MAX, description: "Cost center; null or empty clears it." },
        employeeType: { type: ["string", "null"], maxLength: PROFILE_FIELD_MAX, description: "Employee type (e.g. full_time, contractor); null or empty clears it." },
      },
    },
    output: memberProfileOutputSchema,
  },
  exportDirectory: {
    ...base, ...directoryChannels, id: "organization.directory.export", kind: "query", effect: "none", idempotent: true, audited: true,
    acts: [{ act: "export", resource: "organization.directory" }],
    description: "Exports the visible organization member directory as OWASP-safe CSV. Enforces directory visibility (organization.directoryVisibility): callers who may not see the department structure receive no department columns.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        departmentId: { type: "string", minLength: 1, description: "Optional visible department id to filter exported members." },
        includeDescendants: { type: "boolean", description: "When filtering by departmentId, include descendant departments (defaults to true)." },
      },
    },
    output: {
      type: "object", additionalProperties: false, required: ["csv", "columns", "includeDepartments", "rowCount"],
      properties: {
        csv: { type: "string", description: "RFC 4180 CSV text with OWASP spreadsheet formula protection." },
        columns: { type: "array", items: { type: "string" }, description: "Column headers included in the CSV." },
        includeDepartments: { type: "boolean", description: "Whether department columns were included under the caller's directory visibility." },
        rowCount: { type: "integer", minimum: 0, description: "Number of member rows exported." },
      },
    },
  },
  orgChart: {
    ...base, ...directoryChannels, id: "organization.orgchart.get", kind: "query", effect: "none", idempotent: true,
    acts: [{ act: "read", resource: "organization.directory" }],
    description: "Returns the interactive organizational chart centered on a person (or filtered by a visible department): manager reporting chain up to root, peers, direct reports, primary and secondary departments, department heads, job title, employee ID and cost center. Strictly enforces organization.directoryVisibility and cross-organization isolation. Guests do not see the directory.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        userId: { type: "string", minLength: 1, description: "User id to focus the reporting chain on; defaults to the caller when omitted and no departmentId is supplied." },
        departmentId: { type: "string", minLength: 1, description: "Optional visible department id to filter the org chart and show its heads and reporting roots." },
      },
    },
    output: orgChartViewSchema,
  },
  setChatSpace: {
    ...base, ...adminChannels, id: "organization.department.space.set", kind: "command", effect: "write", idempotent: true,
    acts: [{ act: "edit", resource: DEPARTMENT_RESOURCE, target: "id" }],
    description: "Enables, synchronizes or disables the optional department Chat space linked to an active department (DEP-023). Creating or syncing a space respects organization chat.* policies and automatically adds department members and removes departed members. For organization administrators or department administrators with groups.department over the department.",
    input: {
      type: "object", additionalProperties: false, required: ["id", "enabled"],
      properties: {
        id: { type: "string", minLength: 1, description: "Active department id." },
        ownerId: { type: "string", minLength: 1, description: "Choose an eligible department member. Required for a new nonempty space with automatic acceptance. Otherwise appoint the owner after they join." },
        managerIds: { type: "array", uniqueItems: true, items: { type: "string", minLength: 1 }, description: "Appoint these department members as space managers." },
        appointHeads: { type: "boolean", description: "Also appoint current department heads who are active space members as managers on this sync only." },
        enabled: { type: "boolean", description: "True to enable or re-sync the department Chat space; false to unlink automatic sync." },
        includeDescendants: { type: "boolean", description: "Include subdepartments. Defaults to the current link or, for a new link, true for organization admins and false for delegates." },
        name: { type: "string", minLength: 1, maxLength: DEPARTMENT_NAME_MAX, description: "Optional custom space name when creating the Chat space; defaults to the department name." },
      },
    },
    output: departmentSchema,
  },
  importCsv: {
    ...base, ...adminChannels, id: "organization.department.import.csv", kind: "command", effect: "write", idempotent: true,
    acts: [{ act: "import", resource: DEPARTMENT_RESOURCE, reaches: ["people"] }],
    description: "Imports departments and member department/profile fields (primary and secondary Google-style /Sales/East paths, code, title, manager, employeeId, costCenter) from RFC 4180 CSV. With dryRun true (default), previews exact creates, updates, moves, warnings and errors with zero database writes. With dryRun false, applies all changes atomically and idempotently while enforcing depth limits, reporting-cycle checks, CSV formula-injection guards and delegated admin scopes.",
    input: {
      type: "object", additionalProperties: false, required: ["csv"],
      properties: {
        csv: { type: "string", minLength: 1, maxLength: CSV_IMPORT_MAX_BYTES, description: "RFC 4180 CSV text using Google-style /Sales/East department paths." },
        dryRun: { type: "boolean", description: "When true (default), validates and previews exact changes without writing to the database. Set to false to apply atomically." },
      },
    },
    output: csvDepartmentImportResultSchema,
  },
} satisfies Record<string, CapabilityDefinition>;

export const adminScopeCapabilities = {
  list: {
    ...base, ...directoryChannels, id: "organization.adminscope.list", kind: "query", effect: "none", idempotent: true,
    acts: [{ act: "read", resource: ADMIN_SCOPE_RESOURCE }],
    description: "Lists delegated department administrator scopes in the caller's organization. Organization administrators see all scopes; department administrators see their own active scopes and scopes within departments where they hold adminscopes.manage.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        departmentId: { type: "string", minLength: 1, description: "Optional department id to filter scopes that cover this department." },
        principalId: { type: "string", minLength: 1, description: "Optional user or group id to filter scopes." },
        mine: { type: "boolean", description: "When true, returns only the active delegated scopes that apply to the caller." },
      },
    },
    output: {
      type: "object", additionalProperties: false, required: ["scopes"],
      properties: { scopes: { type: "array", items: adminScopeSchema } },
    },
  },
  assign: {
    ...base, ...adminChannels, id: "organization.adminscope.assign", kind: "command", effect: "write", idempotent: true,
    acts: [{ act: "change_role", resource: ADMIN_SCOPE_RESOURCE, reaches: ["people"] }],
    description: "Assigns or updates a delegated department administrator scope over one or more department subtrees with explicit delegatable privileges. Department administrators may only assign inside their own scope and never with privileges they lack.",
    input: {
      type: "object", additionalProperties: false, required: ["principalKind", "principalId", "scopes", "privileges"],
      properties: {
        id: { type: "string", minLength: 1, description: "Optional existing scope id to update." },
        principalKind: { enum: ["user", "group"], description: "Whether the delegated administrator is a user or a group." },
        principalId: { type: "string", minLength: 1, description: "User id or group id receiving the delegated scope." },
        role: { type: "string", minLength: 1, maxLength: 80, description: "Role name, defaulting to department_admin." },
        scopes: {
          type: "array", minItems: 1, description: "Departments covered by this scope.",
          items: {
            type: "object", additionalProperties: false, required: ["departmentId"],
            properties: {
              departmentId: { type: "string", minLength: 1, description: "Target department id." },
              includeDescendants: { type: "boolean", description: "Include descendant departments (defaults to false)." },
            },
          },
        },
        privileges: { type: "array", minItems: 1, items: { enum: [...delegatableAdminPrivileges] }, description: "Explicit department privileges to grant." },
        expectedVersion: { type: "integer", minimum: 1, description: "Optional expected version when updating an existing scope." },
      },
    },
    output: adminScopeSchema,
  },
  revoke: {
    ...base, ...adminChannels, id: "organization.adminscope.revoke", kind: "command", effect: "destructive", idempotent: true,
    acts: [{ act: "revoke", resource: ADMIN_SCOPE_RESOURCE, target: "id" }],
    description: "Revokes a delegated department administrator scope by id. Takes effect immediately on all subsequent calls (within 5 seconds) and emits organization.adminscope.changed.",
    input: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: {
        id: { type: "string", minLength: 1, description: "Admin scope id to revoke, as returned by organization.adminscope.list." },
      },
    },
    output: {
      type: "object", additionalProperties: false, required: ["revoked"],
      properties: { revoked: { type: "string", description: "Id of the revoked admin scope." } },
    },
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
        fields: { type: "array", items: { enum: ["name", "code", "sortOrder", "heads", "chatSpace"] }, description: "Which fields changed." },
        name: { type: "string", description: "Updated department name." },
        code: { type: ["string", "null"], description: "Updated department code, or null if cleared." },
        sortOrder: { type: "integer", description: "Updated sort order." },
        headIds: { type: "array", items: { type: "string" }, description: "Updated ordered head user ids." },
        chatSpaceId: { type: ["string", "null"], description: "Linked Chat space conversation id, or null when unlinked." },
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
  policyChanged: {
    type: "organization.department.policy.changed", version: 1, resource: DEPARTMENT_RESOURCE,
    description: "Moving a person or department changed the effective settings of one or more members.",
    data: {
      type: "object", additionalProperties: false, required: ["reason", "affectedUserIds", "affectedSettings"],
      properties: {
        reason: { enum: ["member_moved", "department_moved"], description: "Why effective policies changed." },
        departmentId: { type: ["string", "null"], description: "Department involved in the move, if any." },
        affectedUserIds: { type: "array", items: { type: "string" }, description: "Members whose effective settings changed." },
        affectedSettings: { type: "array", items: { type: "string" }, description: "Setting keys whose effective values changed." },
      },
    },
  },
  adminScopeChanged: {
    type: "organization.adminscope.changed", version: 1, resource: ADMIN_SCOPE_RESOURCE,
    description: "A delegated department administrator scope was assigned, updated or revoked.",
    data: {
      type: "object", additionalProperties: false, required: ["action", "scopeId", "principalKind", "principalId", "role", "scopes", "privileges", "version"],
      properties: {
        action: { enum: ["assigned", "updated", "revoked"], description: "Whether the admin scope was assigned, updated or revoked." },
        scopeId: { type: "string", description: "Id of the admin scope." },
        principalKind: { enum: ["user", "group"], description: "Whether the principal is a user or a group." },
        principalId: { type: "string", description: "User id or group id of the delegated administrator." },
        role: { type: "string", description: "Named delegated role." },
        scopes: { type: "array", items: adminScopeTargetSchema, description: "Department targets covered by this scope." },
        privileges: { type: "array", items: { enum: [...delegatableAdminPrivileges] }, description: "Privileges granted or revoked." },
        version: { type: "integer", description: "Version of the admin scope record." },
      },
    },
  },
} satisfies Record<string, EventDefinition>;
