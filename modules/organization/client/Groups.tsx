import { useEffect, useId, useState } from "react";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { useT } from "@open-workspace/client-core/i18n";
import { provideAdminSurface } from "@open-workspace/client-core/surface";
import { forgetCards } from "@open-workspace/client-core/people/directory";
import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import { Checkbox } from "@open-workspace/client-core/ui/Checkbox";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { ArrowLeft, Bolt, Building, Lock, RefreshCw, Search, ShieldCheck, Users as GroupIcon } from "@open-workspace/client-core/ui/icons";
import { adminPrivilegeIds } from "@open-workspace/core/admin-privileges";
import { collaborationGroup, type ExpandedGroupMember } from "@open-workspace/core/groups";
import type { Group, GroupMember } from "@open-workspace/core/organization";
import { GroupError } from "./GroupActions";
import { GroupPreview, GroupRoster, MembershipView } from "./GroupRoster";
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
  const filtering = Boolean(query.trim() || source);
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
      {filtered && filtered.length > 0 && <span className="og-hint" role={filtering ? "status" : undefined}>
        {t("organization.groups.resultCount", { count: filtered.length })}
      </span>}
    </div>
    <GroupError message={groups.failure} retry={groups.reload}/>
    {!groups.answer && !groups.failure && <p className="ad-message" role="status">{t("organization.loading")}</p>}
    {filtered && (filtered.length === 0 ? <div className="og-groups-empty" role={filtering ? "status" : undefined}>
        <GroupIcon size={48}/>
        {filtering ? <>
          <span>{t("organization.groups.app.empty")}</span>
          <button className="ad-button" onClick={() => { setQuery(""); setSource(""); }}>{t("organization.groups.resetFilters")}</button>
        </> : t("organization.groups.none")}
      </div>
      : <div className="ad-scroll"><table className="ad-table ad-records og-table og-group-table" aria-label={t("organization.groups.title")}>
        <thead><tr><th>{t("organization.name")}</th><th>{t("organization.groups.members")}</th><th>{t("organization.groups.source")}</th><th>{t("organization.description")}</th></tr></thead>
        <tbody>{filtered.map((group) => <tr key={group.id}>
          <td className="ad-record-title">
            <div className="og-review-item">
              {group.policyOnly ? <span className="og-resource-icon"><ShieldCheck size={20}/></span> :
                <GroupPreview group={group} size={36}/>}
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
    {!group && <label className="og-check"><Checkbox checked={policyOnly} onChange={e => setPolicyOnly(e.target.checked)}/>{t("organization.groups.policyOnly")}</label>}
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
  const [showExpanded, setShowExpanded] = useState(false);
  const expanded = useAnswer<{ effectiveCount: number; members: ExpandedGroupMember[] }>(
    showExpanded ? "organization.group.members.expanded" : undefined, { id });
  const current = showExpanded ? expanded : members;
  const [busy, setBusy] = useState(false);
  const picker = useId();
  const [query, setQuery] = useState("");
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
  const reload = () => { forgetCards(); groups.reload(); members.reload(); expanded.reload(); };
  // The shared picker offers people and groups from the directory; those already in, and the group itself, are left out.
  const inside = [id, ...(members.answer ?? []).map((member) => member.id)];
  const act = (work: Promise<unknown>) => {
    setFailure("");
    setBusy(true);
    void work.then(reload).catch((error: unknown) => setFailure(refusal(error))).finally(() => setBusy(false));
  };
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
        <button type="button" className="ad-button" disabled={busy} onClick={() => act(capability("organization.group.dynamic.recompute", { id }))}><RefreshCw size={16}/>{t("organization.dynamic.recomputeAction")}</button>
        <button type="button" className="ad-button" onClick={() => setDeleting(true)}>{t("organization.groups.delete")}</button>
      </>}
      {reader.administers && group && !isAutomaticGroup && <>
        <button type="button" className="ad-button" onClick={() => setEditing(true)}>{t("organization.groups.edit")}</button>
        <button type="button" className="ad-button" onClick={() => setDeleting(true)}>{t("organization.groups.delete")}</button>
      </>}
    </Heading>
    <GroupError message={groups.failure} retry={groups.reload}/>
    <Failure text={failure}/>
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
    <div className="og-group-members">
      <h2>{t("organization.groups.members")}</h2>
      {group && reader.administers && !isAutomaticGroup && <div className="og-inline">
        <label htmlFor={picker}>{t("organization.groups.addMembers")}</label>
        <PeoplePicker inputId={picker} label={t("organization.groups.addWho")} placeholder={t("organization.groups.choose")} kinds={["person", "group"]} exclude={inside}
          disabled={busy || !members.answer || Boolean(members.failure)}
          onPick={(entry) => act(capability("organization.group.add", { id, kind: entry.kind === "group" ? "group" : "user", member: entry.id }))}/>
      </div>}
      <div className="og-group-search">
        <label>
          <Search size={18}/>
          <input className="ad-input" type="search" aria-label={t("organization.groups.searchMembers")}
            placeholder={t("organization.groups.searchMembers")} value={query} onChange={event => setQuery(event.target.value)}/>
        </label>
        <MembershipView expanded={showExpanded} count={expanded.answer?.effectiveCount} change={setShowExpanded}/>
      </div>
      <GroupError message={current.failure} retry={current.reload}/>
      {!current.answer && !current.failure && <p role="status" className="ad-message">{t("organization.loading")}</p>}
      {group && showExpanded && expanded.answer && !expanded.failure && <GroupRoster expanded members={expanded.answer.members}
        groupPath={here + "/"} groupName={group.name} query={query}/>}
      {group && !showExpanded && members.answer && !members.failure && <GroupRoster expanded={false} members={members.answer}
        groupPath={here + "/"} groupName={group.name} query={query}
        disabled={() => busy} remove={reader.administers && !isAutomaticGroup ? member =>
          capability("organization.group.remove", { id, kind: member.kind, member: member.id }).then(reload) : undefined}/>}
    </div>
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
      onClose={() => setDeleting(false)} onSubmit={() => capability("organization.group.delete", { id }).then(() => { forgetCards(); location.hash = here; })}>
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
