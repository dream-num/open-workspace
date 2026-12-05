import { useEffect, useState } from "react";
import type { SharedDriveStorageStatus } from "@open-workspace/core/drive-ai";
import type { Member } from "@open-workspace/core/organization";
import { formatStorageBytes } from "@open-workspace/core/storage-quota";
import { teamDriveOperations, teamDriveRoles, teamDriveSettingKeys, type TeamDrive, type TeamDriveMember, type TeamDriveRole, type TeamDriveServiceAccount, type TeamDriveSetting } from "@open-workspace/core/team-drives";
import { ArrowLeft, Settings } from "@open-workspace/client-core/ui/icons";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { filesChanged } from "@open-workspace/client-core/storage";
import "./team-drive.css";

export type TeamDriveView = Omit<TeamDrive, "members"> & { members?: (TeamDriveMember & { inactive?: true })[]; trashedAt?: number };

function readDrive(id: string, administration: boolean) {
  return administration ? callCapability<TeamDriveView>("drive.admin.drive.get", { id }) : callCapability<TeamDrive>(teamDriveOperations.get.id, { id });
}

const roleNames: Record<TeamDriveRole, string> = {
  viewer: "drive.adminFiles.roles.viewer",
  commenter: "drive.adminFiles.roles.commenter",
  contributor: "drive.teamDrives.contributor",
  contentManager: "drive.teamDrives.contentManager",
  manager: "drive.adminFiles.roles.manager",
};

const settingNames: Record<TeamDriveSetting, string> = {
  allowGuests: "drive.teamDrives.allowGuests",
  allowNonMembers: "drive.teamDrives.allowNonMembers",
  allowViewerCopies: "drive.teamDrives.allowViewerCopies",
  creatorsManage: "drive.teamDrives.creatorsManage",
};

type PanelProps = { id: string; administration?: boolean; showSettings?: boolean; onChanged?: (drive: TeamDriveView) => void; onClose?: () => void };

/** The same Drive policy and roster in the manager's dialog and in Admin. */
export function TeamDrivePanel({ id, administration = false, showSettings = false, onChanged, onClose }: PanelProps) {
  const t = useT();
  const me = useSession()?.principal?.user.id;
  const [drive, setDrive] = useState<TeamDriveView>();
  const [people, setPeople] = useState<Member[]>();
  const [serviceAccounts, setServiceAccounts] = useState<TeamDriveServiceAccount[]>();
  const [directoryFailure, setDirectoryFailure] = useState("");
  const [failure, setFailure] = useState<{ message: string; conflict: boolean }>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [person, setPerson] = useState("");
  const [role, setRole] = useState<TeamDriveRole>("viewer");
  const [reasons, setReasons] = useState<Partial<Record<TeamDriveSetting, string>>>({});
  const [storageStatus, setStorageStatus] = useState<SharedDriveStorageStatus>();
  const [limitAmount, setLimitAmount] = useState("");
  const [limitUnit, setLimitUnit] = useState<"KB" | "MB" | "GB" | "TB">("GB");
  const edit = administration || drive?.role === "manager";
  const button = administration ? "ad-button" : "text-button";
  const Heading = administration ? "h2" : "h3";
  const report = (error: unknown) => setFailure({
    message: errorText(error), conflict: error instanceof CapabilityRefusal && error.code === "conflict",
  });

  useEffect(() => {
    let live = true;
    readDrive(id, administration).then((answer) => { if (live) setDrive(answer); }, (error: unknown) => {
      if (live) report(error);
    });
    callCapability<SharedDriveStorageStatus>("drive.drive.storage.get", { id })
      .then((status) => { if (live) setStorageStatus(status); }, () => { if (live) setStorageStatus(undefined); });
    return () => { live = false; };
  }, [id, administration]);

  useEffect(() => {
    if (!edit) return;
    let live = true;
    callCapability<Member[]>("organization.member.list").then((answer) => { if (live) setPeople(answer); }, (error: unknown) => {
      if (live) setDirectoryFailure(errorText(error));
    });
    return () => { live = false; };
  }, [edit]);

  useEffect(() => {
    if (!edit) return;
    let live = true;
    const load = administration
      ? callCapability<{ accounts: { id: string; name: string; state: string }[] }>("identity.serviceaccount.list", {})
        .then((answer) => answer.accounts.filter((entry) => entry.state === "active").map(({ id: accountId, name }) => ({ id: accountId, name })))
      : callCapability<{ accounts: TeamDriveServiceAccount[] }>(teamDriveOperations.serviceAccounts.id, { id })
        .then((answer) => answer.accounts);
    load.then((answer) => { if (live) setServiceAccounts(answer); }, () => { if (live) setServiceAccounts([]); });
    return () => { live = false; };
  }, [edit, id, administration]);

  function accept(answer: TeamDriveView) {
    setDrive(answer);
    onChanged?.(answer);
  }

  async function act(work: () => Promise<void>, success?: string) {
    setFailure(undefined);
    setFeedback("");
    setBusy(true);
    try { await work(); if (success && !administration) setFeedback(success); } catch (error) { report(error); } finally { setBusy(false); }
  }

  const reload = () => act(async () => accept(await readDrive(id, administration)));

  function changeMember(userId: string, next: TeamDriveRole, adding: boolean) {
    return act(async () => {
      const input = { id, userId, role: next };
      let answer: TeamDriveView;
      if (administration) {
        answer = await (adding ? callCapability<TeamDriveView>("drive.admin.drive.member.add", input)
          : callCapability<TeamDriveView>("drive.admin.drive.member.update", input));
      } else {
        answer = await callCapability<TeamDrive>(adding ? teamDriveOperations.addMember.id : teamDriveOperations.updateMember.id, input);
      }
      filesChanged();
      accept(answer);
      if (adding) setPerson("");
      if (!administration && userId === me && next !== "manager") onClose?.();
    }, adding ? "drive.teamDrives.memberAdded" : "drive.teamDrives.roleSaved");
  }

  function removeMember(userId: string) {
    return act(async () => {
      if (administration) await callCapability("drive.admin.drive.member.remove", { id, userId });
      else await callCapability(teamDriveOperations.removeMember.id, { id, userId });
      filesChanged();
      if (!administration && userId === me) { onClose?.(); return; }
      accept(await readDrive(id, administration));
    }, "drive.teamDrives.memberRemoved");
  }

  async function saveStorageLimit(removeLimit = false) {
    const multipliers: Record<"KB" | "MB" | "GB" | "TB", number> = {
      KB: 1024,
      MB: 1024 ** 2,
      GB: 1024 ** 3,
      TB: 1024 ** 4,
    };
    const parsed = Number(limitAmount);
    if (!removeLimit && (!Number.isFinite(parsed) || parsed <= 0)) return;
    const limitBytes = removeLimit ? null : Math.round(parsed * multipliers[limitUnit]);
    await act(async () => {
      await callCapability("admin.storage.limits.set", {
        driveLimit: { driveId: id, limitBytes },
      });
      const refreshed = await callCapability<SharedDriveStorageStatus>("drive.drive.storage.get", { id });
      setStorageStatus(refreshed);
      if (removeLimit) setLimitAmount("");
      filesChanged();
    }, "drive.teamDrives.quotaSaved");
  }

  async function changeSetting(key: TeamDriveSetting, value: boolean, lock?: string | null) {
    if (!drive) return;
    const expectedVersion = drive.settingsVersion;
    await act(async () => {
      const answer = await (administration
        ? callCapability<TeamDriveView>("drive.admin.drive.setting.change", { id, key, value, expectedVersion, lock })
        : callCapability<TeamDrive>(teamDriveOperations.update.id, { id, settings: { [key]: value }, expectedVersion }));
      accept(answer);
      filesChanged();
      if (lock) setReasons((current) => ({ ...current, [key]: "" }));
    }, "drive.teamDrives.settingsSaved");
  }

  const eligible = (people ?? []).filter((member) => member.state === "active" && (drive?.settings.allowGuests || member.role !== "guest")
    && !(administration && member.userId === me) && !drive?.members?.some(({ userId }) => userId === member.userId));
  const eligibleServices = (serviceAccounts ?? []).filter((account) => !drive?.members?.some(({ userId }) => userId === account.id));
  const hasCandidates = eligible.length > 0 || eligibleServices.length > 0;
  const validChoice = eligible.some(({ userId }) => userId === person) || eligibleServices.some(({ id: accountId }) => accountId === person);
  const nameOf = (userId: string) => people?.find((member) => member.userId === userId)?.name
    || serviceAccounts?.find((account) => account.id === userId)?.name || userId;
  const options = teamDriveRoles.map((entry) => <option key={entry} value={entry}>{t(roleNames[entry])}</option>);

  return <>
    {!administration && feedback && <p className="td-feedback" role="status">{t(feedback)}</p>}
    {failure && <p className="td-error" role="alert">{t(failure.message)}
      {failure.conflict && <button className={button} type="button" disabled={busy} onClick={() => void reload()}>{t("drive.teamDrives.reload")}</button>}
    </p>}
    {!failure && !drive && <p role="status">{t("drive.teamDrives.loading")}</p>}
    {drive && <>
      {(administration || !showSettings) && <section className="td-section">
        {administration && <Heading>{t("drive.teamDrives.members")}</Heading>}
        {drive.members?.length && !administration ? <ul className="td-roster" aria-label={t("drive.teamDrives.members")}>
          {drive.members.map(member => {
            const person = edit ? people?.find(entry => entry.userId === member.userId) : undefined;
            const name = member.name || person?.name || member.userId;
            return <li key={member.userId}>
              <span className={member.kind === "service" ? "td-avatar td-avatar-service" : "td-avatar"} aria-hidden>{Array.from(name)[0]}</span>
              <span className="td-person"><span>{name}</span>{member.kind === "service" ? <small><span className="td-badge">{t("drive.teamDrives.serviceAccount")}</span></small>
                : person?.email && <small>{person.email}</small>}</span>
              {edit ? <select className="td-role" aria-label={t("drive.teamDrives.roleFor", { name })}
                value={member.role} disabled={busy} onChange={event => event.target.value === "remove"
                  ? void removeMember(member.userId) : void changeMember(member.userId, event.target.value as TeamDriveRole, false)}>
                {options}<option value="remove">{t("drive.teamDrives.removeAccess")}</option>
              </select> : <span className="td-role-read">{t(roleNames[member.role])}</span>}
            </li>;
          })}
        </ul> : drive.members?.length ? <div className="td-table-wrap">
          <table className="ad-table td-table" aria-label={t("drive.teamDrives.members")}>
            <thead><tr><th scope="col">{t("drive.adminFiles.who")}</th><th scope="col">{t("drive.adminFiles.role")}</th>
              {edit && <th scope="col">{t("drive.adminFiles.actions")}</th>}</tr></thead>
            <tbody>{drive.members.map((member) => {
              const name = member.name || nameOf(member.userId);
              return <tr key={member.userId}>
                <td>{name}{member.kind === "service" && <div className="ad-hint"><span className="td-badge">{t("drive.teamDrives.serviceAccount")}</span></div>}
                  {member.inactive && <div className="ad-hint">{t("drive.teamDrives.memberInactive")}</div>}</td>
                <td>{edit && !(administration && me === member.userId)
                  ? <select className="ad-input" aria-label={t("drive.teamDrives.roleFor", { name })} value={member.role} disabled={busy || member.inactive}
                    onChange={(event) => void changeMember(member.userId, event.target.value as TeamDriveRole, false)}>{options}</select>
                  : t(roleNames[member.role])}</td>
                {edit && <td><button className={button} type="button" disabled={busy} aria-label={t("drive.adminFiles.removeName", { name })}
                  onClick={() => void removeMember(member.userId)}>{t("drive.adminFiles.remove")}</button></td>}
              </tr>;
            })}</tbody>
          </table>
        </div> : <p>{t("drive.teamDrives.noMembers")}</p>}

        {edit && directoryFailure && <p className="td-error" role="alert">{t(directoryFailure)}</p>}
        {edit && hasCandidates && <form className="ad-filters td-form" onSubmit={(event) => {
          event.preventDefault();
          if (validChoice) void changeMember(person, role, true);
        }}>
          <select className="ad-input" aria-label={t("drive.teamDrives.choosePerson")} value={person} onChange={(event) => setPerson(event.target.value)}>
            <option value="">{t("drive.teamDrives.choosePerson")}</option>
            {eligibleServices.length > 0 ? <>
              {eligible.length > 0 && <optgroup label={t("drive.teamDrives.people")}>
                {eligible.map((member) => <option key={member.userId} value={member.userId}>{member.name || member.userId}{member.email ? ` (${member.email})` : ""}</option>)}
              </optgroup>}
              <optgroup label={t("drive.teamDrives.serviceAccounts")}>
                {eligibleServices.map((account) => <option key={account.id} value={account.id}>{t("drive.teamDrives.serviceAccountOption", { name: account.name })}</option>)}
              </optgroup>
            </> : eligible.map((member) => <option key={member.userId} value={member.userId}>{member.name || member.userId}{member.email ? ` (${member.email})` : ""}</option>)}
          </select>
          <select className="ad-input" aria-label={t("drive.teamDrives.newRole")} value={role}
            onChange={(event) => setRole(event.target.value as TeamDriveRole)}>{options}</select>
          <button className={administration ? "ad-button primary" : button} type="submit"
            disabled={busy || !validChoice}>{t("drive.teamDrives.addMember")}</button>
        </form>}
      </section>}
      {(administration || showSettings) && storageStatus && <section className="td-section" aria-label={t("drive.teamDrives.storageAndLimits")}>
        <Heading>{t("drive.teamDrives.storageAndLimits")}</Heading>
        <dl className="td-limits-grid">
          <div className="td-limit-cell">
            <dt>{t("drive.teamDrives.storageUsed")}</dt>
            <dd>
              {storageStatus.limitBytes !== null
                ? t("drive.teamDrives.storageOfLimit", {
                  used: formatStorageBytes(storageStatus.usedBytes),
                  limit: formatStorageBytes(storageStatus.limitBytes),
                })
                : t("drive.teamDrives.storageUnlimited", { used: formatStorageBytes(storageStatus.usedBytes) })}
            </dd>
          </div>
          <div className="td-limit-cell">
            <dt>{t("drive.teamDrives.itemsLimit")}</dt>
            <dd>{storageStatus.itemCount.toLocaleString()} / {storageStatus.maxItems.toLocaleString()}</dd>
          </div>
          <div className="td-limit-cell">
            <dt>{t("drive.teamDrives.depthLimit")}</dt>
            <dd>{storageStatus.currentMaxDepth} / {storageStatus.maxDepth}</dd>
          </div>
          <div className="td-limit-cell">
            <dt>{t("drive.teamDrives.membersLimit")}</dt>
            <dd>{storageStatus.memberCount} / {storageStatus.maxMembers}</dd>
          </div>
        </dl>
        {storageStatus.remediation && <p className="td-error" role="status">{storageStatus.remediation}</p>}
        {administration && <form className="ad-filters td-form" onSubmit={(event) => { event.preventDefault(); void saveStorageLimit(false); }}>
          <input className="ad-input" type="number" min="1" step="any" aria-label={t("drive.teamDrives.quotaInput")}
            placeholder={t("drive.teamDrives.quotaPlaceholder")} value={limitAmount}
            onChange={(event) => setLimitAmount(event.target.value)}/>
          <select className="ad-input" aria-label={t("drive.teamDrives.quotaUnit")} value={limitUnit}
            onChange={(event) => setLimitUnit(event.target.value as "KB" | "MB" | "GB" | "TB")}>
            <option value="KB">KB</option>
            <option value="MB">MB</option>
            <option value="GB">GB</option>
            <option value="TB">TB</option>
          </select>
          <button className="ad-button primary" type="submit" disabled={busy || !limitAmount.trim()}>{t("drive.teamDrives.saveQuota")}</button>
          {storageStatus.limitBytes !== null && <button className="ad-button" type="button" disabled={busy}
            onClick={() => void saveStorageLimit(true)}>{t("drive.teamDrives.clearQuota")}</button>}
        </form>}
      </section>}
      {(administration || showSettings) && <section className="td-section">
        {administration && <Heading>{t("drive.settings")}</Heading>}
        <div className="td-table-wrap"><table className="ad-table td-table td-settings" role="table" aria-label={t("drive.settings")}>
          <thead><tr><th scope="col">{t("drive.adminFiles.setting")}</th><th scope="col">{t("drive.teamDrives.allowed")}</th>
            <th scope="col">{t("drive.adminFiles.lock")}</th></tr></thead>
          <tbody>{teamDriveSettingKeys.map((key) => {
            const name = t(settingNames[key]);
            const lock = drive.locks[key];
            return <tr key={key}>
              <th scope="row">{name}</th>
              <td><input type="checkbox" aria-label={name} checked={drive.settings[key]} disabled={busy || !edit || Boolean(lock && !administration)}
                onChange={(event) => void changeSetting(key, event.target.checked)}/></td>
              <td>{lock && <p>{t("drive.adminFiles.lockedBy", { name: nameOf(lock.by), reason: lock.reason })}</p>}
                {administration && (lock
                  ? <button className={button} type="button" disabled={busy} aria-label={t("drive.teamDrives.unlockSetting", { setting: name })}
                    onClick={() => void changeSetting(key, drive.settings[key], null)}>{t("drive.adminFiles.unlock")}</button>
                  : <form className="ad-filters td-form" onSubmit={(event) => {
                    event.preventDefault();
                    const reason = reasons[key]?.trim();
                    if (reason) void changeSetting(key, drive.settings[key], reason);
                  }}>
                    <input className="ad-input" aria-label={t("drive.adminFiles.reasonFor", { setting: name })} placeholder={t("drive.adminFiles.reason")}
                      value={reasons[key] ?? ""} onChange={(event) => setReasons({ ...reasons, [key]: event.target.value })}/>
                    <button className={button} type="submit" disabled={busy || !reasons[key]?.trim()}
                      aria-label={t("drive.adminFiles.lockName", { setting: name })}>{t("drive.adminFiles.lock")}</button>
                  </form>)}</td>
            </tr>;
          })}</tbody>
        </table></div>
      </section>}
    </>}
  </>;
}

export default function TeamDriveDialog({ id, name, onClose }: { id: string; name: string; onClose: () => void }) {
  const t = useT();
  const [settings, setSettings] = useState(false);
  return <Dialog title={settings ? t("drive.teamDrives.driveSettings") : t("drive.teamDrives.manageNamed", { name })} className="td-dialog" onClose={onClose}>
    <button className="td-switch-page" type="button" aria-label={t(settings ? "drive.teamDrives.backToMembers" : "drive.teamDrives.driveSettings")}
      onClick={() => setSettings(current => !current)}>{settings ? <ArrowLeft size={20} className="ow-mirror"/> : <Settings size={20}/>}</button>
    <TeamDrivePanel id={id} showSettings={settings} onClose={onClose}/>
    <div className="dialog-actions"><button className="td-done" type="button" onClick={onClose}>{t("drive.teamDrives.done")}</button></div>
  </Dialog>;
}
