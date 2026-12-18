import { useEffect, useMemo, useState } from "react";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { useT } from "@open-workspace/client-core/i18n";
import { provideAdminSurface } from "@open-workspace/client-core/surface";
import { Lock, Pencil, Plus, Trash2 } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  adminPrivilegeIds,
  adminRoleCapabilities,
  type AdminPrivilegeDefinition,
  type AdminRole,
  type AdminRoleAssignment,
  type AdminRoleScopeKind,
} from "@open-workspace/core/admin-roles";
import {
  adminScopeCapabilities,
  DEFAULT_DEPARTMENT_ADMIN_ROLE,
  delegatableAdminPrivileges,
  departmentCapabilities,
  type AdminScope,
  type DelegatableAdminPrivilege,
  type Department,
} from "@open-workspace/core/departments";
import { administers, workspaceRoles, type Group, type Member } from "@open-workspace/core/organization";
import { capability, Failure, FormDialog, Heading, useAnswer, useReader, useRefusal, useRoleName } from "./shared";

/**
 * Account › Admin roles:
 * 1. Core workspace roles (owner, admin, member, guest).
 * 2. Prebuilt & custom administrator roles with module-grouped privilege catalog (BP57 Step A; ROL-BP-001, ROL-BP-002).
 * 3. Scoped administrator role assignments (org-wide or department-scoped; ROL-BP-003, ROL-BP-004).
 * 4. Delegated department administrator scopes (`workspace_admin_scopes`; BP51 Step B, DEP-019, DEP-020).
 */
export default function Roles({ delegatedScopes, roleAssignments }: AdminPageProps) {
  const t = useT();
  const reader = useReader();
  const refusal = useRefusal();
  const roleName = useRoleName();
  const members = useAnswer<Member[]>("organization.member.list");
  const groups = useAnswer<Group[]>("organization.group.list");
  const departments = useAnswer<{ departments: Department[] }>(departmentCapabilities.list.id, {});
  // The server lists these older assignments to the organization's administrators and to whoever holds one.
  const readsScopes = reader.deployment || administers(reader.role) || Boolean(delegatedScopes?.length);
  const scopes = useAnswer<{ scopes: AdminScope[] }>(readsScopes ? adminScopeCapabilities.list.id : undefined, {});
  const privilegesCatalog = useAnswer<{ privileges: AdminPrivilegeDefinition[] }>(adminRoleCapabilities.privilegesList.id, {});
  const adminRoles = useAnswer<{ roles: AdminRole[] }>(adminRoleCapabilities.list.id, {});
  const assignments = useAnswer<{ assignments: AdminRoleAssignment[] }>(adminRoleCapabilities.assignmentList.id, {});

  const [assigning, setAssigning] = useState(false);
  const [revoking, setRevoking] = useState<AdminScope>();
  const [creatingRole, setCreatingRole] = useState(false);
  const [editingRole, setEditingRole] = useState<AdminRole>();
  const [deletingRole, setDeletingRole] = useState<AdminRole>();
  const [assigningAdminRole, setAssigningAdminRole] = useState(false);
  const [revokingAssignment, setRevokingAssignment] = useState<AdminRoleAssignment>();
  const [actionError, setActionError] = useState("");

  useEffect(() => provideAdminSurface({
    app: "admin",
    page: "console.roles",
    ...(editingRole ? { selectedRoleId: editingRole.id } : deletingRole ? { selectedRoleId: deletingRole.id } : {}),
  }, "#/admin/p/console.roles", "editor"), [editingRole, deletingRole]);

  const effectivePrivileges = useMemo(
    () => new Set([
      ...(delegatedScopes ?? []).flatMap((scope) => scope.privileges),
      ...(roleAssignments ?? []).flatMap((entry) => entry.effectivePrivileges ?? []),
    ]),
    [delegatedScopes, roleAssignments],
  );
  const canManageScopes = reader.administers || effectivePrivileges.has("adminscopes.manage");
  const canManageAdminRoles = reader.administers || effectivePrivileges.has(adminPrivilegeIds.adminRolesManage);

  const deptById = useMemo(
    () => new Map((departments.answer?.departments ?? []).map((dept) => [dept.id, dept])),
    [departments.answer],
  );
  const privilegeById = useMemo(
    () => new Map((privilegesCatalog.answer?.privileges ?? []).map((priv) => [priv.id, priv])),
    [privilegesCatalog.answer],
  );
  const holders = (role: string) => (members.answer ?? []).filter((member) => member.role === role && member.state === "active");
  const activeMembers = useMemo(
    () => (members.answer ?? []).filter((member) => member.state === "active" && member.role !== "guest"),
    [members.answer],
  );
  const activeDepartments = useMemo(
    () => (departments.answer?.departments ?? []).filter((dept) => dept.state === "active"),
    [departments.answer],
  );

  const reloadAll = () => {
    adminRoles.reload();
    assignments.reload();
    scopes.reload();
  };

  return <>
    <Heading title={t("organization.roles.title")} lead={t("organization.roles.lead")}/>
    <Failure text={members.failure}/>
    <div className="ad-scroll"><table className="ad-table ad-records og-table og-roles og-core-roles-table" aria-label={t("organization.roles.title")}>
      <thead><tr><th>{t("organization.role")}</th><th>{t("organization.roles.may")}</th><th>{t("organization.roles.held")}</th></tr></thead>
      <tbody>{workspaceRoles.map((role) => {
        const who = holders(role);
        return <tr key={role}>
          <td><strong>{roleName(role)}</strong></td>
          <td>{t(`organization.roles.${role}`)}</td>
          <td className="og-role-holders" data-label={t("organization.roles.held")}>{!members.answer ? "…" : role === "owner" || role === "admin"
            ? who.map((member) => member.name).join(", ") || "—"
            : t("organization.roles.count", { count: who.length })}</td>
        </tr>;
      })}</tbody>
    </table></div>

    {/* Prebuilt & Custom Administrator Roles (BP57 Step A) */}
    <section className="og-section" aria-label={t("organization.adminroles.title")}>
      <div className="og-dept-subhead">
        <div>
          <h2>{t("organization.adminroles.title")}</h2>
          <p className="ad-lead">{t("organization.adminroles.lead")}</p>
        </div>
        {canManageAdminRoles && <button type="button" className="ad-button primary" onClick={() => { setActionError(""); setCreatingRole(true); }}>
          <Plus size={16}/>{t("organization.adminroles.create")}
        </button>}
      </div>
      <Failure text={adminRoles.failure || actionError}/>
      {!adminRoles.answer && !adminRoles.failure && <p className="ad-message" role="status">{t("organization.loading")}</p>}
      {adminRoles.answer && <div className="ad-scroll"><table className="ad-table ad-records og-table og-roles og-roles-table" aria-label={t("organization.adminroles.title")}>
        <thead><tr>
          <th>{t("organization.name")}</th>
          <th>{t("organization.adminroles.scope")}</th>
          <th>{t("organization.adminscopes.privileges")}</th>
          {canManageAdminRoles && <th><span className="og-hidden">{t("organization.actions")}</span></th>}
        </tr></thead>
        <tbody>{adminRoles.answer.roles.map((role) => <tr key={role.id}>
          <td>
            <strong>{role.name}</strong>{" "}
            {role.prebuilt
              ? <span className="og-dept-badge"><Lock size={14}/> {t("organization.adminroles.prebuiltBadge")}</span>
              : <span className="og-dept-badge primary">{t("organization.adminroles.customBadge")}</span>}
            {role.description && <span className="og-reading">{role.description}</span>}
          </td>
          <td data-label={t("organization.adminroles.scope")}>
            <span className="og-dept-badge">
              {role.departmentScopable ? t("organization.adminroles.scopeOrgOrDept") : t("organization.adminroles.scopeOrgOnly")}
            </span>
          </td>
          <td data-label={t("organization.adminscopes.privileges")}>
            {role.allPrivileges || role.privileges.includes("*")
              ? <span className="og-dept-badge primary">{t("organization.adminroles.allPrivileges")}</span>
              : <div className="og-chip-list">
                  {role.privileges.slice(0, 6).map((privId) => <span key={privId} className="og-dept-badge" title={privId}>
                    {privilegeById.get(privId)?.name ?? privId}
                  </span>)}
                  {role.privileges.length > 6 && <span className="og-dept-badge">
                    {t("organization.adminroles.morePrivileges", { count: role.privileges.length - 6 })}
                  </span>}
                </div>}
          </td>
          {canManageAdminRoles && <td className="og-row-actions">
            {role.prebuilt
              ? <span className="og-reading">{t("organization.adminroles.readOnly")}</span>
              : <>
                  <button type="button" className="ad-button" onClick={() => { setActionError(""); setEditingRole(role); }}>
                    <Pencil size={16}/>{t("organization.adminroles.edit")}
                  </button>
                  <button type="button" className="ad-button" onClick={() => { setActionError(""); setDeletingRole(role); }}>
                    <Trash2 size={16}/>{t("organization.adminroles.delete")}
                  </button>
                </>}
          </td>}
        </tr>)}</tbody>
      </table></div>}
    </section>

    {/* Scoped Administrator Role Assignments (BP57 Step A) */}
    <section className="og-section" aria-label={t("organization.adminroles.assignments.title")}>
      <div className="og-dept-subhead">
        <div>
          <h2>{t("organization.adminroles.assignments.title")}</h2>
          <p className="ad-lead">{t("organization.adminroles.assignments.lead")}</p>
        </div>
        {canManageAdminRoles && <button type="button" className="ad-button primary" onClick={() => { setActionError(""); setAssigningAdminRole(true); }}>
          <Plus size={16}/>{t("organization.adminroles.assignments.assign")}
        </button>}
      </div>
      <Failure text={assignments.failure}/>
      {!assignments.answer && !assignments.failure && <p className="ad-message" role="status">{t("organization.loading")}</p>}
      {assignments.answer && (assignments.answer.assignments.length === 0
        ? <p className="ad-message">{t("organization.adminroles.assignments.none")}</p>
        : <div className="ad-scroll"><table className="ad-table og-table" aria-label={t("organization.adminroles.assignments.title")}>
            <thead><tr>
              <th>{t("organization.adminscopes.principal")}</th>
              <th>{t("organization.role")}</th>
              <th>{t("organization.adminroles.scope")}</th>
              {canManageAdminRoles && <th><span className="og-hidden">{t("organization.actions")}</span></th>}
            </tr></thead>
            <tbody>{assignments.answer.assignments.map((entry) => <tr key={entry.id}>
              <td>
                <strong>{entry.principalName ?? entry.principalId}</strong>
                {entry.principalEmail && <span className="og-reading">{entry.principalEmail}</span>}
                <span className="og-dept-badge">{t(`organization.groups.kind.${entry.principalKind}`)}</span>
              </td>
              <td>
                <strong>{entry.roleName ?? entry.roleId}</strong>
                {entry.rolePrebuilt
                  ? <span className="og-reading">{t("organization.adminroles.prebuiltBadge")}</span>
                  : <span className="og-reading">{t("organization.adminroles.customBadge")}</span>}
              </td>
              <td>
                {entry.scopeKind === "organization"
                  ? <span className="og-dept-badge primary">{t("organization.adminroles.entireOrg")}</span>
                  : <div className="og-chip-list">
                      {entry.scopes.map((target) => {
                        const dept = deptById.get(target.departmentId);
                        const label = dept?.displayPath ?? dept?.name ?? target.departmentId;
                        return <span key={target.departmentId} className="og-dept-badge primary">
                          {label} · {target.includeDescendants ? t("organization.adminscopes.andBelow") : t("organization.adminscopes.only")}
                        </span>;
                      })}
                    </div>}
              </td>
              {canManageAdminRoles && <td className="og-row-actions">
                <button type="button" className="ad-button" onClick={() => setRevokingAssignment(entry)}>
                  <Trash2 size={16}/>{t("organization.adminscopes.revoke")}
                </button>
              </td>}
            </tr>)}</tbody>
          </table></div>)}
    </section>

    {/* Legacy BP51 Delegated Department Administrators section (kept for BP51 compatibility & E2E) */}
    {readsScopes && <section className="og-section" aria-label={t("organization.adminscopes.title")}>
      <div className="og-dept-subhead">
        <div>
          <h2>{t("organization.adminscopes.title")}</h2>
          <p className="ad-lead">{t("organization.adminscopes.lead")}</p>
        </div>
        {canManageScopes && <button type="button" className="ad-button primary" onClick={() => { setActionError(""); setAssigning(true); }}>
          <Plus size={16}/>{t("organization.adminscopes.assign")}
        </button>}
      </div>
      <Failure text={scopes.failure || actionError}/>
      {!scopes.answer && !scopes.failure && <p className="ad-message" role="status">{t("organization.loading")}</p>}
      {scopes.answer && (scopes.answer.scopes.length === 0
        ? <p className="ad-message">{t("organization.adminscopes.none")}</p>
        : <div className="ad-scroll"><table className="ad-table og-table" aria-label={t("organization.adminscopes.title")}>
            <thead><tr>
              <th>{t("organization.adminscopes.principal")}</th>
              <th>{t("organization.role")}</th>
              <th>{t("organization.adminscopes.departments")}</th>
              <th>{t("organization.adminscopes.privileges")}</th>
              {canManageScopes && <th><span className="og-hidden">{t("organization.actions")}</span></th>}
            </tr></thead>
            <tbody>{scopes.answer.scopes.map((scope) => <tr key={scope.id}>
              <td>
                <strong>{scope.principalName ?? scope.principalId}</strong>
                {scope.principalEmail && <span className="og-reading">{scope.principalEmail}</span>}
                <span className="og-dept-badge">{t(`organization.groups.kind.${scope.principalKind}`)}</span>
              </td>
              <td><code>{scope.role}</code></td>
              <td>
                <div className="og-chip-list">
                  {scope.scopes.map((target) => {
                    const dept = deptById.get(target.departmentId);
                    const label = dept?.displayPath ?? dept?.name ?? target.departmentId;
                    return <span key={target.departmentId} className="og-dept-badge primary">
                      {label} · {target.includeDescendants ? t("organization.adminscopes.andBelow") : t("organization.adminscopes.only")}
                    </span>;
                  })}
                </div>
              </td>
              <td>
                <div className="og-chip-list">
                  {scope.privileges.map((priv) => <span key={priv} className="og-dept-badge">
                    {t(`organization.adminscopes.priv.${priv}`)}
                  </span>)}
                </div>
              </td>
              {canManageScopes && <td className="og-row-actions">
                <button type="button" className="ad-button" onClick={() => setRevoking(scope)}>
                  <Trash2 size={16}/>{t("organization.adminscopes.revoke")}
                </button>
              </td>}
            </tr>)}</tbody>
          </table></div>)}
    </section>}

    {(creatingRole || editingRole) && <CustomRoleDialog
      role={editingRole}
      privileges={privilegesCatalog.answer?.privileges ?? []}
      onClose={() => { setCreatingRole(false); setEditingRole(undefined); }}
      onSaved={() => { setCreatingRole(false); setEditingRole(undefined); reloadAll(); }}
    />}

    {deletingRole && <FormDialog
      title={t("organization.adminroles.deleteTitle", { name: deletingRole.name })}
      action={t("organization.adminroles.delete")}
      destructive
      onClose={() => setDeletingRole(undefined)}
      onSubmit={() => capability(adminRoleCapabilities.delete.id, { id: deletingRole.id }).then(() => {
        setDeletingRole(undefined);
        reloadAll();
      }, (error: unknown) => {
        setActionError(refusal(error));
        throw error;
      })}>
      <p>{t("organization.adminroles.deleteLead")}</p>
    </FormDialog>}

    {assigningAdminRole && <AssignAdminRoleDialog
      roles={adminRoles.answer?.roles ?? []}
      members={activeMembers}
      groups={groups.answer ?? []}
      departments={activeDepartments}
      onClose={() => setAssigningAdminRole(false)}
      onSaved={() => { setAssigningAdminRole(false); reloadAll(); }}
    />}

    {revokingAssignment && <FormDialog
      title={t("organization.adminroles.assignments.revokeTitle", { name: revokingAssignment.principalName ?? revokingAssignment.principalId })}
      action={t("organization.adminscopes.revoke")}
      destructive
      onClose={() => setRevokingAssignment(undefined)}
      onSubmit={() => capability(adminRoleCapabilities.assignmentRevoke.id, { id: revokingAssignment.id }).then(() => {
        setRevokingAssignment(undefined);
        reloadAll();
      }, (error: unknown) => {
        setActionError(refusal(error));
        throw error;
      })}>
      <p>{t("organization.adminroles.assignments.revokeLead")}</p>
    </FormDialog>}

    {assigning && <AssignScopeDialog
      catalog={privilegeById}
      members={activeMembers}
      groups={groups.answer ?? []}
      departments={activeDepartments}
      onClose={() => setAssigning(false)}
      onSaved={() => { setAssigning(false); reloadAll(); }}
    />}

    {revoking && <FormDialog
      title={t("organization.adminscopes.revokeTitle", { name: revoking.principalName ?? revoking.principalId })}
      action={t("organization.adminscopes.revoke")}
      destructive
      onClose={() => setRevoking(undefined)}
      onSubmit={() => capability(adminScopeCapabilities.revoke.id, { id: revoking.id }).then(() => {
        setRevoking(undefined);
        reloadAll();
      }, (error: unknown) => {
        setActionError(refusal(error));
        throw error;
      })}>
      <p>{t("organization.adminscopes.revokeLead")}</p>
    </FormDialog>}
  </>;
}

function CustomRoleDialog({ role, privileges, onClose, onSaved }: {
  role?: AdminRole;
  privileges: AdminPrivilegeDefinition[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const [name, setName] = useState(role?.name ?? "");
  const [description, setDescription] = useState(role?.description ?? "");
  const [selected, setSelected] = useState<string[]>(role?.privileges ?? []);
  const [filter, setFilter] = useState("");

  const grouped = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const byModule = new Map<string, AdminPrivilegeDefinition[]>();
    for (const priv of privileges) {
      const mod = priv.module ?? "workspace";
      const displayName = priv.name ?? priv.id;
      if (q && !`${priv.id} ${displayName} ${priv.description} ${mod}`.toLowerCase().includes(q)) continue;
      const list = byModule.get(mod) ?? [];
      list.push(priv);
      byModule.set(mod, list);
    }
    return [...byModule.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [privileges, filter]);

  const toggle = (id: string) => {
    setSelected((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
  };

  return <FormDialog
    title={role ? t("organization.adminroles.editTitle", { name: role.name }) : t("organization.adminroles.create")}
    action={t("organization.save")}
    disabled={!name.trim() || selected.length === 0}
    onClose={onClose}
    onSubmit={() => role
      ? capability(adminRoleCapabilities.update.id, {
          id: role.id,
          name: name.trim(),
          description: description.trim(),
          privileges: selected,
          expectedVersion: role.version,
        }).then(onSaved)
      : capability(adminRoleCapabilities.create.id, {
          name: name.trim(),
          description: description.trim(),
          privileges: selected,
        }).then(onSaved)}>
    <label className="og-field">
      {t("organization.name")}
      <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required/>
    </label>
    <label className="og-field">
      {t("organization.description")}
      <input value={description} onChange={(e) => setDescription(e.target.value)} maxLength={400}/>
    </label>
    <label className="og-field">
      {t("organization.adminroles.filterPrivileges")}
      <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={t("organization.adminroles.filterPrivilegesPlaceholder")}/>
    </label>
    <fieldset className="og-dept-fieldset">
      <legend>{t("organization.adminroles.selectedPrivileges", { count: selected.length })}</legend>
      <div className="og-dept-checklist">
        {grouped.map(([mod, list]) => <div key={mod}>
          <p className="og-hint"><strong>{mod}</strong></p>
          {list.map((priv) => <label key={priv.id} className="og-check">
            <input type="checkbox" checked={selected.includes(priv.id)} onChange={() => toggle(priv.id)}/>
            <span>
              <strong>{priv.name ?? priv.id}</strong> (<code>{priv.id}</code>)
              {priv.departmentScopable && <> <span className="og-dept-badge">{t("organization.adminroles.deptScopable")}</span></>}
              <span className="og-reading">{priv.description}</span>
            </span>
          </label>)}
        </div>)}
      </div>
    </fieldset>
  </FormDialog>;
}

function AssignAdminRoleDialog({ roles, members, groups, departments, onClose, onSaved }: {
  roles: AdminRole[];
  members: Member[];
  groups: Group[];
  departments: Department[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const [roleId, setRoleId] = useState(roles[0]?.id ?? "");
  const [principalKind, setPrincipalKind] = useState<"user" | "group">("user");
  const [principalId, setPrincipalId] = useState("");
  const [scopeKind, setScopeKind] = useState<AdminRoleScopeKind>("organization");
  const [departmentId, setDepartmentId] = useState(departments[0]?.id ?? "");
  const [includeDescendants, setIncludeDescendants] = useState(false);

  const chosenRole = roles.find((r) => r.id === roleId);
  const effectiveScopeKind: AdminRoleScopeKind = chosenRole?.departmentScopable ? scopeKind : "organization";

  return <FormDialog
    title={t("organization.adminroles.assignments.assign")}
    action={t("organization.save")}
    disabled={!roleId || !principalId || (effectiveScopeKind === "department" && !departmentId)}
    onClose={onClose}
    onSubmit={() => capability(adminRoleCapabilities.assignmentAssign.id, {
      roleId,
      principalKind,
      principalId,
      scopeKind: effectiveScopeKind,
      ...(effectiveScopeKind === "department" ? { scopes: [{ departmentId, includeDescendants }] } : {}),
    }).then(onSaved)}>
    <label className="og-field">
      {t("organization.role")}
      <SelectControl value={roleId} onChange={(e) => {
        const nextId = e.target.value;
        setRoleId(nextId);
        const nextRole = roles.find((r) => r.id === nextId);
        if (nextRole && !nextRole.departmentScopable) setScopeKind("organization");
      }} required>
        {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
      </SelectControl>
    </label>
    <label className="og-field">
      {t("organization.groups.kind")}
      <SelectControl value={principalKind} onChange={(e) => { setPrincipalKind(e.target.value as "user" | "group"); setPrincipalId(""); }}>
        <option value="user">{t("organization.groups.kind.user")}</option>
        <option value="group">{t("organization.groups.kind.group")}</option>
      </SelectControl>
    </label>
    <label className="og-field">
      {t("organization.adminscopes.principal")}
      <SelectControl value={principalId} onChange={(e) => setPrincipalId(e.target.value)} required>
        <option value="">{t("organization.adminscopes.choosePrincipal")}</option>
        {principalKind === "user"
          ? members.map((member) => <option key={member.userId} value={member.userId}>{member.email ? `${member.name} (${member.email})` : member.name}</option>)
          : groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
      </SelectControl>
    </label>
    <label className="og-field">
      {t("organization.adminroles.scope")}
      <SelectControl value={effectiveScopeKind} disabled={!chosenRole?.departmentScopable} onChange={(e) => setScopeKind(e.target.value as AdminRoleScopeKind)}>
        <option value="organization">{t("organization.adminroles.entireOrg")}</option>
        {chosenRole?.departmentScopable && <option value="department">{t("organization.adminroles.specificDepartment")}</option>}
      </SelectControl>
    </label>
    {!chosenRole?.departmentScopable && <p className="og-hint">{t("organization.adminroles.orgOnlyHint")}</p>}
    {effectiveScopeKind === "department" && <>
      <label className="og-field">
        {t("organization.adminscopes.department")}
        <SelectControl value={departmentId} onChange={(e) => setDepartmentId(e.target.value)} required>
          <option value="">{t("organization.adminscopes.chooseDepartment")}</option>
          {departments.map((dept) => <option key={dept.id} value={dept.id}>{dept.displayPath ?? dept.name}</option>)}
        </SelectControl>
      </label>
      <label className="og-check">
        <input type="checkbox" checked={includeDescendants} onChange={(e) => setIncludeDescendants(e.target.checked)}/>
        <span>{t("organization.departments.includeDescendants")}</span>
      </label>
    </>}
  </FormDialog>;
}

function AssignScopeDialog({ catalog, members, groups, departments, onClose, onSaved }: {
  catalog: ReadonlyMap<string, AdminPrivilegeDefinition>;
  members: Member[];
  groups: Group[];
  departments: Department[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const [principalKind, setPrincipalKind] = useState<"user" | "group">("user");
  const [principalId, setPrincipalId] = useState("");
  const [role, setRole] = useState(DEFAULT_DEPARTMENT_ADMIN_ROLE);
  const [departmentId, setDepartmentId] = useState(departments[0]?.id ?? "");
  const [includeDescendants, setIncludeDescendants] = useState(false);
  const [privileges, setPrivileges] = useState<DelegatableAdminPrivilege[]>([]);

  const togglePrivilege = (priv: DelegatableAdminPrivilege) => {
    setPrivileges((current) => current.includes(priv) ? current.filter((p) => p !== priv) : [...current, priv]);
  };

  return <FormDialog
    title={t("organization.adminscopes.assign")}
    action={t("organization.save")}
    disabled={!principalId || !departmentId || !role.trim() || privileges.length === 0}
    onClose={onClose}
    onSubmit={() => capability(adminScopeCapabilities.assign.id, {
      principalKind,
      principalId,
      role: role.trim(),
      scopes: [{ departmentId, includeDescendants }],
      privileges,
    }).then(onSaved)}>
    <label className="og-field">
      {t("organization.groups.kind")}
      <SelectControl value={principalKind} onChange={(event) => { setPrincipalKind(event.target.value as "user" | "group"); setPrincipalId(""); }}>
        <option value="user">{t("organization.groups.kind.user")}</option>
        <option value="group">{t("organization.groups.kind.group")}</option>
      </SelectControl>
    </label>
    <label className="og-field">
      {t("organization.adminscopes.principal")}
      <SelectControl value={principalId} onChange={(event) => setPrincipalId(event.target.value)} required>
        <option value="">{t("organization.adminscopes.choosePrincipal")}</option>
        {principalKind === "user"
          ? members.map((member) => <option key={member.userId} value={member.userId}>{member.email ? `${member.name} (${member.email})` : member.name}</option>)
          : groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
      </SelectControl>
    </label>
    <label className="og-field">
      {t("organization.role")}
      <input value={role} onChange={(event) => setRole(event.target.value)} maxLength={80} required/>
    </label>
    <label className="og-field">
      {t("organization.adminscopes.department")}
      <SelectControl value={departmentId} onChange={(event) => setDepartmentId(event.target.value)} required>
        <option value="">{t("organization.adminscopes.chooseDepartment")}</option>
        {departments.map((dept) => <option key={dept.id} value={dept.id}>{dept.displayPath ?? dept.name}</option>)}
      </SelectControl>
    </label>
    <label className="og-check">
      <input type="checkbox" checked={includeDescendants} onChange={(event) => setIncludeDescendants(event.target.checked)}/>
      <span>{t("organization.departments.includeDescendants")}</span>
    </label>
    <fieldset className="og-dept-fieldset">
      <legend>{t("organization.adminscopes.privileges")}</legend>
      <div className="og-dept-checklist">
        {delegatableAdminPrivileges.filter(priv => catalog.get(priv)?.departmentScopable).map((priv) => <label key={priv} className="og-check">
          <input type="checkbox" checked={privileges.includes(priv)} onChange={() => togglePrivilege(priv)}/>
          <span>{t(`organization.adminscopes.priv.${priv}`)}</span>
        </label>)}
      </div>
    </fieldset>
  </FormDialog>;
}
