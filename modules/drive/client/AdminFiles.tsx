import { displayDate } from "@open-workspace/client-core/model";
import { useEffect, useState } from "react";
import { accessSettingKeys, type AccessSetting, type Role, type SettingInEffect, type Subject } from "@open-workspace/core/access";
import { describe } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import "./admin-files.css";
import { UserText } from "@open-workspace/client-core/text";
import { SelectControl } from "@open-workspace/client-core/ui/Select";

/*
 * Apps › Files in Admin (W13; docs/design/permissions.md, section 5): the organization's administrators find any of
 * its files, see who has access and each setting with where it comes from, change and lock a setting, remove access
 * and hand a file to another owner. Nothing here opens a file: the capabilities behind it
 * (modules/drive/server/admin.ts) never answer with what is in one, and every look is in the audit log.
 */

interface Found {
  id: string; name: string; kind: string; owner: { id: string; name?: string }; parentId: string | null;
  path: { id: string; name: string }[]; driveId?: string; size?: number; createdAt: number; modifiedAt: number; trashed: boolean;
}
interface Access { owner: string; grants: { subject: Subject; role: Role; inherited?: string }[]; settings: SettingInEffect[] }
interface Member { userId: string; name: string; email?: string; state: string }
interface Group { id: string; name: string }

const settingNames: Record<AccessSetting, string> = {
  "collaborators.view": "drive.adminFiles.setting.collaborators_view", "collaborators.invite": "drive.adminFiles.setting.collaborators_invite",
  copy: "drive.adminFiles.setting.copy", take_out: "drive.adminFiles.setting.take_out", comment: "drive.adminFiles.setting.comment",
};

export default function AdminFiles() {
  const t = useT();
  const locale = useLocale();
  const [query, setQuery] = useState("");
  const [owner, setOwner] = useState("");
  const [found, setFound] = useState<Found[]>();
  const [open, setOpen] = useState<{ file: Found; access: Access }>();
  const [members, setMembers] = useState<Member[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const date = (value: number) => displayDate(value, locale, { dateStyle: "medium", timeStyle: "short" });
  const nameOf = (id: string) => members.find((member) => member.userId === id)?.name ?? id;
  const who = (subject: Subject) => subject.kind === "members" ? t("drive.adminFiles.everyone")
    : subject.kind === "group" ? groups.find((group) => group.id === subject.id)?.name ?? subject.id : nameOf(subject.id);

  useEffect(() => {
    callCapability<Member[]>("organization.member.list").then(setMembers, () => undefined);
    callCapability<Group[]>("organization.group.list").then(setGroups, () => undefined);
  }, []);

  async function act<T>(work: () => Promise<T>) {
    setBusy(true);
    setFailure("");
    try { return await work(); } catch (error) { setFailure(t(errorText(error))); return undefined; } finally { setBusy(false); }
  }
  const search = () => act(async () => {
    setOpen(undefined);
    setFound(await callCapability<Found[]>("drive.admin.file.search", { ...(query.trim() ? { query: query.trim() } : {}), ...(owner.trim() ? { owner: owner.trim() } : {}) }));
  });
  const show = (id: string) => act(async () => setOpen(await callCapability<{ file: Found; access: Access }>("drive.admin.file.get", { id })));
  const after = (id: string) => (access: unknown) => { void access; return show(id); };

  if (open) {
    const { file, access } = open;
    return <FileDetails file={file} access={access} busy={busy} failure={failure} who={who} nameOf={nameOf} members={members} date={date}
      onBack={() => setOpen(undefined)}
      onSetting={(key, value, version, lock) => act(() => callCapability("drive.admin.setting.change", { id: file.id, key, value, expectedVersion: version, ...(lock !== undefined ? { lock } : {}) }).then(after(file.id)))}
      onRevoke={(subject) => act(() => callCapability("drive.admin.access.revoke", { id: file.id, subject }).then(after(file.id)))}
      onTransfer={(to) => act(() => callCapability("drive.admin.file.transfer", { id: file.id, to }).then(after(file.id)))}/>;
  }
  return <>
    <h1>{t("drive.adminFiles.title")}</h1>
    <p className="ad-lead">{t("drive.adminFiles.lead")}</p>
    <form className="ad-filters" onSubmit={(event) => { event.preventDefault(); void search(); }}>
      <input className="ad-input" aria-label={t("drive.adminFiles.name")} placeholder={t("drive.adminFiles.name")} value={query} onChange={(event) => setQuery(event.target.value)}/>
      <input className="ad-input" aria-label={t("drive.adminFiles.owner")} placeholder={t("drive.adminFiles.owner")} value={owner} onChange={(event) => setOwner(event.target.value)}/>
      <button type="submit" className="ad-button primary" disabled={busy}>{t("drive.adminFiles.search")}</button>
    </form>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {found && !found.length && <p className="ad-message">{t("drive.adminFiles.none")}</p>}
    {found && found.length > 0 && <table className="ad-table ad-records" aria-label={t("drive.adminFiles.title")}>
      <thead><tr><th>{t("drive.adminFiles.name")}</th><th>{t("drive.adminFiles.owner")}</th><th>{t("drive.adminFiles.location")}</th><th>{t("drive.adminFiles.modified")}</th></tr></thead>
      <tbody>{found.map((file) => <tr key={file.id}>
        <td className="ad-record-title"><button type="button" className="df-link" onClick={() => void show(file.id)}><UserText>{file.name}</UserText></button>
          <br/><span className="ad-lead">{describe(file.kind, locale).label}{file.trashed ? ` · ${t("drive.adminFiles.inTrash")}` : ""}</span></td>
        <td data-label={t("drive.adminFiles.owner")}>{file.owner.name ?? nameOf(file.owner.id)}</td>
        <td data-label={t("drive.adminFiles.location")}>{file.path.length ? file.path.map((folder) => folder.name).join(" › ") : t("drive.adminFiles.top")}</td>
        <td data-label={t("drive.adminFiles.modified")}>{date(file.modifiedAt)}</td>
      </tr>)}</tbody>
    </table>}
  </>;
}

function FileDetails({ file, access, busy, failure, who, nameOf, members, date, onBack, onSetting, onRevoke, onTransfer }: {
  file: Found; access: Access; busy: boolean; failure: string; who: (subject: Subject) => string; nameOf: (id: string) => string; members: Member[];
  date: (value: number) => string; onBack: () => void;
  onSetting: (key: AccessSetting, value: Role, version: number, lock?: string | null) => Promise<unknown>;
  onRevoke: (subject: Subject) => Promise<unknown>; onTransfer: (to: string) => Promise<unknown>;
}) {
  const t = useT();
  const locale = useLocale();
  const [to, setTo] = useState("");
  const [reasons, setReasons] = useState<Partial<Record<AccessSetting, string>>>({});
  const settings = accessSettingKeys.map((key) => access.settings.find((setting) => setting.key === key)).filter((setting): setting is SettingInEffect => Boolean(setting));
  const from = (setting: SettingInEffect) => setting.locked ? t("drive.adminFiles.lockedBy", { name: nameOf(setting.locked.by), reason: setting.locked.reason })
    : setting.byAdministrator ? t("drive.adminFiles.setBy", { name: nameOf(setting.byAdministrator.id) }) : t(`drive.adminFiles.from.${setting.from}`);
  return <>
    <button type="button" className="ad-button df-back" onClick={onBack}>{t("drive.adminFiles.back")}</button>
    <h1><UserText>{file.name}</UserText></h1>
    <p className="ad-lead">{t("drive.adminFiles.detailsLead")}</p>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    <table className="ad-table" aria-label={t("drive.adminFiles.details")}>
      <tbody>
        <tr><th scope="row">{t("drive.adminFiles.owner")}</th><td>{file.owner.name ?? nameOf(access.owner)}</td></tr>
        <tr><th scope="row">{t("drive.adminFiles.type")}</th><td>{describe(file.kind, locale).label}</td></tr>
        <tr><th scope="row">{t("drive.adminFiles.location")}</th><td>{file.path.length ? file.path.map((folder) => folder.name).join(" › ") : t("drive.adminFiles.top")}</td></tr>
        <tr><th scope="row">{t("drive.adminFiles.created")}</th><td>{date(file.createdAt)}</td></tr>
        <tr><th scope="row">{t("drive.adminFiles.modified")}</th><td>{date(file.modifiedAt)}</td></tr>
        {file.trashed && <tr><th scope="row">{t("drive.adminFiles.inTrash")}</th><td>{t("drive.adminFiles.yes")}</td></tr>}
      </tbody>
    </table>

    <h2 className="df-heading">{t("drive.adminFiles.access")}</h2>
    <table className="ad-table ad-records" aria-label={t("drive.adminFiles.access")}>
      <thead><tr><th>{t("drive.adminFiles.who")}</th><th>{t("drive.adminFiles.role")}</th><th>{t("drive.adminFiles.through")}</th><th><span className="ad-hidden">{t("drive.adminFiles.actions")}</span></th></tr></thead>
      <tbody>
        <tr><td className="ad-record-title">{file.owner.name ?? nameOf(access.owner)}</td><td data-label={t("drive.adminFiles.role")}>{t("drive.adminFiles.ownerRole")}</td><td data-label={t("drive.adminFiles.through")}>{t("drive.adminFiles.ownership")}</td><td/></tr>
        {access.grants.map((grant) => <tr key={`${grant.subject.kind}:${"id" in grant.subject ? grant.subject.id : ""}:${grant.inherited ?? ""}`}>
          <td className="ad-record-title">{who(grant.subject)}</td>
          <td data-label={t("drive.adminFiles.role")}>{t(`drive.adminFiles.roles.${grant.role}`)}</td>
          <td data-label={t("drive.adminFiles.through")}>{grant.inherited ? t(grant.inherited === file.driveId ? "drive.adminFiles.from.drive" : "drive.adminFiles.fromFolder") : t("drive.adminFiles.onThisFile")}</td>
          <td>{!grant.inherited && <button type="button" className="ad-button" disabled={busy}
            aria-label={t("drive.adminFiles.removeName", { name: who(grant.subject) })} onClick={() => void onRevoke(grant.subject)}>{t("drive.adminFiles.remove")}</button>}</td>
        </tr>)}
      </tbody>
    </table>

    <h2 className="df-heading">{t("drive.adminFiles.settings")}</h2>
    <table className="ad-table ad-records" aria-label={t("drive.adminFiles.settings")}>
      <thead><tr><th>{t("drive.adminFiles.setting")}</th><th>{t("drive.adminFiles.value")}</th><th>{t("drive.adminFiles.source")}</th><th>{t("drive.adminFiles.lock")}</th></tr></thead>
      <tbody>{settings.map((setting) => <tr key={setting.key}>
        <td className="ad-record-title">{t(settingNames[setting.key])}</td>
        <td data-label={t("drive.adminFiles.value")}><SelectControl className="ad-input" aria-label={t(settingNames[setting.key])} value={setting.value} disabled={busy}
          onChange={(event) => void onSetting(setting.key, event.target.value as Role, setting.version)}>
          {setting.choices.map((choice) => <option key={choice.value} value={choice.value} disabled={!choice.available}>
            {t(`drive.adminFiles.atLeast.${choice.value}`)}{choice.excludedBy ? ` (${t(`drive.adminFiles.excludedBy.${choice.excludedBy}`)})` : ""}</option>)}
        </SelectControl></td>
        <td data-label={t("drive.adminFiles.source")}>{from(setting)}</td>
        <td>{setting.locked
          ? <button type="button" className="ad-button" disabled={busy} onClick={() => void onSetting(setting.key, setting.value, setting.version, null)}>{t("drive.adminFiles.unlock")}</button>
          : <form className="ad-filters" onSubmit={(event) => { event.preventDefault(); void onSetting(setting.key, setting.value, setting.version, reasons[setting.key] ?? ""); }}>
            <input className="ad-input" aria-label={t("drive.adminFiles.reasonFor", { setting: t(settingNames[setting.key]) })} placeholder={t("drive.adminFiles.reason")}
              value={reasons[setting.key] ?? ""} onChange={(event) => setReasons({ ...reasons, [setting.key]: event.target.value })}/>
            <button type="submit" className="ad-button" disabled={busy || !(reasons[setting.key] ?? "").trim()}
              aria-label={t("drive.adminFiles.lockName", { setting: t(settingNames[setting.key]) })}>{t("drive.adminFiles.lock")}</button>
          </form>}</td>
      </tr>)}</tbody>
    </table>

    {!file.driveId && <>
      <h2 className="df-heading">{t("drive.adminFiles.transfer")}</h2>
      <p className="ad-lead">{t("drive.adminFiles.transferLead")}</p>
      <form className="ad-filters" onSubmit={(event) => { event.preventDefault(); if (to) void onTransfer(to); }}>
        <SelectControl className="ad-input" aria-label={t("drive.adminFiles.newOwner")} value={to} onChange={(event) => setTo(event.target.value)}>
          <option value="">{t("drive.adminFiles.choosePerson")}</option>
          {members.filter((member) => member.state === "active" && member.userId !== access.owner).map((member) =>
            <option key={member.userId} value={member.userId}>{member.name}{member.email ? ` (${member.email})` : ""}</option>)}
        </SelectControl>
        <button type="submit" className="ad-button primary" disabled={busy || !to}>{t("drive.adminFiles.transferButton")}</button>
      </form>
    </>}
  </>;
}
