import { actions, roles, type AccessExplanation, type Role } from "./access.ts";
import { escapeCsvCell } from "./admin-reports.ts";
import { adminRoleScopeKinds, type AdminRoleScopeKind } from "./admin-roles.ts";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import { adminScopeTargetSchema, type AdminScopeTarget } from "./departments.ts";

export interface DepartmentAssignment {
  primaryDepartmentId: string | null;
  secondaryDepartmentIds: string[];
}

export const assignmentSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["primaryDepartmentId", "secondaryDepartmentIds"],
  properties: {
    primaryDepartmentId: { type: ["string", "null"], minLength: 1 },
    secondaryDepartmentIds: { type: "array", maxItems: 100, items: { type: "string", minLength: 1 } },
  },
};

/*
 * Cross-app Access Review contracts (BP57 Step D; Part A.3.4, A.3.5; ROL-BP-AT-06):
 * - By person: everything one person can reach across every app, with full transitive explanation chains
 *   (direct, standard nested groups, department groups, dynamic groups, organization roles with department
 *   inheritance/root default, target audiences, workspace members, module subjects, and admin roles/scopes).
 * - By subject (group, organization role, department, admin role): every grant/resource it was given AND
 *   every active person who gains access through it.
 * - Audit export (CSV with OWASP formula-injection neutralization, or JSON).
 */

export const AUTHORIZATION_REVIEW_RESOURCE = "authorization.review";

export const accessReviewViaKinds = [
  "direct",
  "group",
  "department_group",
  "dynamic_group",
  "organization_role",
  "audience",
  "members",
  "organization",
  "membership",
  "participant",
  "assignment",
  "approver",
  "respondent",
  "parent",
  "module_subject",
  "owner",
  "container",
  "creator",
] as const;
export type AccessReviewViaKind = (typeof accessReviewViaKinds)[number];

export const accessReviewSubjectKinds = [
  "group",
  "organization.role",
  "department",
  "admin.role",
] as const;
export type AccessReviewSubjectKind = (typeof accessReviewSubjectKinds)[number];

export const publicationActions = ["view", "view_closed_form", "respond", "book"] as const;

/** A public surface is separate from all signed-in grants. Never include a URL, token or visitor identity. */
export interface ReviewPublication {
  type: string;
  id: string;
  name: string;
  action: (typeof publicationActions)[number];
  related?: { type: string; id: string };
}

export interface AccessReviewSource {
  inheritedFrom?: { id: string; name: string };
  path?: string[];
  via: AccessReviewViaKind;
  role: Role;
  subjectKind: string;
  subjectId?: string;
  subjectName?: string;
  /** For `organization_role` or `department_group`: the department where held or matched (e.g. `/Sales/East` or `Organization root`). */
  departmentId?: string | null;
  departmentName?: string;
  departmentPath?: string;
  /** For `dynamic_group`: canonical CEL expression explaining why the person matched. */
  ruleExpression?: string;
  /** Chain of intermediate subjects (e.g. nested group names or role holder scope). */
  chain: string[];
  /** Human-readable explanation suitable for auditors and Admin UI. */
  explanation: string;
  grantedBy: string;
  grantedAt: number;
}

/** What a grant is on. A grant on a part of a resource (decision 0095) names the part and the resource it is inside. */
export interface AccessReviewResource {
  type: string;
  id: string;
  part?: { name: string; parent: { type: string; id: string } };
}

export interface AccessReviewDecision {
  /** Reading can expose availability while withholding the underlying details. */
  readScope?: "availability";
  name?: string;
  owner?: boolean;
  actions?: Partial<AccessExplanation["actions"]>;
  /** Folder or drive names for the restrictions in actions. */
  limitNames?: Record<string, string>;
  protected?: boolean;
}

export interface AccessReviewGrant extends AccessReviewDecision {
  kind: string;
  id: string;
  role: Role;
  name: string;
  resourceName?: string;
  inheritedFrom?: { id: string; name: string };
  path?: string[];
  publication?: ReviewPublication;
  people?: (AccessReviewDecision & { userId: string; name: string; role?: Role })[];
}

export interface AccessReviewResourceEntry extends AccessReviewDecision {
  resource: AccessReviewResource;
  role: Role;
  /** App-specific role names mapped from `role` for `resource.type` via module `resourceRoles`. */
  appRoles: string[];
  sources: AccessReviewSource[];
}

export interface AccessReviewAdminRoleEntry {
  roleId: string;
  roleName: string;
  prebuilt: boolean;
  source: "workspace_role" | "direct" | "group";
  viaGroupId?: string;
  viaGroupName?: string;
  assignmentId?: string;
  scopeKind: AdminRoleScopeKind;
  scopes: AdminScopeTarget[];
  privileges: string[];
  explanation: string;
}

export interface AccessReviewPersonSummary {
  userId: string;
  name: string;
  email?: string;
  workspaceRole: string;
  state: string;
  primaryDepartmentPath?: string;
}

export interface AccessReviewByPersonResult {
  workspace: string;
  generatedAt: number;
  person: AccessReviewPersonSummary;
  entries: AccessReviewResourceEntry[];
  adminRoles: AccessReviewAdminRoleEntry[];
  totalResources: number;
  publications?: ReviewPublication[];
}

export interface AccessReviewSubjectGrant {
  resource: AccessReviewResource;
  role: Role;
  appRoles: string[];
  viaSubjectKind: string;
  viaSubjectId?: string;
  viaSubjectName?: string;
  grantedBy: string;
  grantedAt: number;
}

export interface AccessReviewSubjectPerson {
  userId: string;
  name: string;
  email?: string;
  workspaceRole: string;
  state: string;
  explanation: string;
  departmentId?: string | null;
  departmentPath?: string;
}

export interface AccessReviewBySubjectResult {
  workspace: string;
  generatedAt: number;
  subject: {
    kind: AccessReviewSubjectKind;
    id: string;
    name: string;
    detail?: string;
  };
  grants: AccessReviewSubjectGrant[];
  people: AccessReviewSubjectPerson[];
  totalGrants: number;
  totalPeople: number;
}

export interface AccessReviewExportResult {
  format: "csv" | "json";
  filename: string;
  mediaType: string;
  rowCount: number;
  content: string;
}

/** What a part is and what it is inside, for a row of the export: the id of a part alone says nothing. */
const partOf = ({ part }: AccessReviewResource) => (part ? `${part.name ? `"${part.name}" in ` : ""}${part.parent.type} ${part.parent.id}` : "");

/** Formats a by-person Access Review result as RFC 4180 CSV with OWASP formula-injection neutralization. */
export function formatByPersonReviewCsv(result: AccessReviewByPersonResult): { csv: string; rowCount: number } {
  const header = [
    "userId", "personName", "email", "category", "resourceType", "resourceId",
    "coreRole", "appRoles", "via", "subjectKind", "subjectName", "explanation", "part", "resourceName", "effectiveRole", "owner", "inheritedFrom", "allowedActions", "protected",
  ].map(escapeCsvCell).join(",");
  const lines: string[] = [header];
  for (const entry of result.entries) {
    for (const source of entry.sources) {
      lines.push([
        result.person.userId,
        result.person.name,
        result.person.email ?? "",
        "resource",
        entry.resource.type,
        entry.resource.id,
        source.role,
        entry.appRoles.join("; "),
        source.via,
        source.subjectKind,
        source.subjectName ?? source.subjectId ?? "",
        source.explanation,
        partOf(entry.resource),
        entry.name ?? "",
        entry.role,
        entry.owner ? "yes" : "",
        source.inheritedFrom?.id ?? "",
        entry.actions ? actions.filter(action => entry.actions?.[action]?.allowed).join("; ") : "",
        entry.protected ? "yes" : "",
      ].map(escapeCsvCell).join(","));
    }
  }
  for (const publication of result.publications ?? []) {
    lines.push([
      result.person.userId, result.person.name, result.person.email ?? "", "public_link", publication.type,
      publication.id, "", "", "public_link", "", "", "Anyone with the link", "", publication.name, "", "", "", publication.action, "",
    ].map(escapeCsvCell).join(","));
  }
  for (const adminRole of result.adminRoles) {
    lines.push([
      result.person.userId,
      result.person.name,
      result.person.email ?? "",
      "admin_role",
      "admin.role",
      adminRole.roleId,
      "manager",
      adminRole.roleName,
      adminRole.source,
      "admin.role",
      adminRole.roleName,
      adminRole.explanation,
      "", "", "", "", "", "", "",
    ].map(escapeCsvCell).join(","));
  }
  return { csv: lines.join("\r\n"), rowCount: lines.length - 1 };
}

/** Formats a by-subject Access Review result as RFC 4180 CSV with OWASP formula-injection neutralization. */
export function formatBySubjectReviewCsv(result: AccessReviewBySubjectResult): { csv: string; rowCount: number } {
  const header = [
    "subjectKind", "subjectId", "subjectName", "recordType", "resourceType", "resourceId",
    "coreRole", "appRoles", "userId", "personName", "email", "explanation", "part",
  ].map(escapeCsvCell).join(",");
  const lines: string[] = [header];
  for (const grant of result.grants) {
    lines.push([
      result.subject.kind,
      result.subject.id,
      result.subject.name,
      "grant",
      grant.resource.type,
      grant.resource.id,
      grant.role,
      grant.appRoles.join("; "),
      "",
      "",
      "",
      grant.viaSubjectName ? `Granted via ${grant.viaSubjectKind} '${grant.viaSubjectName}'` : `Direct grant on ${grant.viaSubjectKind}`,
      partOf(grant.resource),
    ].map(escapeCsvCell).join(","));
  }
  for (const person of result.people) {
    lines.push([
      result.subject.kind,
      result.subject.id,
      result.subject.name,
      "person",
      "",
      "",
      "",
      "",
      person.userId,
      person.name,
      person.email ?? "",
      person.explanation,
      "",
    ].map(escapeCsvCell).join(","));
  }
  return { csv: lines.join("\r\n"), rowCount: lines.length - 1 };
}

// JSON Schemas & Capabilities

const inheritedFromSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["id", "name"],
  properties: { id: { type: "string" }, name: { type: "string" } },
};

const publicationSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["type", "id", "name", "action"],
  properties: {
    type: { type: "string" }, id: { type: "string" }, name: { type: "string" }, action: { enum: [...publicationActions] },
    related: { type: "object", additionalProperties: false, required: ["type", "id"], properties: { type: { type: "string" }, id: { type: "string" } } },
  },
};

const decisionProperties = {
  readScope: { enum: ["availability"] }, name: { type: "string" }, owner: { type: "boolean" }, protected: { type: "boolean" },
  limitNames: { type: "object", additionalProperties: { type: "string" } },
  actions: { type: "object", additionalProperties: false, properties: Object.fromEntries(actions.map(action => [action, {
    type: "object", required: ["allowed"], properties: { allowed: { type: "boolean" }, limitedBy: { type: "object" } },
  }])) },
} satisfies Record<string, JsonSchema>;

const accessReviewSourceSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["via", "role", "subjectKind", "chain", "explanation", "grantedBy", "grantedAt"],
  properties: {
    via: { enum: [...accessReviewViaKinds] },
    inheritedFrom: inheritedFromSchema,
    path: { type: "array", items: { type: "string" } },
    role: { enum: [...roles] },
    subjectKind: { type: "string" },
    subjectId: { type: "string" },
    subjectName: { type: "string" },
    departmentId: { type: ["string", "null"] },
    departmentName: { type: "string" },
    departmentPath: { type: "string" },
    ruleExpression: { type: "string" },
    chain: { type: "array", items: { type: "string" } },
    explanation: { type: "string" },
    grantedBy: { type: "string" },
    grantedAt: { type: "number" },
  },
};

const accessReviewResourceSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["type", "id"],
  properties: {
    type: { type: "string" },
    id: { type: "string" },
    part: {
      type: "object",
      description: "Set when the grant is on a part of a resource: the part's name, and the resource it is inside.",
      additionalProperties: false,
      required: ["name", "parent"],
      properties: {
        name: { type: "string" },
        parent: { type: "object", additionalProperties: false, required: ["type", "id"], properties: { type: { type: "string" }, id: { type: "string" } } },
      },
    },
  },
};

const accessReviewResourceEntrySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["resource", "role", "appRoles", "sources"],
  properties: {
    ...decisionProperties,
    resource: accessReviewResourceSchema,
    role: { enum: [...roles] },
    appRoles: { type: "array", items: { type: "string" } },
    sources: { type: "array", items: accessReviewSourceSchema },
  },
};

const accessReviewAdminRoleEntrySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["roleId", "roleName", "prebuilt", "source", "scopeKind", "scopes", "privileges", "explanation"],
  properties: {
    roleId: { type: "string" },
    roleName: { type: "string" },
    prebuilt: { type: "boolean" },
    source: { enum: ["workspace_role", "direct", "group"] },
    viaGroupId: { type: "string" },
    viaGroupName: { type: "string" },
    assignmentId: { type: "string" },
    scopeKind: { enum: [...adminRoleScopeKinds] },
    scopes: { type: "array", items: adminScopeTargetSchema },
    privileges: { type: "array", items: { type: "string" } },
    explanation: { type: "string" },
  },
};

const accessReviewByPersonSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["workspace", "generatedAt", "person", "entries", "adminRoles", "totalResources"],
  properties: {
    workspace: { type: "string" },
    generatedAt: { type: "number" },
    person: {
      type: "object",
      additionalProperties: false,
      required: ["userId", "name", "workspaceRole", "state"],
      properties: {
        userId: { type: "string" },
        name: { type: "string" },
        email: { type: "string" },
        workspaceRole: { type: "string" },
        state: { type: "string" },
        primaryDepartmentPath: { type: "string" },
      },
    },
    entries: { type: "array", items: accessReviewResourceEntrySchema },
    publications: { type: "array", items: publicationSchema },
    adminRoles: { type: "array", items: accessReviewAdminRoleEntrySchema },
    totalResources: { type: "integer", minimum: 0 },
  },
};

const accessReviewBySubjectSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["workspace", "generatedAt", "subject", "grants", "people", "totalGrants", "totalPeople"],
  properties: {
    workspace: { type: "string" },
    generatedAt: { type: "number" },
    subject: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "id", "name"],
      properties: {
        kind: { enum: [...accessReviewSubjectKinds] },
        id: { type: "string" },
        name: { type: "string" },
        detail: { type: "string" },
      },
    },
    grants: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["resource", "role", "appRoles", "viaSubjectKind", "grantedBy", "grantedAt"],
        properties: {
          resource: accessReviewResourceSchema,
          role: { enum: [...roles] },
          appRoles: { type: "array", items: { type: "string" } },
          viaSubjectKind: { type: "string" },
          viaSubjectId: { type: "string" },
          viaSubjectName: { type: "string" },
          grantedBy: { type: "string" },
          grantedAt: { type: "number" },
        },
      },
    },
    people: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["userId", "name", "workspaceRole", "state", "explanation"],
        properties: {
          userId: { type: "string" },
          name: { type: "string" },
          email: { type: "string" },
          workspaceRole: { type: "string" },
          state: { type: "string" },
          explanation: { type: "string" },
          departmentId: { type: ["string", "null"] },
          departmentPath: { type: "string" },
        },
      },
    },
    totalGrants: { type: "integer", minimum: 0 },
    totalPeople: { type: "integer", minimum: 0 },
  },
};

const adminBase = {
  version: 1,
  module: "authorization",
  execution: "inline",
  openWorld: false,
  channels: ["http", "cli"],
  leftOut: administrationLeftOut,
  administrative: true,
  audited: true,
} as const;

export const accessReviewCapabilities = {
  byPerson: {
    ...adminBase,
    id: "authorization.review.byPerson",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: AUTHORIZATION_REVIEW_RESOURCE }],
    description: "Reviews signed-in access through registered resource resolvers, including ownership, shared groups, inherited permission paths and protected parts. Lists public surfaces and scoped administrator roles separately. Requires authorization.review.read or audit.read and writes an audit record.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["userId"],
      properties: {
        userId: { type: "string", minLength: 1, description: "Organization member user id to review." },
        assignment: assignmentSchema,
        offset: { type: "integer", minimum: 0 },
        resourceType: { type: "string", minLength: 1, description: "Optional resource type filter (e.g. drive.file, drive.folder, chat.conversation)." },
        limit: { type: "integer", minimum: 1, maximum: 2000, description: "Optional maximum number of resource entries to return (default 500)." },
      },
    },
    output: accessReviewByPersonSchema,
  },
  byResource: {
    ...adminBase,
    id: "authorization.review.resource",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: AUTHORIZATION_REVIEW_RESOURCE }],
    description: "Reviews direct and inherited grants, ownership, effective member roles and separately available public surfaces for a resource in this organization. Requires access review permission.",
    input: {
      type: "object", additionalProperties: false, required: ["type", "id"],
      properties: { type: { type: "string", minLength: 1 }, id: { type: "string", minLength: 1 } },
    },
    output: { type: "array", items: { type: "object", properties: {
      kind: { type: "string" }, id: { type: "string" }, name: { type: "string" }, role: { type: "string" },
      resourceName: { type: "string" }, inheritedFrom: inheritedFromSchema, path: { type: "array", items: { type: "string" } },
      publication: publicationSchema,
      people: { type: "array", items: { type: "object", properties: {
        ...decisionProperties, userId: { type: "string" }, role: { enum: [...roles] },
      } } },
    } } },
  },
  bySubject: {
    ...adminBase,
    id: "authorization.review.bySubject",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: AUTHORIZATION_REVIEW_RESOURCE }],
    description: "Reviews a group (standard, department, or dynamic), functional organization role, department, or administrator role, returning every resource grant assigned to it across every app and every active person who gains access through it with an explanation. Requires authorization.review.read or audit.read and writes an audit record.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["subjectKind", "subjectId"],
      properties: {
        subjectKind: { enum: [...accessReviewSubjectKinds], description: "Kind of subject to review: group, organization.role, department, or admin.role." },
        subjectId: { type: "string", minLength: 1, description: "Identifier of the group, organization role, department, or admin role." },
        resourceType: { type: "string", minLength: 1, description: "Optional resource type filter." },
        limit: { type: "integer", minimum: 1, maximum: 2000, description: "Optional maximum number of grants to return (default 500)." },
      },
    },
    output: accessReviewBySubjectSchema,
  },
  export: {
    ...adminBase,
    id: "authorization.review.export",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "export", resource: AUTHORIZATION_REVIEW_RESOURCE }],
    description: "Exports a cross-app Access Review (by person or by group, organization role, department, or admin role) as OWASP spreadsheet-formula-safe CSV or structured JSON for compliance audits. Requires authorization.review.read or audit.read and writes an audit record.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["mode", "format"],
      properties: {
        mode: { enum: ["by_person", "by_subject"], description: "Whether to export a person review or a subject (group/role/department) review." },
        format: { enum: ["csv", "json"], description: "Export format: csv (OWASP formula-neutralized) or json." },
        userId: { type: "string", minLength: 1, description: "Member user id when mode is by_person." },
        subjectKind: { enum: [...accessReviewSubjectKinds], description: "Subject kind when mode is by_subject." },
        subjectId: { type: "string", minLength: 1, description: "Subject id when mode is by_subject." },
        resourceType: { type: "string", minLength: 1, description: "Optional resource type filter." },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["format", "filename", "mediaType", "rowCount", "content"],
      properties: {
        format: { enum: ["csv", "json"] },
        filename: { type: "string" },
        mediaType: { type: "string" },
        rowCount: { type: "integer", minimum: 0 },
        content: { type: "string" },
      },
    },
  },
  resourceRolesList: {
    version: 1,
    module: "authorization",
    execution: "inline",
    openWorld: false,
    channels: ["http", "mcp", "cli", "automation"],
    id: "authorization.resourceroles.list",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "authorization.grant" }],
    description: "Lists every module's declared resource-role mapping showing how each workspace resource kind and its app-specific roles map onto the four core roles (viewer, commenter, editor, manager), optionally filtered by module or resourceKind.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        module: { type: "string", minLength: 1, description: "Optional module id filter." },
        resourceKind: { type: "string", minLength: 1, description: "Optional grant resource kind filter." },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["mappings"],
      properties: {
        mappings: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["module", "resourceKind", "roles"],
            properties: {
              module: { type: "string" },
              resourceKind: { type: "string" },
              label: { type: "string" },
              notes: { type: "string" },
              roles: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["role", "coreRole"],
                  properties: {
                    role: { type: "string" },
                    coreRole: { enum: [...roles] },
                    description: { type: "string" },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
} as const satisfies Record<string, CapabilityDefinition>;
