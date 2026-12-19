import type { ExecutionContext } from "@open-workspace/core/context";
import type { LibraryManagement, LibraryType, OrgTemplateSummary } from "@open-workspace/core/document-management";
import { WorkspaceError } from "@open-workspace/core/errors";
import { isUnrestrictedOrgAdmin, originalWorkspaceRole, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { Identity } from "@open-workspace/server-core/identity";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { LibraryTypeRecord, OfficeRepository, OrgTemplateEntry, OrgTemplateRecord } from "./locale/repository.ts";

export interface LibraryServices {
  repository: OfficeRepository;
  memberships: () => Memberships | undefined;
  privileges: () => AdminPrivilegeService | undefined;
  identity: () => Identity | undefined;
}

export function publicType({ workspace: _workspace, ...type }: LibraryTypeRecord): LibraryType {
  return type;
}

export function templateConflict(): never {
  throw new WorkspaceError("conflict", "This template or its type changed. Read it again before saving.");
}

export function missingTemplate(): never {
  throw new WorkspaceError("not_found", "No such template is available.");
}

/** A request's audience is derived from current membership. Management grants never widen the member gallery. */
export async function libraryAccess(services: LibraryServices, context: ExecutionContext, management = false, checkDepartments = false) {
  const { workspace, actor } = context;
  const directory = services.memberships();
  const stored = await services.repository.templateTypes(workspace);
  const types = new Map(stored.map(type => [type.id, type]));
  const departments = checkDepartments || stored.some(type => type.scope === "department") || management
    ? await directory?.listDepartments?.(workspace) ?? [] : [];
  const names = new Map(departments.map(row => [row.id, row.displayPath]));
  const role = originalWorkspaceRole(context);
  const member = !!role && role !== "guest";
  const direct = member && departments.length ? await directory?.memberDepartments?.(workspace, actor.id) : undefined;
  const memberOf = new Set([direct?.primaryDepartmentId, ...direct?.secondaryDepartmentIds ?? []]);

  let deployment = false, organization = false;
  const delegated = new Set<string>();
  if (management && member && actor.kind !== "service" && (!context.delegation || context.delegation.administer)) {
    deployment = context.scopes.includes("admin") && await services.identity()?.isDeploymentAdministrator?.(actor.id) === true;
    const privileges = services.privileges();
    const grants = ["office.library.manage", "office.templates.manage"];
    organization = isUnrestrictedOrgAdmin(context);
    if (!organization && privileges) {
      const scope = await privileges.scopeForPrivileges(context, grants);
      organization = scope?.mode === "organization";
      if (scope?.mode === "department") {
        const allowed = await privileges.activeScopedDepartmentIds(workspace, actor.id, grants);
        for (const id of allowed ?? []) delegated.add(id);
      }
    }
  }

  function managesDepartment(id: string) {
    return names.has(id) && (organization || delegated.has(id));
  }
  function manages(type: Pick<LibraryType, "scope" | "departmentId">) {
    if (type.scope === "deployment") return deployment;
    if (type.scope === "organization") return organization;
    return !!type.departmentId && managesDepartment(type.departmentId);
  }
  function writable(id?: string) {
    if (id === undefined) {
      if (!organization) throw new WorkspaceError("forbidden", "Choose a template type you administer.");
      return undefined;
    }
    const type = types.get(id);
    if (!type || !manages(type)) return missingTemplate();
    return type;
  }
  function typeOf(entry: OrgTemplateEntry) {
    if (!entry.typeId) return undefined;
    const type = types.get(entry.typeId);
    if (!type || type.kind !== entry.kind || type.workspace !== entry.workspace) return undefined;
    return type;
  }
  function visible(entry: OrgTemplateEntry, manageOnly = false) {
    const type = typeOf(entry);
    if (entry.typeId && !type) return false;
    if ((!type || type.scope !== "deployment") && entry.workspace !== workspace) return false;
    if (manageOnly) return type ? manages(type) : organization;
    if (!member || type?.archived || entry.status !== "published") return false;
    return !type || receives(type);
  }
  function summary(record: OrgTemplateEntry & { snapshot?: unknown }): OrgTemplateSummary {
    const { workspace: _workspace, snapshot: _snapshot, ...result } = record;
    const type = typeOf(record);
    if (!management || !(type ? manages(type) : organization)) delete result.sourceFileId;
    if (!type) return result;
    result.category = type.name;
    result.scope = type.scope;
    if (type.departmentId) {
      result.departmentId = type.departmentId;
      result.departmentName = names.get(type.departmentId);
    }
    // A global template must not expose an originating tenant's Drive or account identifiers.
    if (type.scope === "deployment") {
      delete result.sourceFileId;
      result.createdBy = "";
      result.updatedBy = "";
    }
    return result;
  }
  async function find(id: string, manageOnly = false): Promise<OrgTemplateRecord> {
    const entry = await services.repository.orgTemplate(workspace, id, true);
    if (!entry || !visible(entry, manageOnly)) return missingTemplate();
    return entry;
  }
  function receives(type: Pick<LibraryType, "scope" | "departmentId">) {
    if (type.scope !== "department") return true;
    return !!type.departmentId && names.has(type.departmentId) && memberOf.has(type.departmentId);
  }
  function settings(): LibraryManagement {
    return {
      deployment, organization,
      departments: departments.filter(dept => managesDepartment(dept.id)).map(dept => ({ id: dept.id, name: dept.displayPath })),
      types: stored.filter(manages).sort((a, b) => a.position - b.position || a.name.localeCompare(b.name)).map(publicType),
    };
  }
  function position(entry: OrgTemplateEntry) {
    return typeOf(entry)?.position ?? Number.MAX_SAFE_INTEGER;
  }
  return { manages, receives, writable, visible, find, settings, summary, position };
}
