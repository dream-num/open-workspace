import { useEffect, useState } from "react";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { useT } from "@open-workspace/client-core/i18n";
import { provideAdminSurface } from "@open-workspace/client-core/surface";
import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { PersonName } from "@open-workspace/client-core/people/PersonCard";
import { ArrowLeft, Bolt, Building, Lock, RefreshCw, Search, ShieldCheck, Users as GroupIcon, UserMinus } from "@open-workspace/client-core/ui/icons";
import { adminPrivilegeIds } from "@open-workspace/core/admin-privileges";
import { collaborationGroup, type ExpandedGroupMember } from "@open-workspace/core/groups";
import type { Group, GroupMember } from "@open-workspace/core/organization";
import { GroupSpaces } from "./GroupSpaces";
import { DynamicGroupDialog, type DynamicGroupDetail } from "./DynamicGroupRuleEditor";
import { capability, Failure, FormDialog, Heading, useAnswer, useReader, useRefusal } from "./shared";

const here = "#/admin/p/organization.groups";

/**
 * Directory › Groups: the organization's groups, and one group with its members at `#/admin/p/organization.groups/<id>`.
 * A group holds people and other groups; sharing with a group reaches everyone in it, however deep (W5).
 * Groups carrying IT policy exceptions have their membership locked to IT administrators (BP51; DEP-017).
 */
export default function Groups({ route }: AdminPageProps) {
  const t = useT();
  const id = route.split("/")[0];
  if (!id) return <GroupList/>;
  let groupId: string;
  try { groupId = decodeURIComponent(id); } catch { return <p role="alert">{t("organization.groups.gone")}</p>; }
  return <GroupPage key={groupId} id={groupId}/>;
}

function GroupList() {
  const t = useT();
  const reader = useReader(adminPrivilegeIds.organizationGroupsManage);
  const groups = useAnswer<Group[]>("organization.group.list");
  const [purpose, setPurpose] = useState("collaboration");
  const [query, setQuery] = useState("");
  const [source, setSource] = useState("");
  const filtered = groups.answer?.filter(group => {
    if (purpose === "departments" ? group.kind !== "department" : group.kind === "department") return false;
    if (Boolean(group.policyOnly) !== (purpose === "policy")) return false;
    if (source && (group.kind ?? "standard") !== source) return false;
    return [group.name, group.email, group.description].join(" ").toLowerCase().includes(query.trim().toLowerCase());
  });
  const [creating, setCreating] = useState(false);
  const [creatingDynamic, setCreatingDynamic] = useState(false);
  return <>
    <Heading title={t("organization.groups.title")} lead={t(`organization.groups.guide.${purpose}`)}>
      {reader.administers && purpose === "departments" && <a className="ad-button" href="#/admin/p/organization.units">{t("organization.groups.manageDepartments")}</a>}
      {reader.administers && purpose !== "departments" && <>
        <button type="button" className="ad-button" onClick={() => setCreatingDynamic(true)}><Bolt size={16}/>{t("organization.dynamic.createAction")}</button>
        <button type="button" className="ad-button primary" onClick={() => setCreating(true)}><GroupIcon size={16}/>{t("organization.groups.create")}</button>
      </>}
    </Heading>
    <div className="og-group-purposes" role="group" aria-label={t("organization.groups.title")}>
      {(["collaboration", "policy", "departments"] as const).map(kind => {
        if (kind === "departments" && !groups.answer?.some(group => group.kind === "department")) return null;
        const Icon = kind === "departments" ? Building : kind === "policy" ? ShieldCheck : GroupIcon;
        return <button key={kind} type="button" className="ow-ui-tab" aria-pressed={purpose === kind}
          onClick={() => { setPurpose(kind); setSource(""); }}>
          <Icon size={18}/>{t(`organization.groups.${kind}`)}
        </button>;
      })}
    </div>
    <div className="og-group-search">
      <label>
        <Search size={18}/>
        <input className="ad-input" type="search" aria-label={t("organization.groups.app.searchPlaceholder")}
          placeholder={t("organization.groups.app.searchPlaceholder")} value={query} onChange={e => setQuery(e.target.value)}/>
      </label>
      {purpose !== "departments" && <SelectControl className="ad-input" aria-label={t("organization.groups.source")} value={source} onChange={e => setSource(e.target.value)}>
        <option value="">{t("organization.groups.source")}</option>
        <option value="standard">{t("organization.groups.manual")}</option>
        <option value="dynamic">{t("organization.groups.rule")}</option>
      </SelectControl>}
    </div>
    <Failure text={groups.failure}/>
    {!groups.answer && !groups.failure && <p className="ad-message" role="status">{t("organization.loading")}</p>}
    {filtered && (filtered.length === 0 ? <p className="ad-message">{t("organization.groups.none")}</p>
      : <div className="ad-scroll"><table className="ad-table ad-records og-table og-group-table" aria-label={t("organization.groups.title")}>
        <thead><tr><th>{t("organization.name")}</th><th>{t("organization.groups.members")}</th><th>{t("organization.groups.source")}</th><th>{t("organization.description")}</th></tr></thead>
        <tbody>{filtered.map((group) => <tr key={group.id}>
          <td className="ad-record-title">
            <div className="og-review-item">
              <span className="og-resource-icon">{group.kind === "department" ? <Building size={20}/> :
                group.policyOnly ? <ShieldCheck size={20}/> : <GroupIcon size={20}/>}</span>
              <div>
                <a className="og-link" href={`${here}/${encodeURIComponent(group.id)}`}>{group.name}</a>
                {group.email && <span className="og-reading">{group.email}</span>}
              </div>
            </div>
            {group.membershipLocked && <span className="og-dept-badge og-it-lock" title={group.membershipLockSettings?.join(", ")}>
              <Lock size={14}/>{t("organization.groups.itLockedBadge")}
            </span>}
          </td>
          <td data-label={t("organization.groups.members")}>{group.memberCount}</td>
          <td data-label={t("organization.groups.source")}><span className="og-dept-badge">{group.kind === "dynamic" && <Bolt size={14}/>}{t(group.kind === "department" ? "organization.groups.sync" : group.kind === "dynamic" ? "organization.groups.rule" : "organization.groups.manual")}</span></td>
          <td data-label={t("organization.description")}>
            {group.description ?? "—"}
            {group.kind === "dynamic" && group.ruleExpression && (
              <span className="og-reading"><code className="ad-code">{group.ruleExpression}</code></span>
            )}
          </td>
        </tr>)}</tbody>
      </table></div>)}
    {creating && <GroupDialog policy={purpose === "policy"} onClose={() => setCreating(false)} onSaved={(saved) => { location.hash = `${here}/${encodeURIComponent(saved.id)}`; }}/>}
    {creatingDynamic && <DynamicGroupDialog policy={purpose === "policy"} onClose={() => setCreatingDynamic(false)} onSaved={(saved) => { location.hash = `${here}/${encodeURIComponent(saved.id)}`; }}/>}
  </>;
}

function GroupDialog({ group, onClose, onSaved, policy }: { policy?: boolean; group?: Group; onClose: () => void; onSaved: (group: Group) => void }) {
  const t = useT();
  const [name, setName] = useState(group?.name ?? "");
  const [policyOnly, setPolicyOnly] = useState(group?.policyOnly ?? policy ?? false);
  const [email, setEmail] = useState(group?.email ?? "");
  const [description, setDescription] = useState(group?.description ?? "");
  return <FormDialog title={group ? t("organization.groups.edit") : t("organization.groups.create")} action={group ? t("organization.save") : t("organization.create")}
    disabled={!name.trim()} onClose={onClose}
    onSubmit={() => capability<Group>("organization.group.save", {
      ...(group ? { id: group.id } : { policyOnly }), name: name.trim(), ...(!policyOnly && email.trim() ? { email: email.trim() } : {}), ...(description.trim() ? { description: description.trim() } : {}),
    }).then(onSaved)}>
    <label className="og-field">{t("organization.name")}<input value={name} onChange={(event) => setName(event.target.value)} autoFocus required/></label>
    {!group && <label className="og-check"><input type="checkbox" checked={policyOnly} onChange={e => setPolicyOnly(e.target.checked)}/>{t("organization.groups.policyOnly")}</label>}
    {!policyOnly && <label className="og-field">{t("organization.groups.address")}<input type="email" value={email} onChange={(event) => setEmail(event.target.value)}/></label>}
    <label className="og-field">{t("organization.description")}<textarea rows={3} value={description} onChange={(event) => setDescription(event.target.value)}/></label>
  </FormDialog>;
}

function GroupPage({ id }: { id: string }) {
  const t = useT();
  const reader = useReader(adminPrivilegeIds.organizationGroupsManage);
  const refusal = useRefusal();
  const groups = useAnswer<Group[]>("organization.group.list");
  const members = useAnswer<GroupMember[]>("organization.group.members", { id });
  const expanded = useAnswer<{ effectiveCount: number; members: ExpandedGroupMember[] }>("organization.group.members.expanded", { id });
  const [showExpanded, setShowExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editingDynamic, setEditingDynamic] = useState<DynamicGroupDetail | undefined>();
  const [deleting, setDeleting] = useState(false);
  const [failure, setFailure] = useState("");
  useEffect(() => provideAdminSurface({
    app: "admin",
    page: here.slice("#/admin/p/".length),
    selectedGroupId: id,
  }, `${here}/${encodeURIComponent(id)}`, "editor"), [id]);
  const group = groups.answer?.find((each) => each.id === id);
  const isDepartmentGroup = group?.kind === "department";
  const isDynamicGroup = group?.kind === "dynamic";
  const isAutomaticGroup = isDepartmentGroup || isDynamicGroup;
  const reload = () => { groups.reload(); members.reload(); expanded.reload(); };
  // The shared picker offers people and groups from the directory; those already in, and the group itself, are left out.
  const inside = [id, ...(members.answer ?? []).map((member) => member.id)];
  const act = (work: Promise<unknown>) => { setFailure(""); work.then(reload).catch((error: unknown) => setFailure(refusal(error))); };
  const openDynamicEditor = () => {
    setFailure("");
    capability<DynamicGroupDetail>("organization.group.dynamic.get", { id })
      .then((record) => setEditingDynamic(record))
      .catch((error: unknown) => setFailure(refusal(error)));
  };

  if (groups.answer && !group) return <>
    <a className="og-back" href={here}><ArrowLeft size={18}/>{t("organization.groups.title")}</a>
    <p className="ad-message">{t("organization.groups.gone")}</p>
  </>;
  return <>
    <a className="og-back" href={here}><ArrowLeft size={18}/>{t("organization.groups.title")}</a>
    <Heading title={group?.name ?? ""} lead={[group?.email, group?.description].filter(Boolean).join(" · ") || undefined}>
      {isDepartmentGroup && group?.departmentId && (
        <a className="ad-button" href={`#/admin/p/organization.units/${encodeURIComponent(group.departmentId)}`}>
          <Building size={16}/>{t("organization.groups.openDepartment")}
        </a>
      )}
      {group && reader.holds(adminPrivilegeIds.authorizationReviewRead, adminPrivilegeIds.auditRead) && <a className="ad-button" href={`#/admin/p/organization.accessReview/group/${encodeURIComponent(group.id)}`}>{t("organization.groups.access")}</a>}
      {group && collaborationGroup(group) && <a className="ad-button" href={`#/groups/${encodeURIComponent(group.id)}`}>{t("organization.groups.openInGroups")}</a>}
      {reader.administers && group && isDynamicGroup && <>
        <button type="button" className="ad-button" onClick={openDynamicEditor}><Bolt size={16}/>{t("organization.dynamic.editAction")}</button>
        <button type="button" className="ad-button" onClick={() => act(capability("organization.group.dynamic.recompute", { id }))}><RefreshCw size={16}/>{t("organization.dynamic.recomputeAction")}</button>
        <button type="button" className="ad-button" onClick={() => setDeleting(true)}>{t("organization.groups.delete")}</button>
      </>}
      {reader.administers && group && !isAutomaticGroup && <>
        <button type="button" className="ad-button" onClick={() => setEditing(true)}>{t("organization.groups.edit")}</button>
        <button type="button" className="ad-button" onClick={() => setDeleting(true)}>{t("organization.groups.delete")}</button>
      </>}
    </Heading>
    <Failure text={groups.failure || members.failure || failure}/>
    {group && <p className="og-hint">{t("organization.groups.purpose")} · {t(group.policyOnly ? "organization.groups.policy" : isDepartmentGroup ? "organization.groups.departments" : "organization.groups.collaboration")}</p>}
    {reader.administers && group && !isDepartmentGroup && !group.policyOnly && <GroupSpaces group={group}/>}
    {reader.administers && group?.kind === "department" && group.includeDescendants && <DepartmentMail key={group.email} group={group} saved={reload}/>}
    {isDepartmentGroup && <div className="og-info-banner" role="status">
      <Building size={16}/>
      <span>{t("organization.groups.departmentManaged")}</span>
    </div>}
    {isDynamicGroup && <div className="og-info-banner" role="status">
      <Bolt size={16}/>
      <span>
        {t("organization.groups.dynamicManaged")}
        {group?.ruleExpression && <>{" "}<code className="ad-code">{group.ruleExpression}</code></>}
      </span>
    </div>}
    {group?.membershipLocked && <div className="og-lock-banner" role="status">
      <Lock size={16}/>
      <span>{t("organization.groups.membershipLocked", { settings: (group.membershipLockSettings ?? []).join(", ") })}</span>
    </div>}
    {reader.administers && !isAutomaticGroup && <div className="og-inline">
      <PeoplePicker label={t("organization.groups.addWho")} placeholder={t("organization.groups.choose")} kinds={["person", "group"]} exclude={inside}
        onPick={(entry) => act(capability("organization.group.add", { id, kind: entry.kind === "group" ? "group" : "user", member: entry.id }))}/>
    </div>}
    <div className="og-inline">
      <button type="button" className={`ad-button ${!showExpanded ? "primary" : ""}`} onClick={() => setShowExpanded(false)}>{t("organization.groups.app.directMembers")}</button>
      <button type="button" className={`ad-button ${showExpanded ? "primary" : ""}`} onClick={() => setShowExpanded(true)}>
        {t("organization.groups.app.expandedMembers")}{expanded.answer ? ` (${expanded.answer.effectiveCount})` : ""}
      </button>
    </div>
    {showExpanded && expanded.answer && (expanded.answer.members.length === 0 ? <p className="ad-message">{t("organization.groups.empty")}</p>
      : <div className="ad-scroll"><table className="ad-table ad-records og-table" aria-label={t("organization.groups.app.expandedMembers")}>
        <thead><tr><th>{t("organization.name")}</th><th>{t("organization.email")}</th><th>{t("organization.groups.app.membershipSource")}</th></tr></thead>
        <tbody>{expanded.answer.members.map((m) => <tr key={m.userId}>
          <td className="ad-record-title">{m.name}</td>
          <td data-label={t("organization.email")}>{m.email ?? "—"}</td>
          <td data-label={t("organization.groups.app.membershipSource")}><div className="og-chip-list">
            {m.direct && <span className="og-dept-badge primary">{t("organization.groups.app.direct")}</span>}
            {m.viaGroups.map((via) => <span key={via.id} className="og-dept-badge">{t("organization.groups.app.viaGroup", { name: via.name })}</span>)}
          </div></td>
        </tr>)}</tbody>
      </table></div>)}
    {!showExpanded && members.answer && (members.answer.length === 0 ? <p className="ad-message">{t("organization.groups.empty")}</p>
      : <div className="ad-scroll"><table className="ad-table ad-records og-table" aria-label={t("organization.groups.members")}>
        <thead><tr><th>{t("organization.name")}</th><th>{t("organization.email")}</th><th>{t("organization.groups.kind")}</th>
          {reader.administers && !isAutomaticGroup && <th><span className="og-hidden">{t("organization.actions")}</span></th>}</tr></thead>
        <tbody>{members.answer.map((member) => <tr key={`${member.kind}:${member.id}`}>
          <td className="ad-record-title">{member.kind === "group" ? <a className="og-link" href={`${here}/${encodeURIComponent(member.id)}`}>{member.name}</a> : <PersonName id={member.id} entry={member}/>}</td>
          <td data-label={t("organization.email")}>{member.email ?? "—"}</td>
          <td data-label={t("organization.groups.kind")}>{t(`organization.groups.kind.${member.kind}`)}</td>
          {reader.administers && !isAutomaticGroup && <td className="og-row-actions ad-record-status">
            <button type="button" className="ad-button og-icon" aria-label={t("organization.groups.removeName", { name: member.name })} title={t("organization.groups.remove")}
              onClick={() => act(capability("organization.group.remove", { id, kind: member.kind, member: member.id }))}><UserMinus size={16}/></button>
          </td>}
        </tr>)}</tbody>
      </table></div>)}
    {editing && group && <GroupDialog group={group} onClose={() => setEditing(false)} onSaved={reload}/>}
    {editingDynamic && group && (
      <DynamicGroupDialog
        group={group}
        initialRecord={editingDynamic}
        onClose={() => setEditingDynamic(undefined)}
        onSaved={() => { setEditingDynamic(undefined); reload(); }}
      />
    )}
    {deleting && group && <FormDialog title={t("organization.groups.deleteTitle", { name: group.name })} action={t("organization.groups.delete")} destructive
      onClose={() => setDeleting(false)} onSubmit={() => capability("organization.group.delete", { id }).then(() => { location.hash = here; })}>
      <p>{t("organization.groups.deleteLead")}</p>
    </FormDialog>}
  </>;
}

function DepartmentMail({ group, saved }: { group: Group; saved: () => void }) {
  const t = useT();
  const [address, setAddress] = useState(group.email ?? "");
  const [error, setError] = useState("");
  const refusal = useRefusal();
  return <form className="og-inline" onSubmit={event => {
    event.preventDefault();
    setError("");
    void capability("organization.group.settings.update", { id: group.id, email: address.trim() || null })
      .then(saved, cause => setError(refusal(cause)));
  }}>
    <label className="og-field">{t("organization.groups.departmentMail")}
      <input type="email" value={address} onChange={e => setAddress(e.target.value)}/>
    </label>
    <button className="ad-button" disabled={address.trim() === (group.email ?? "")}>{t("organization.save")}</button>
    <p className="og-hint">{t("organization.groups.departmentHelp")}</p>
    <Failure text={error}/>
  </form>;
}
