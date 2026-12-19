import { Avatar } from "@open-workspace/client-core/AccountMenu";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { Button } from "@open-workspace/client-core/ui/Button";
import { ArrowLeft, Check, ChevronDown, ShieldCheck, Users } from "@open-workspace/client-core/ui/icons";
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
    {selected && <Button size="sm" variant="text" href={base} icon={ArrowLeft}>{t("organization.roles.title")}</Button>}
    <label><span>{t("organization.grants.title")}</span>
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
  const { summary, responsibilities, loading: loadingHandover } = useHandover(member, { reviewing: true, revision });
  const active = member.state === "active" && member.role !== "guest";
  const ids = new Set(responsibilities?.adminAssignments);
  const grants = [...assignments ?? [], ...scopes ?? []].filter(grant =>
    grant.principalKind === "user" ? grant.principalId === member.userId : ids.has(grant.id));
  const names = new Map(members.map(person => [person.userId, person.name]));
  const canReview = reader.holds(adminPrivilegeIds.authorizationReviewRead) && active;
  const loading = !assignments || !scopes || loadingHandover;
  const privilege = (id: string) => delegatableAdminPrivileges.some(value => value === id)
    ? t(`organization.adminscopes.priv.${id}`) : catalog.get(id)?.name ?? id;
  return <section className="og-grants" aria-label={t("organization.grants.title")}>
    <div className="og-grant-profile">
      <Avatar size={48} user={{ id: member.userId, name: member.name, picture: member.picture }}/>
      <div><h1>{member.name}</h1><span className="ad-hint">{roleName(member.role)}{member.email && " · " + member.email}</span></div>
      {active && assignScope && <Button variant={assignRole ? "outlined" : "filled"} onClick={assignScope}>{t("organization.adminscopes.assign")}</Button>}
      {active && assignRole && <Button variant="filled" onClick={assignRole}>{t("organization.adminroles.assignments.assign")}</Button>}
    </div>
    <div className="og-grant-caption">
      <h2>{t("organization.grants.permissions")}</h2>
      {canReview && <Button size="sm" variant="text" href={`#/admin/p/organization.accessReview/person/${encodeURIComponent(member.userId)}`}>{t("organization.grants.resources")}</Button>}
    </div>
    {!reader.whole && <p className="ad-hint">{t("organization.grants.limited")}</p>}
    {!active && <p className="ad-hint">{t("organization.grants.inactive")}</p>}
    {loading ? <LoadingBar label={t("organization.loading")}/>
      : !grants.length && (!reader.whole || responsibilities) && <p className="ad-hint">{t("organization.grants.empty")}</p>}
    <div className="og-grant-list">{grants.map(grant => {
      const direct = grant.principalKind === "user";
      const label = "role" in grant
        ? grant.role === DEFAULT_DEPARTMENT_ADMIN_ROLE ? t("organization.grants.departmentAdmin") : grant.role
        : grant.roleName ?? grant.roleId;
      const privileges = "role" in grant ? grant.privileges : grant.effectivePrivileges ?? [];
      const delegate = privileges.some(id => id === adminPrivilegeIds.adminScopesManage || id === adminPrivilegeIds.adminRolesManage);
      return <article className="og-grant-row" key={grant.id}>
        <span className="og-grant-icon">{direct ? <ShieldCheck size={20} aria-hidden/> : <Users size={20} aria-hidden/>}</span>
        <div>
          <strong>{label}</strong>
          <span className="og-dept-badge" data-delegates={delegate}>{t(delegate ? "organization.grants.delegate" : "organization.grants.noDelegate")}</span>
          <p>{grant.scopes.length ? grant.scopes.map(target =>
            <span key={target.departmentId}>{departments.get(target.departmentId)?.displayPath ?? target.departmentId} · {t(target.includeDescendants ? "organization.adminscopes.andBelow" : "organization.adminscopes.only")}</span>)
            : t("organization.adminroles.entireOrg")}</p>
          <div className="ad-hint">{direct ? t("organization.grants.direct") : t("organization.grants.inherited", { group: grant.principalName ?? grant.principalId })}
            {" · "}{t("organization.grants.by", { name: names.get(grant.createdBy) ?? grant.createdBy, date: date(grant.createdAt) })}</div>
          {privileges.length > 0 && <details>
            <summary><ChevronDown size={16} aria-hidden/>{t("organization.grants.details", { count: privileges.length })}</summary>
            <ul>{privileges.map(id => <li key={id}><Check size={16} aria-hidden/>{privilege(id)}</li>)}</ul>
          </details>}
        </div>
        {direct && canRevoke(grant) && <Button size="sm" variant="outlined" onClick={() => revoke(grant)}>{t("organization.adminscopes.revoke")}</Button>}
        {!direct && reader.whole && <Button size="sm" variant="text" href={`#/groups/${encodeURIComponent(grant.principalId)}/members`}>{t("organization.grants.members")}</Button>}
      </article>;
    })}</div>
    {summary}
  </section>;
}
