import { groupAdminCapabilities, type GroupAdministrator } from "@open-workspace/core/group-administration";
import { useState } from "react";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { useT } from "@open-workspace/client-core/i18n";
import { ArrowLeft, Users as GroupIcon, UserMinus } from "@open-workspace/client-core/ui/icons";
import type { Group, GroupMember, Member } from "@open-workspace/core/organization";
import { capability, Failure, FormDialog, Heading, useAnswer, useReader, useRefusal } from "./shared";

const here = "#/admin/p/organization.groups";

/**
 * Directory › Groups: the organization's groups, and one group with its members at `#/admin/p/organization.groups/<id>`.
 * A group holds people and other groups; sharing with a group reaches everyone in it, however deep (W5).
 */
export default function Groups({ route, delegatedGroup }: AdminPageProps) {
  const t = useT();
  if (delegatedGroup) return <>
    <a className="og-back" href={here}><ArrowLeft size={18}/>{t("organization.groups.title")}</a>
    <Heading title={delegatedGroup.name}/>
    <Administrators key={delegatedGroup.id} groupId={delegatedGroup.id}/>
  </>;
  const id = route.split("/")[0];
  if (!id) return <GroupList/>;
  let groupId: string;
  try { groupId = decodeURIComponent(id); } catch { return <p role="alert">{t("organization.groups.gone")}</p>; }
  return <GroupPage key={groupId} id={groupId}/>;
}

function GroupList() {
  const t = useT();
  const reader = useReader();
  const groups = useAnswer<Group[]>("organization.group.list");
  const [creating, setCreating] = useState(false);
  return <>
    <Heading title={t("organization.groups.title")} lead={t("organization.groups.lead")}>
      {reader.administers && <button type="button" className="ad-button primary" onClick={() => setCreating(true)}><GroupIcon size={18}/>{t("organization.groups.create")}</button>}
    </Heading>
    <Failure text={groups.failure}/>
    {!groups.answer && !groups.failure && <p className="ad-message" role="status">{t("organization.loading")}</p>}
    {groups.answer && (groups.answer.length === 0 ? <p className="ad-message">{t("organization.groups.none")}</p>
      : <table className="ad-table og-table" aria-label={t("organization.groups.title")}>
        <thead><tr><th>{t("organization.name")}</th><th>{t("organization.email")}</th><th>{t("organization.groups.members")}</th><th>{t("organization.description")}</th></tr></thead>
        <tbody>{groups.answer.map((group) => <tr key={group.id}>
          <td><a className="og-link" href={`${here}/${encodeURIComponent(group.id)}`}>{group.name}</a></td>
          <td>{group.email ?? "—"}</td><td>{group.memberCount}</td><td>{group.description ?? ""}</td>
        </tr>)}</tbody>
      </table>)}
    {creating && <GroupDialog onClose={() => setCreating(false)} onSaved={(saved) => { location.hash = `${here}/${encodeURIComponent(saved.id)}`; }}/>}
  </>;
}

function GroupDialog({ group, onClose, onSaved }: { group?: Group; onClose: () => void; onSaved: (group: Group) => void }) {
  const t = useT();
  const [name, setName] = useState(group?.name ?? "");
  const [email, setEmail] = useState(group?.email ?? "");
  const [description, setDescription] = useState(group?.description ?? "");
  return <FormDialog title={group ? t("organization.groups.edit") : t("organization.groups.create")} action={group ? t("organization.save") : t("organization.create")}
    disabled={!name.trim()} onClose={onClose}
    onSubmit={() => capability<Group>("organization.group.save", {
      ...(group ? { id: group.id } : {}), name: name.trim(), ...(email.trim() ? { email: email.trim() } : {}), ...(description.trim() ? { description: description.trim() } : {}),
    }).then(onSaved)}>
    <label className="og-field">{t("organization.name")}<input value={name} onChange={(event) => setName(event.target.value)} autoFocus required/></label>
    <label className="og-field">{t("organization.groups.address")}<input type="email" value={email} onChange={(event) => setEmail(event.target.value)}/></label>
    <label className="og-field">{t("organization.description")}<textarea rows={3} value={description} onChange={(event) => setDescription(event.target.value)}/></label>
  </FormDialog>;
}

function GroupPage({ id }: { id: string }) {
  const t = useT();
  const reader = useReader();
  const refusal = useRefusal();
  const groups = useAnswer<Group[]>("organization.group.list");
  const members = useAnswer<GroupMember[]>("organization.group.members", { id });
  const people = useAnswer<Member[]>(reader.administers ? "organization.member.list" : undefined);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [adding, setAdding] = useState("");
  const [failure, setFailure] = useState("");
  const group = groups.answer?.find((each) => each.id === id);
  const reload = () => { groups.reload(); members.reload(); };
  const inside = new Set((members.answer ?? []).map((member) => `${member.kind}:${member.id}`));
  const candidates = [
    ...(people.answer ?? []).filter((person) => !inside.has(`user:${person.userId}`))
      .map((person) => ({ value: `user:${person.userId}`, label: person.email ? `${person.name} (${person.email})` : person.name })),
    ...(groups.answer ?? []).filter((other) => other.id !== id && !inside.has(`group:${other.id}`))
      .map((other) => ({ value: `group:${other.id}`, label: t("organization.groups.groupNamed", { name: other.name }) })),
  ];
  const act = (work: Promise<unknown>) => { setFailure(""); work.then(reload).catch((error: unknown) => setFailure(refusal(error))); };

  if (groups.answer && !group) return <>
    <a className="og-back" href={here}><ArrowLeft size={18}/>{t("organization.groups.title")}</a>
    <p className="ad-message">{t("organization.groups.gone")}</p>
  </>;
  return <>
    <a className="og-back" href={here}><ArrowLeft size={18}/>{t("organization.groups.title")}</a>
    <Heading title={group?.name ?? ""} lead={[group?.email, group?.description].filter(Boolean).join(" · ") || undefined}>
      {reader.administers && group && <>
        <button type="button" className="ad-button" onClick={() => setEditing(true)}>{t("organization.groups.edit")}</button>
        <button type="button" className="ad-button" onClick={() => setDeleting(true)}>{t("organization.groups.delete")}</button>
      </>}
    </Heading>
    <Failure text={groups.failure || members.failure || failure}/>
    {reader.administers && <form className="og-inline" onSubmit={(event) => {
      event.preventDefault();
      const [kind, member] = [adding.slice(0, adding.indexOf(":")), adding.slice(adding.indexOf(":") + 1)];
      if (member) act(capability("organization.group.add", { id, kind, member }).then(() => setAdding("")));
    }}>
      <select className="ad-input" aria-label={t("organization.groups.addWho")} value={adding} onChange={(event) => setAdding(event.target.value)}>
        <option value="">{t("organization.groups.choose")}</option>
        {candidates.map((candidate) => <option key={candidate.value} value={candidate.value}>{candidate.label}</option>)}
      </select>
      <button className="ad-button primary" disabled={!adding}>{t("organization.groups.add")}</button>
    </form>}
    {members.answer && (members.answer.length === 0 ? <p className="ad-message">{t("organization.groups.empty")}</p>
      : <table className="ad-table og-table" aria-label={t("organization.groups.members")}>
        <thead><tr><th>{t("organization.name")}</th><th>{t("organization.email")}</th><th>{t("organization.groups.kind")}</th>
          {reader.administers && <th><span className="og-hidden">{t("organization.actions")}</span></th>}</tr></thead>
        <tbody>{members.answer.map((member) => <tr key={`${member.kind}:${member.id}`}>
          <td>{member.kind === "group" ? <a className="og-link" href={`${here}/${encodeURIComponent(member.id)}`}>{member.name}</a> : member.name}</td>
          <td>{member.email ?? "—"}</td>
          <td>{t(`organization.groups.kind.${member.kind}`)}</td>
          {reader.administers && <td className="og-row-actions">
            <button type="button" className="ad-button og-icon" aria-label={t("organization.groups.removeName", { name: member.name })} title={t("organization.groups.remove")}
              onClick={() => act(capability("organization.group.remove", { id, kind: member.kind, member: member.id }))}><UserMinus size={18}/></button>
          </td>}
        </tr>)}</tbody>
      </table>)}
    {group && reader.administers && <Administrators groupId={id} people={people.answer ?? []}/>}
    {editing && group && <GroupDialog group={group} onClose={() => setEditing(false)} onSaved={reload}/>}
    {deleting && group && <FormDialog title={t("organization.groups.deleteTitle", { name: group.name })} action={t("organization.groups.delete")} destructive
      onClose={() => setDeleting(false)} onSubmit={() => capability("organization.group.delete", { id }).then(() => { location.hash = here; })}>
      <p>{t("organization.groups.deleteLead")}</p>
    </FormDialog>}
  </>;
}

function Administrators({ groupId, people }: { groupId: string; people?: Member[] }) {
  const t = useT();
  const refusal = useRefusal();
  const roster = useAnswer<GroupAdministrator[]>(groupAdminCapabilities.list.id, { groupId });
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const candidates = people?.filter((member) => member.state === "active" && member.role !== "guest"
    && !roster.answer?.some((admin) => admin.userId === member.userId));
  async function change(id: string, userId: string) {
    setBusy(true); setError("");
    try { await capability(id, { groupId, userId }); setSelected(""); roster.reload(); }
    catch (failure) { setError(refusal(failure)); }
    finally { setBusy(false); }
  }
  return <section aria-label={t("organization.groups.administrators")}>
    <h2>{t("organization.groups.administrators")}</h2>
    <Failure text={error || roster.failure}/>
    {!roster.failure && roster.answer && <>
      {candidates && <form className="og-inline" onSubmit={(event) => {
        event.preventDefault(); if (selected) void change(groupAdminCapabilities.add.id, selected);
      }}>
        <select className="ad-input" aria-label={t("organization.groups.chooseAdmin")} value={selected} onChange={(event) => setSelected(event.target.value)}>
          <option value="">{t("organization.groups.chooseAdmin")}</option>
          {candidates.map((member) => <option key={member.userId} value={member.userId}>{member.email ? member.name + " (" + member.email + ")" : member.name}</option>)}
        </select>
        <button className="ad-button" disabled={!selected || busy}>{t("organization.groups.grant")}</button>
      </form>}
      {roster.answer.length ? <table className="ad-table og-table" aria-label={t("organization.groups.administrators")}>
        <thead><tr><th>{t("organization.name")}</th><th>{t("organization.email")}</th>
          {people && <th><span className="og-hidden">{t("organization.actions")}</span></th>}</tr></thead>
        <tbody>{roster.answer.map((admin) => <tr key={admin.userId}><td>{admin.name}</td><td>{admin.email ?? "—"}</td>
          {people && <td><button className="ad-button" disabled={busy} onClick={() => void change(groupAdminCapabilities.remove.id, admin.userId)}>
            {t("organization.groups.revoke", { name: admin.name })}</button></td>}</tr>)}</tbody>
      </table> : <p className="ad-message">{t("organization.groups.noAdministrators")}</p>}
    </>}
  </section>;
}
