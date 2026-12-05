import { useMemo, useState } from "react";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { useT } from "@open-workspace/client-core/i18n";
import { Plus, Trash2 } from "@open-workspace/client-core/ui/icons";
import {
  adminScopeCapabilities, DEFAULT_DEPARTMENT_ADMIN_ROLE, delegatableAdminPrivileges, departmentCapabilities,
  type AdminScope, type DelegatableAdminPrivilege, type Department,
} from "@open-workspace/core/departments";
import { workspaceRoles, type Group, type Member } from "@open-workspace/core/organization";
import { capability, Failure, FormDialog, Heading, useAnswer, useReader, useRefusal, useRoleName } from "./shared";

/**
 * Account › Admin roles: the organization's four roles, plus delegated department administrator scopes
 * (`workspace_admin_scopes`; BP51 Step B, DEP-019, DEP-020).
 */
export default function Roles({ delegatedScopes }: AdminPageProps) {
  const t = useT();
  const reader = useReader();
  const refusal = useRefusal();
  const roleName = useRoleName();
  const members = useAnswer<Member[]>("organization.member.list");
  const groups = useAnswer<Group[]>("organization.group.list");
  const departments = useAnswer<{ departments: Department[] }>(departmentCapabilities.list.id, {});
  const scopes = useAnswer<{ scopes: AdminScope[] }>(adminScopeCapabilities.list.id, {});
  const [assigning, setAssigning] = useState(false);
  const [revoking, setRevoking] = useState<AdminScope>();
  const [actionError, setActionError] = useState("");

  const canManageScopes = reader.administers
    || Boolean(delegatedScopes?.some((scope) => scope.privileges.includes("adminscopes.manage")));
  const deptById = useMemo(
    () => new Map((departments.answer?.departments ?? []).map((dept) => [dept.id, dept])),
    [departments.answer],
  );
  const holders = (role: string) => (members.answer ?? []).filter((member) => member.role === role && member.state === "active");

  return <>
    <Heading title={t("organization.roles.title")} lead={t("organization.roles.lead")}/>
    <Failure text={members.failure}/>
    <div className="ad-scroll"><table className="ad-table og-table" aria-label={t("organization.roles.title")}>
      <thead><tr><th>{t("organization.role")}</th><th>{t("organization.roles.may")}</th><th>{t("organization.roles.held")}</th></tr></thead>
      <tbody>{workspaceRoles.map((role) => {
        const who = holders(role);
        return <tr key={role}>
          <td><strong>{roleName(role)}</strong></td>
          <td>{t(`organization.roles.${role}`)}</td>
          <td>{!members.answer ? "…" : role === "owner" || role === "admin"
            ? who.map((member) => member.name).join(", ") || "—"
            : t("organization.roles.count", { count: who.length })}</td>
        </tr>;
      })}</tbody>
    </table></div>

    <section className="og-section" aria-label={t("organization.adminscopes.title")}>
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
    </section>

    {assigning && <AssignScopeDialog
      members={(members.answer ?? []).filter((member) => member.state === "active" && member.role !== "guest")}
      groups={groups.answer ?? []}
      departments={(departments.answer?.departments ?? []).filter((dept) => dept.state === "active")}
      onClose={() => setAssigning(false)}
      onSaved={() => { setAssigning(false); scopes.reload(); }}
    />}

    {revoking && <FormDialog
      title={t("organization.adminscopes.revokeTitle", { name: revoking.principalName ?? revoking.principalId })}
      action={t("organization.adminscopes.revoke")}
      destructive
      onClose={() => setRevoking(undefined)}
      onSubmit={() => capability(adminScopeCapabilities.revoke.id, { id: revoking.id }).then(() => {
        setRevoking(undefined);
        scopes.reload();
      }, (error: unknown) => {
        setActionError(refusal(error));
        throw error;
      })}>
      <p>{t("organization.adminscopes.revokeLead")}</p>
    </FormDialog>}
  </>;
}

function AssignScopeDialog({ members, groups, departments, onClose, onSaved }: {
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
  const [includeDescendants, setIncludeDescendants] = useState(true);
  const [privileges, setPrivileges] = useState<DelegatableAdminPrivilege[]>([...delegatableAdminPrivileges]);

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
      <select value={principalKind} onChange={(event) => { setPrincipalKind(event.target.value as "user" | "group"); setPrincipalId(""); }}>
        <option value="user">{t("organization.groups.kind.user")}</option>
        <option value="group">{t("organization.groups.kind.group")}</option>
      </select>
    </label>
    <label className="og-field">
      {t("organization.adminscopes.principal")}
      <select value={principalId} onChange={(event) => setPrincipalId(event.target.value)} required>
        <option value="">{t("organization.adminscopes.choosePrincipal")}</option>
        {principalKind === "user"
          ? members.map((member) => <option key={member.userId} value={member.userId}>{member.email ? `${member.name} (${member.email})` : member.name}</option>)
          : groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
      </select>
    </label>
    <label className="og-field">
      {t("organization.role")}
      <input value={role} onChange={(event) => setRole(event.target.value)} maxLength={80} required/>
    </label>
    <label className="og-field">
      {t("organization.adminscopes.department")}
      <select value={departmentId} onChange={(event) => setDepartmentId(event.target.value)} required>
        <option value="">{t("organization.adminscopes.chooseDepartment")}</option>
        {departments.map((dept) => <option key={dept.id} value={dept.id}>{dept.displayPath ?? dept.name}</option>)}
      </select>
    </label>
    <label className="og-check">
      <input type="checkbox" checked={includeDescendants} onChange={(event) => setIncludeDescendants(event.target.checked)}/>
      <span>{t("organization.departments.includeDescendants")}</span>
    </label>
    <fieldset className="og-dept-fieldset">
      <legend>{t("organization.adminscopes.privileges")}</legend>
      <div className="og-dept-checklist">
        {delegatableAdminPrivileges.map((priv) => <label key={priv} className="og-check">
          <input type="checkbox" checked={privileges.includes(priv)} onChange={() => togglePrivilege(priv)}/>
          <span>{t(`organization.adminscopes.priv.${priv}`)}</span>
        </label>)}
      </div>
    </fieldset>
  </FormDialog>;
}
