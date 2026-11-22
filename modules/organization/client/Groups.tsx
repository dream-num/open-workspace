import { useState } from "react";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { translateText, useT } from "@open-workspace/client-core/i18n";
import { ArrowLeft, Users as GroupIcon, UserMinus } from "@open-workspace/client-core/ui/icons";
import { PeoplePicker, PersonName } from "@open-workspace/client-core/people";
import type { Group, GroupAdministrator, GroupMember, Member } from "@open-workspace/core/organization";
import type { DirectoryEntry } from "@open-workspace/core/people";
import { capability, Failure, FormDialog, Heading, useAnswer, useDate, useReader, useRefusal } from "./shared";

const here = "#/admin/p/organization.groups";

/**
 * Directory › Groups: the organization's groups, and one group with its members at `#/admin/p/organization.groups/<id>`.
 * A group holds people and other groups; sharing with a group reaches everyone in it, however deep (W5). A group has
 * administrators the organization's administrators choose (W16, decision 0042), who set for its members what the
 * organization leaves open to groups; they see their groups here, and the settings they set, and change nothing else.
 */
export default function Groups({ route }: AdminPageProps) {
  const id = route.split("/")[0];
  return id ? <GroupPage id={decodeURIComponent(id)}/> : <GroupList/>;
}

function GroupList() {
  const t = useT();
  const reader = useReader();
  const all = useAnswer<Group[]>("organization.group.list");
  // A group's administrator sees the groups they administer.
  const groups = { ...all, answer: reader.administers ? all.answer : all.answer?.filter((group) => reader.groups.includes(group.id)) };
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
  // Who is who, for an administrator of the organization or of a group.
  const seesPeople = reader.administers || reader.groups.length > 0;
  const people = useAnswer<Member[]>(seesPeople ? "organization.member.list" : undefined);
  const administrators = useAnswer<GroupAdministrator[]>("organization.group.administrators", { id });
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [adding, setAdding] = useState<DirectoryEntry>();
  const [failure, setFailure] = useState("");
  const group = groups.answer?.find((each) => each.id === id);
  const reload = () => { groups.reload(); members.reload(); administrators.reload(); };
  // Who is in the group already, as the picker names entries: a person or a group, and the group itself.
  const inside = [...(members.answer ?? []).map((member) => `${member.kind === "user" ? "person" : "group"}:${member.id}`), `group:${id}`];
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
      if (adding) act(capability("organization.group.add", { id, kind: adding.kind === "group" ? "group" : "user", member: adding.id }).then(() => setAdding(undefined)));
    }}>
      {adding ? <span className="og-chip">{adding.kind === "group" ? t("organization.groups.groupNamed", { name: adding.name }) : adding.name}
        <button type="button" className="og-chip-remove" aria-label={t("organization.groups.unpick", { name: adding.name })} onClick={() => setAdding(undefined)}>×</button></span>
        : <PeoplePicker className="og-picker" label={t("organization.groups.addWho")} placeholder={t("organization.groups.choose")} exclude={inside} onPick={setAdding}/>}
      <button className="ad-button primary" disabled={!adding}>{t("organization.groups.add")}</button>
    </form>}
    {members.answer && (members.answer.length === 0 ? <p className="ad-message">{t("organization.groups.empty")}</p>
      : <table className="ad-table og-table" aria-label={t("organization.groups.members")}>
        <thead><tr><th>{t("organization.name")}</th><th>{t("organization.email")}</th><th>{t("organization.groups.kind")}</th>
          {reader.administers && <th><span className="og-hidden">{t("organization.actions")}</span></th>}</tr></thead>
        <tbody>{members.answer.map((member) => <tr key={`${member.kind}:${member.id}`}>
          <td>{member.kind === "group" ? <a className="og-link" href={`${here}/${encodeURIComponent(member.id)}`}>{member.name}</a> : <PersonName id={member.id} name={member.name}/>}</td>
          <td>{member.email ?? "—"}</td>
          <td>{t(`organization.groups.kind.${member.kind}`)}</td>
          {reader.administers && <td className="og-row-actions">
            <button type="button" className="ad-button og-icon" aria-label={t("organization.groups.removeName", { name: member.name })} title={t("organization.groups.remove")}
              onClick={() => act(capability("organization.group.remove", { id, kind: member.kind, member: member.id }))}><UserMinus size={18}/></button>
          </td>}
        </tr>)}</tbody>
      </table>)}
    <Administrators id={id} administrators={administrators.answer} failure={administrators.failure} people={people.answer} onChanged={reload}/>
    {(reader.administers || reader.groups.includes(id)) && <GroupSettings id={id} name={group?.name ?? ""}/>}
    {editing && group && <GroupDialog group={group} onClose={() => setEditing(false)} onSaved={reload}/>}
    {deleting && group && <FormDialog title={t("organization.groups.deleteTitle", { name: group.name })} action={t("organization.groups.delete")} destructive
      onClose={() => setDeleting(false)} onSubmit={() => capability("organization.group.delete", { id }).then(() => { location.hash = here; })}>
      <p>{t("organization.groups.deleteLead")}</p>
    </FormDialog>}
  </>;
}

/**
 * A group's administrators (W16): the organization's administrators add active members who are not guests, and take
 * them away; everyone who sees the group sees who administers it.
 */
function Administrators({ id, administrators, failure, people, onChanged }: {
  id: string; administrators?: GroupAdministrator[]; failure: string; people?: Member[]; onChanged: () => void;
}) {
  const t = useT();
  const reader = useReader();
  const refusal = useRefusal();
  const date = useDate();
  const [adding, setAdding] = useState<DirectoryEntry>();
  const [problem, setProblem] = useState("");
  // Guests do not administer groups; the server says so too.
  const holding = [...(administrators ?? []).map((entry) => `person:${entry.userId}`),
    ...(people ?? []).filter((person) => person.role === "guest").map((person) => `person:${person.userId}`)];
  const name = (userId: string) => people?.find((person) => person.userId === userId)?.name ?? userId;
  const act = (work: Promise<unknown>) => { setProblem(""); work.then(onChanged).catch((error: unknown) => setProblem(refusal(error))); };
  return <section className="og-section" aria-labelledby="og-group-administrators">
    <h2 id="og-group-administrators">{t("organization.groups.administrators")}</h2>
    <p className="ad-lead">{t("organization.groups.administratorsLead")}</p>
    <Failure text={failure || problem}/>
    {reader.administers && <form className="og-inline" onSubmit={(event) => {
      event.preventDefault();
      if (adding) act(capability("organization.group.administrator.add", { id, userId: adding.id }).then(() => setAdding(undefined)));
    }}>
      {adding ? <span className="og-chip">{adding.name}
        <button type="button" className="og-chip-remove" aria-label={t("organization.groups.unpick", { name: adding.name })} onClick={() => setAdding(undefined)}>×</button></span>
        : <PeoplePicker className="og-picker" kinds={["person"]} label={t("organization.groups.administratorWho")} placeholder={t("organization.groups.chooseMember")}
          exclude={holding} onPick={setAdding}/>}
      <button className="ad-button primary" disabled={!adding}>{t("organization.groups.addAdministrator")}</button>
    </form>}
    {administrators && (administrators.length === 0 ? <p className="ad-message">{t("organization.groups.noAdministrators")}</p>
      : <table className="ad-table og-table" aria-label={t("organization.groups.administrators")}>
        <thead><tr><th>{t("organization.name")}</th><th>{t("organization.email")}</th><th>{t("organization.groups.madeBy")}</th>
          {reader.administers && <th><span className="og-hidden">{t("organization.actions")}</span></th>}</tr></thead>
        <tbody>{administrators.map((entry) => <tr key={entry.userId}>
          <td><PersonName id={entry.userId} name={entry.name}/></td>
          <td>{entry.email ?? "—"}</td>
          <td>{t("organization.groups.madeByOn", { name: name(entry.grantedBy), date: date(entry.grantedAt) })}</td>
          {reader.administers && <td className="og-row-actions">
            <button type="button" className="ad-button og-icon" aria-label={t("organization.groups.removeAdministratorName", { name: entry.name })}
              title={t("organization.groups.removeAdministrator")}
              onClick={() => act(capability("organization.group.administrator.remove", { id, userId: entry.userId }))}><UserMinus size={18}/></button>
          </td>}
        </tr>)}</tbody>
      </table>)}
  </section>;
}

/** The modules whose settings this group may set, each opening Admin's settings for the group (W16). */
function GroupSettings({ id, name }: { id: string; name: string }) {
  const t = useT();
  const settings = useAnswer<{ module: string }[]>("admin.setting.list", { scope: "group", group: id });
  const modules = [...new Set((settings.answer ?? []).map((setting) => setting.module))];
  if (!settings.answer || !modules.length) return null;
  return <section className="og-section" aria-labelledby="og-group-settings">
    <h2 id="og-group-settings">{t("organization.groups.settings")}</h2>
    <p className="ad-lead">{t("organization.groups.settingsLead", { name })}</p>
    <ul className="og-links">{modules.map((module) => <li key={module}>
      <a className="og-link" href={`#/admin/${module}/group/${encodeURIComponent(id)}`}>
        {t("organization.groups.settingsOf", { module: translateText(`admin.module.${module}`, module[0].toUpperCase() + module.slice(1)) })}
      </a>
    </li>)}</ul>
  </section>;
}
