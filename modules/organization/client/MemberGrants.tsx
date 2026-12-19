import { Avatar } from "@open-workspace/client-core/AccountMenu";
import { useT } from "@open-workspace/client-core/i18n";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { ArrowLeft, ShieldCheck } from "@open-workspace/client-core/ui/icons";
import { adminPrivilegeIds, type AdminRoleAssignment, type AdminPrivilegeDefinition } from "@open-workspace/core/admin-roles";
import { delegatableAdminPrivileges, DEFAULT_DEPARTMENT_ADMIN_ROLE, type AdminScope, type Department } from "@open-workspace/core/departments";
import type { Member } from "@open-workspace/core/organization";
import { useHandover } from "./FormerMembers";
import { useDate, useReader, useRoleName } from "./shared";
import "./member-grants.css";

const base = "#/admin/p/console.roles";

export function MemberSelector({ members, selected }: { members: Member[]; selected?: Member }) {
  const t = useT();
  return <div className="og-grant-picker">
    {selected && <a href={base} className="og-link"><ArrowLeft size={16}/>{t("organization.roles.title")}</a>}
    <label>{t("organization.grants.title")}
      <SelectControl value={selected?.userId ?? ""} onChange={event => {
        const id = event.target.value;
        window.location.hash = id ? base + "/person/" + encodeURIComponent(id) : base;
      }}>
        <option value="">{t("organization.grants.select")}</option>
        {members.filter(member => member.role !== "guest").map(member =>
          <option key={member.userId} value={member.userId}>{member.name}{member.email && " · " + member.email}</option>)}
      </SelectControl>
    </label>
  </div>;
}

type Grant = AdminRoleAssignment | AdminScope;

interface Props {
  member: Member;
  members: Member[];
  revision: number;
  assignments?: AdminRoleAssignment[];
  scopes?: AdminScope[];
  departments: Map<string, Department>;
  catalog: Map<string, AdminPrivilegeDefinition>;
  assignRole?: () => void;
  assignScope?: () => void;
  canRevoke: (grant: Grant) => boolean;
  revoke: (grant: Grant) => void;
}

export function MemberGrants({ member, members, assignments, scopes, revision, departments, catalog,
  assignRole, assignScope, canRevoke, revoke }: Props) {
  const t = useT();
  const date = useDate();
  const roleName = useRoleName();
  const reader = useReader();
  const { summary, responsibilities } = useHandover(member, false, revision, true);
  const active = member.state === "active" && member.role !== "guest";
  const ids = new Set(responsibilities?.adminAssignments);
  // A department grant also has a role assignment with the same id. Its named scope is more specific.
  const grants = new Map<string, Grant>();
  for (const grant of [...assignments ?? [], ...scopes ?? []]) {
    if (grant.principalKind === "user" ? grant.principalId === member.userId : ids.has(grant.id)) grants.set(grant.id, grant);
  }
  const names = new Map(members.map(person => [person.userId, person.name]));
  const canReview = reader.holds(adminPrivilegeIds.authorizationReviewRead) && active;
  const loading = !assignments || !scopes || reader.whole && !responsibilities;
  const privilege = (id: string) => delegatableAdminPrivileges.some(value => value === id)
    ? t(`organization.adminscopes.priv.${id}`) : catalog.get(id)?.name ?? id;
  return <section className="og-grants" aria-label={t("organization.grants.title")}>
    <div className="og-grant-profile">
      <Avatar size={48} user={{ id: member.userId, name: member.name, picture: member.picture }}/>
      <div><h1>{member.name}</h1><span className="ad-hint">{roleName(member.role)}{member.email && " · " + member.email}</span></div>
      {active && assignScope && <button type="button" className="ad-button" onClick={assignScope}>{t("organization.adminscopes.assign")}</button>}
      {active && assignRole && <button type="button" className="ad-button primary" onClick={assignRole}>{t("organization.adminroles.assignments.assign")}</button>}
    </div>
    <div className="og-grant-caption">
      <h2>{t("organization.grants.permissions")}</h2>
      {canReview && <a className="og-link" href={`#/admin/p/organization.accessReview/person/${encodeURIComponent(member.userId)}`}>{t("organization.grants.resources")}</a>}
    </div>
    {!reader.whole && <p className="ad-hint">{t("organization.grants.limited")}</p>}
    {!active && <p className="ad-hint">{t("organization.grants.inactive")}</p>}
    {loading ? <p role="status">{t("organization.loading")}</p> : !grants.size && <p className="ad-hint">{t("organization.grants.empty")}</p>}
    {[...grants.values()].map(grant => {
      const direct = grant.principalKind === "user";
      const label = "role" in grant
        ? grant.role === DEFAULT_DEPARTMENT_ADMIN_ROLE ? t("organization.grants.departmentAdmin") : grant.role
        : grant.roleName ?? grant.roleId;
      const privileges = "role" in grant ? grant.privileges : grant.effectivePrivileges ?? [];
      const delegate = privileges.some(id => id === adminPrivilegeIds.adminScopesManage || id === adminPrivilegeIds.adminRolesManage);
      return <article className="og-grant-row" key={grant.id}>
        <ShieldCheck size={21}/>
        <div>
          <strong>{label}</strong>
          <span className="og-dept-badge">{t(delegate ? "organization.grants.delegate" : "organization.grants.noDelegate")}</span>
          <p>{grant.scopes.length ? grant.scopes.map(target =>
            <span key={target.departmentId}>{departments.get(target.departmentId)?.displayPath ?? target.departmentId} · {t(target.includeDescendants ? "organization.adminscopes.andBelow" : "organization.adminscopes.only")}</span>)
            : t("organization.adminroles.entireOrg")}</p>
          <div className="ad-hint">{direct ? t("organization.grants.direct") : t("organization.grants.inherited", { group: grant.principalName ?? grant.principalId })}
            {" · "}{t("organization.grants.by", { name: names.get(grant.createdBy) ?? grant.createdBy, date: date(grant.createdAt) })}</div>
          {privileges.length > 0 && <details open={privileges.length <= 4}>
            <summary>{t("organization.grants.details", { count: privileges.length })}</summary>
            <ul>{privileges.map(id => <li key={id}>{privilege(id)}</li>)}</ul>
          </details>}
        </div>
        {direct && canRevoke(grant) && <button className="ad-button" type="button" onClick={() => revoke(grant)}>{t("organization.adminscopes.revoke")}</button>}
        {!direct && reader.whole && <a className="og-link" href={`#/groups/${encodeURIComponent(grant.principalId)}/members`}>{t("organization.grants.members")}</a>}
      </article>;
    })}
    {summary}
  </section>;
}
