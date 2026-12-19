import { useState } from "react";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Users as AudienceIcon } from "@open-workspace/client-core/ui/icons";
import { adminPrivilegeIds } from "@open-workspace/core/admin-privileges";
import type { Department } from "@open-workspace/core/departments";
import type { TargetAudience } from "@open-workspace/core/groups";
import type { Group } from "@open-workspace/core/organization";
import { capability, Failure, FormDialog, Heading, useAnswer, useReader } from "./shared";

/**
 * Directory › Target audiences (BP25): admin-managed preset sharing audiences backed by groups,
 * departments or the entire organization, selectable in Drive and Calendar sharing dialogs.
 */
export default function TargetAudiences(_props: AdminPageProps) {
  const t = useT();
  const reader = useReader(adminPrivilegeIds.organizationGroupsManage);
  const audiences = useAnswer<TargetAudience[]>("organization.audience.list");
  const groups = useAnswer<Group[]>("organization.group.list");
  const departments = useAnswer<{ departments: Department[] }>("organization.department.list");
  const [editing, setEditing] = useState<TargetAudience | "new" | null>(null);
  const [deleting, setDeleting] = useState<TargetAudience | null>(null);

  const groupName = (id: string) => groups.answer?.find((g) => g.id === id)?.name ?? id;
  const deptName = (id: string) => departments.answer?.departments.find((d) => d.id === id)?.name ?? id;

  return <>
    <Heading title={t("organization.audiences.title")} lead={t("organization.audiences.lead")}>
      {reader.administers && <button type="button" className="ad-button primary" onClick={() => setEditing("new")}>
        <AudienceIcon size={16}/>{t("organization.audiences.create")}
      </button>}
    </Heading>
    <Failure text={audiences.failure}/>
    {!audiences.answer && !audiences.failure && <LoadingBar label={t("organization.loading")}/>}
    {audiences.answer && (audiences.answer.length === 0
      ? <p className="ad-message">{t("organization.audiences.none")}</p>
      : <div className="ad-scroll">
        <table className="ad-table og-table" aria-label={t("organization.audiences.title")}>
          <thead>
            <tr>
              <th>{t("organization.name")}</th>
              <th>{t("organization.audiences.members")}</th>
              <th>{t("organization.description")}</th>
              {reader.administers && <th><span className="og-hidden">{t("organization.actions")}</span></th>}
            </tr>
          </thead>
          <tbody>
            {audiences.answer.map((audience) => <tr key={audience.id}>
              <td>
                <strong>{audience.name}</strong>
                {audience.isDefault && <span className="og-dept-badge primary" style={{ marginInlineStart: 8 }}>{t("organization.audiences.defaultBadge")}</span>}
              </td>
              <td>
                <div className="og-chip-list">
                  {audience.entireOrganization && <span className="og-dept-badge primary">{t("organization.audiences.entireOrg")}</span>}
                  {audience.groupIds.map((gid) => <span key={gid} className="og-dept-badge">{groupName(gid)}</span>)}
                  {audience.departmentTargets.map((dt) => <span key={dt.departmentId} className="og-dept-badge">
                    {deptName(dt.departmentId)}{dt.includeDescendants ? ` (${t("organization.audiences.andBelow")})` : ""}
                  </span>)}
                </div>
              </td>
              <td>{audience.description ?? ""}</td>
              {reader.administers && <td className="og-row-actions">
                <button type="button" className="ad-button" onClick={() => setEditing(audience)}>{t("organization.audiences.edit")}</button>
                <button type="button" className="ad-button" onClick={() => setDeleting(audience)}>{t("organization.audiences.delete")}</button>
              </td>}
            </tr>)}
          </tbody>
        </table>
      </div>)}

    {editing && <AudienceDialog
      audience={editing === "new" ? undefined : editing}
      groups={groups.answer?.filter(group => !group.policyOnly && group.kind !== "department") ?? []}
      departments={departments.answer?.departments ?? []}
      onClose={() => setEditing(null)}
      onSaved={() => { setEditing(null); audiences.reload(); }}
    />}
    {deleting && <FormDialog
      title={t("organization.audiences.deleteTitle", { name: deleting.name })}
      action={t("organization.audiences.delete")}
      destructive
      onClose={() => setDeleting(null)}
      onSubmit={() => capability("organization.audience.delete", { id: deleting.id }).then(() => { setDeleting(null); audiences.reload(); })}
    >
      <p>{t("organization.audiences.deleteLead")}</p>
    </FormDialog>}
  </>;
}

function AudienceDialog({
  audience, groups, departments, onClose, onSaved,
}: {
  audience?: TargetAudience; groups: Group[]; departments: Department[];
  onClose: () => void; onSaved: () => void;
}) {
  const t = useT();
  const [name, setName] = useState(audience?.name ?? "");
  const [description, setDescription] = useState(audience?.description ?? "");
  const [entireOrganization, setEntireOrganization] = useState(audience?.entireOrganization ?? false);
  const [isDefault, setIsDefault] = useState(audience?.isDefault ?? false);
  const [selectedGroups, setSelectedGroups] = useState<string[]>(audience?.groupIds ?? []);
  const [selectedDepartments, setSelectedDepartments] = useState<string[]>(audience?.departmentTargets.map((d) => d.departmentId) ?? []);

  const [direct, setDirect] = useState(audience?.departmentTargets.filter(target => !target.includeDescendants).map(target => target.departmentId) ?? []);
  const toggleGroup = (id: string) => setSelectedGroups((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]);
  const toggleDept = (id: string) => setSelectedDepartments((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]);
  const valid = Boolean(name.trim()) && (entireOrganization || selectedGroups.length > 0 || selectedDepartments.length > 0);

  return <FormDialog
    title={audience ? t("organization.audiences.edit") : t("organization.audiences.create")}
    action={audience ? t("organization.save") : t("organization.create")}
    disabled={!valid}
    onClose={onClose}
    onSubmit={() => {
      const payload = {
        ...(audience ? { id: audience.id } : {}),
        name: name.trim(),
        description: description.trim() || (audience ? null : undefined),
        entireOrganization,
        isDefault,
        groupIds: selectedGroups,
        departmentTargets: selectedDepartments.map((departmentId) => ({ departmentId, includeDescendants: !direct.includes(departmentId) })),
      };
      return (audience
        ? capability("organization.audience.update", payload)
        : capability("organization.audience.create", payload)).then(onSaved);
    }}
  >
    <label className="og-field">{t("organization.name")}<input value={name} onChange={(e) => setName(e.target.value)} autoFocus required/></label>
    <label className="og-field">{t("organization.description")}<textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)}/></label>
    <label className="og-check"><input type="checkbox" checked={entireOrganization} onChange={(e) => setEntireOrganization(e.target.checked)}/>{t("organization.audiences.entireOrg")}</label>
    <label className="og-check"><input type="checkbox" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)}/>{t("organization.audiences.recommendPreset")}</label>
    {groups.length > 0 && <fieldset className="og-dept-fieldset">
      <legend>{t("organization.audiences.selectGroups")}</legend>
      <div className="og-dept-checklist">
        {groups.map((g) => <label key={g.id} className="og-check">
          <input type="checkbox" checked={selectedGroups.includes(g.id)} onChange={() => toggleGroup(g.id)}/>
          <span>{g.name}{g.email ? ` (${g.email})` : ""}</span>
        </label>)}
      </div>
    </fieldset>}
    {departments.length > 0 && <fieldset className="og-dept-fieldset">
      <legend>{t("organization.audiences.selectDepartments")}</legend>
      <div className="og-dept-checklist">
        {departments.map((d) => <div key={d.id}><label className="og-check">
          <input type="checkbox" checked={selectedDepartments.includes(d.id)} onChange={() => toggleDept(d.id)}/>
          <span>{d.displayPath ?? d.name}</span>
        </label>
        {selectedDepartments.includes(d.id) && <label className="og-check">
          <input type="checkbox" checked={!direct.includes(d.id)} onChange={() => setDirect(previous =>
            previous.includes(d.id) ? previous.filter(id => id !== d.id) : [...previous, d.id])}/>
          {t("workspace.people.includeDepartments")}
        </label>}</div>)}
      </div>
    </fieldset>}
  </FormDialog>;
}
