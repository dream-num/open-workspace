import { useEffect, useState } from "react";
import type { LabelDefinition } from "@open-workspace/core/document-management";
import type { SharedDriveStorageStatus } from "@open-workspace/core/drive-ai";
import type { Member } from "@open-workspace/core/organization";
import { formatStorageBytes } from "@open-workspace/core/storage-quota";
import {
  defaultTeamDriveGovernance,
  driveApproverSources,
  normalizeTeamDriveGovernance,
  teamDriveAudienceKinds,
  teamDriveDefaultAudienceRoles,
  teamDriveGovernanceOperations,
  teamDriveOperations,
  teamDriveRoles,
  teamDriveSettingKeys,
  type DriveApproverSource,
  type TeamDrive,
  type TeamDriveAudienceKind,
  type TeamDriveDefaultAudienceRole,
  type TeamDriveGovernance,
  type TeamDriveMember,
  type TeamDriveRole,
  type TeamDriveServiceAccount,
  type TeamDriveSetting,
} from "@open-workspace/core/team-drives";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { ArrowLeft, Settings, X } from "@open-workspace/client-core/ui/icons";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useT } from "@open-workspace/client-core/i18n";
import { displayNumber } from "@open-workspace/client-core/localization";
import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { errorText } from "@open-workspace/client-core/shell";
import { filesChanged } from "@open-workspace/client-core/storage";
import { UserText } from "@open-workspace/client-core/text";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import "./team-drive.css";

export type TeamDriveView = Omit<TeamDrive, "members"> & { members?: (TeamDriveMember & { inactive?: true })[]; trashedAt?: number };

interface OrgDepartment {
  id: string;
  name: string;
  displayPath?: string;
}

function readDrive(id: string, administration: boolean) {
  return administration ? callCapability<TeamDriveView>("drive.admin.drive.get", { id }) : callCapability<TeamDrive>(teamDriveOperations.get.id, { id });
}

function clampApprovals(raw: string): number {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return 1;
  return Math.min(20, Math.max(1, parsed));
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

const audienceNames: Record<TeamDriveAudienceKind, string> = {
  none: "drive.teamDrives.governance.audience.none",
  members: "drive.teamDrives.governance.audience.members",
  departments: "drive.teamDrives.governance.audience.departments",
};

const approverSourceNames: Record<DriveApproverSource, string> = {
  drive_managers: "drive.teamDrives.governance.approverSource.drive_managers",
  department_heads: "drive.teamDrives.governance.approverSource.department_heads",
  designated: "drive.teamDrives.governance.approverSource.designated",
  org_admins: "drive.teamDrives.governance.approverSource.org_admins",
};

type PanelProps = { id: string; administration?: boolean; showSettings?: boolean; onChanged?: (drive: TeamDriveView) => void; onClose?: () => void };

/** The same Drive policy and roster in the manager's dialog and in Admin. */
export function TeamDrivePanel({ id, administration = false, showSettings = false, onChanged, onClose }: PanelProps) {
  const t = useT();
  const me = useSession()?.principal?.user.id;
  const [drive, setDrive] = useState<TeamDriveView>();
  const [people, setPeople] = useState<Member[]>();
  const [serviceAccounts, setServiceAccounts] = useState<TeamDriveServiceAccount[]>();
  const [departments, setDepartments] = useState<OrgDepartment[]>([]);
  const [labels, setLabels] = useState<LabelDefinition[]>([]);
  const [governance, setGovernance] = useState<TeamDriveGovernance>(() => normalizeTeamDriveGovernance(defaultTeamDriveGovernance));
  const [pickedNames, setPickedNames] = useState<Record<string, string>>({});
  const [directoryFailure, setDirectoryFailure] = useState("");
  const [failure, setFailure] = useState<{ message: string; conflict: boolean }>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [govFeedback, setGovFeedback] = useState("");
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
    readDrive(id, administration).then((answer) => {
      if (!live) return;
      setDrive(answer);
      if (answer.governance) setGovernance(normalizeTeamDriveGovernance(answer.governance));
    }, (error: unknown) => {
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
    callCapability<{ id: string; governance: TeamDriveGovernance; settingsVersion: number }>(
      teamDriveGovernanceOperations.get.id,
      { id },
    ).then((answer) => {
      if (!live) return;
      setGovernance(normalizeTeamDriveGovernance(answer.governance));
      setDrive((current) => current
        ? {
          ...current,
          governance: answer.governance,
          settingsVersion: Math.max(current.settingsVersion, answer.settingsVersion),
        }
        : current);
    }, () => { /* Fall back to governance carried on the drive summary or defaults. */ });
    callCapability<{ departments?: OrgDepartment[] } | OrgDepartment[]>("organization.department.list", {})
      .then((res) => {
        if (!live) return;
        setDepartments(Array.isArray(res) ? res : (res?.departments ?? []));
      }, () => { if (live) setDepartments([]); });
    callCapability<LabelDefinition[]>("drive.label.definition.list", {})
      .then((defs) => {
        if (!live) return;
        setLabels((defs ?? []).filter((entry) => entry.state === "active"));
      }, () => { if (live) setLabels([]); });
    return () => { live = false; };
  }, [edit, id]);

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
    setGovFeedback("");
    setBusy(true);
    try { await work(); if (success && !administration) setFeedback(success); } catch (error) { report(error); } finally { setBusy(false); }
  }

  const reload = () => act(async () => {
    const refreshed = await readDrive(id, administration);
    accept(refreshed);
    if (edit) {
      try {
        const latest = await callCapability<{ id: string; governance: TeamDriveGovernance; settingsVersion: number }>(
          teamDriveGovernanceOperations.get.id,
          { id },
        );
        setGovernance(normalizeTeamDriveGovernance(latest.governance));
      } catch {
        if (refreshed.governance) setGovernance(normalizeTeamDriveGovernance(refreshed.governance));
      }
    }
  });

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

  async function saveGovernance(event: React.FormEvent) {
    event.preventDefault();
    if (!drive) return;
    const expectedVersion = drive.settingsVersion;
    const normalized = normalizeTeamDriveGovernance(governance);
    await act(async () => {
      const updated = await callCapability<TeamDrive>(teamDriveGovernanceOperations.update.id, {
        id,
        governance: normalized,
        expectedVersion,
      });
      let refreshed: TeamDriveView = updated;
      try {
        refreshed = await readDrive(id, administration);
      } catch {
        refreshed = updated;
      }
      const nextGovernance = normalizeTeamDriveGovernance(updated.governance ?? refreshed.governance ?? normalized);
      setGovernance(nextGovernance);
      accept({
        ...refreshed,
        governance: nextGovernance,
        settingsVersion: Math.max(refreshed.settingsVersion, updated.settingsVersion),
      });
      filesChanged();
      setGovFeedback("drive.teamDrives.governance.saved");
    });
  }

  function toggleAudienceDepartment(deptId: string, checked: boolean) {
    setGovernance((current) => ({
      ...current,
      defaultDepartmentIds: checked
        ? [...new Set([...current.defaultDepartmentIds, deptId])]
        : current.defaultDepartmentIds.filter((entry) => entry !== deptId),
    }));
  }

  function addPolicyApprover(section: "accessApproval" | "publishApproval", userId: string, displayName: string) {
    setPickedNames((prev) => ({ ...prev, [userId]: displayName }));
    setGovernance((current) => ({
      ...current,
      [section]: {
        ...current[section],
        approverUserIds: [...new Set([...current[section].approverUserIds, userId])],
      },
    }));
  }

  function removePolicyApprover(section: "accessApproval" | "publishApproval", userId: string) {
    setGovernance((current) => ({
      ...current,
      [section]: {
        ...current[section],
        approverUserIds: current[section].approverUserIds.filter((entry) => entry !== userId),
      },
    }));
  }

  const eligible = (people ?? []).filter((member) => member.state === "active" && (drive?.settings.allowGuests || member.role !== "guest")
    && !(administration && member.userId === me) && !drive?.members?.some(({ userId }) => userId === member.userId));
  const eligibleServices = (serviceAccounts ?? []).filter((account) => !drive?.members?.some(({ userId }) => userId === account.id));
  const hasCandidates = eligible.length > 0 || eligibleServices.length > 0;
  const validChoice = eligible.some(({ userId }) => userId === person) || eligibleServices.some(({ id: accountId }) => accountId === person);
  const nameOf = (userId: string) => pickedNames[userId]
    || people?.find((member) => member.userId === userId)?.name
    || drive?.members?.find((member) => member.userId === userId)?.name
    || serviceAccounts?.find((account) => account.id === userId)?.name
    || userId;
  const options = teamDriveRoles.map((entry) => <option key={entry} value={entry}>{t(roleNames[entry])}</option>);
  const audienceRoleOptions = teamDriveDefaultAudienceRoles.map((entry) => (
    <option key={entry} value={entry}>{t(roleNames[entry])}</option>
  ));
  const approverSourceOptions = driveApproverSources.map((entry) => (
    <option key={entry} value={entry}>{t(approverSourceNames[entry])}</option>
  ));

  return <>
    {!administration && feedback && <p className="td-feedback" role="status">{t(feedback)}</p>}
    {failure && <p className="td-error" role="alert">{t(failure.message)}
      {failure.conflict && <button className={button} type="button" disabled={busy} onClick={() => void reload()}>{t("drive.teamDrives.reload")}</button>}
    </p>}
    {!failure && !drive && <LoadingBar label={t("drive.teamDrives.loading")}/>}
    {drive && <>
      {(administration || !showSettings) && <section className="td-section">
        {administration && <Heading>{t("drive.teamDrives.members")}</Heading>}
        {drive.members?.length && !administration ? <ul className="td-roster" aria-label={t("drive.teamDrives.members")}>
          {drive.members.map(member => {
            const person = edit ? people?.find(entry => entry.userId === member.userId) : undefined;
            const name = member.name || person?.name || member.userId;
            return <li key={member.userId}>
              {member.kind === "service" ? <>
                <span className="td-avatar td-avatar-service" aria-hidden>{Array.from(name)[0]}</span>
                <span className="td-person">
                  <span>{name}</span>
                  <small><span className="td-badge">{t("drive.teamDrives.serviceAccount")}</span></small>
                </span>
              </> : <span className="td-person td-person-member">
                <PersonChip id={member.userId} name={name} size={24}/>
                {person?.email && <small>{person.email}</small>}
              </span>}
              {edit ? <SelectControl className="td-role" aria-label={t("drive.teamDrives.roleFor", { name })}
                value={member.role} disabled={busy} onChange={event => event.target.value === "remove"
                  ? void removeMember(member.userId) : void changeMember(member.userId, event.target.value as TeamDriveRole, false)}>
                {options}<option value="remove">{t("drive.teamDrives.removeAccess")}</option>
              </SelectControl> : <span className="td-role-read">{t(roleNames[member.role])}</span>}
            </li>;
          })}
        </ul> : drive.members?.length ? <div className="td-table-wrap">
          <table className="ad-table td-table" aria-label={t("drive.teamDrives.members")}>
            <thead><tr><th scope="col">{t("drive.adminFiles.who")}</th><th scope="col">{t("drive.adminFiles.role")}</th>
              {edit && <th scope="col">{t("drive.adminFiles.actions")}</th>}</tr></thead>
            <tbody>{drive.members.map((member) => {
              const name = member.name || nameOf(member.userId);
              return <tr key={member.userId}>
                <td>
                  {member.kind === "service"
                    ? <>{name}<div className="ad-hint"><span className="td-badge">{t("drive.teamDrives.serviceAccount")}</span></div></>
                    : <PersonChip id={member.userId} name={name} size={24}/>}
                  {member.inactive && <div className="ad-hint">{t("drive.teamDrives.memberInactive")}</div>}
                </td>
                <td>{edit && !(administration && me === member.userId)
                  ? <SelectControl className="ad-input" aria-label={t("drive.teamDrives.roleFor", { name })} value={member.role} disabled={busy || member.inactive}
                    onChange={(event) => void changeMember(member.userId, event.target.value as TeamDriveRole, false)}>{options}</SelectControl>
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
          <SelectControl className="ad-input" aria-label={t("drive.teamDrives.choosePerson")} value={person} onChange={(event) => setPerson(event.target.value)}>
            <option value="">{t("drive.teamDrives.choosePerson")}</option>
            {eligibleServices.length > 0 ? <>
              {eligible.length > 0 && <optgroup label={t("drive.teamDrives.people")}>
                {eligible.map((member) => <option key={member.userId} value={member.userId}>{member.name || member.userId}{member.email ? ` (${member.email})` : ""}</option>)}
              </optgroup>}
              <optgroup label={t("drive.teamDrives.serviceAccounts")}>
                {eligibleServices.map((account) => <option key={account.id} value={account.id}>{t("drive.teamDrives.serviceAccountOption", { name: account.name })}</option>)}
              </optgroup>
            </> : eligible.map((member) => <option key={member.userId} value={member.userId}>{member.name || member.userId}{member.email ? ` (${member.email})` : ""}</option>)}
          </SelectControl>
          <SelectControl className="ad-input" aria-label={t("drive.teamDrives.newRole")} value={role}
            onChange={(event) => setRole(event.target.value as TeamDriveRole)}>{options}</SelectControl>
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
            <dd>{displayNumber(storageStatus.itemCount)} / {displayNumber(storageStatus.maxItems)}</dd>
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
          <SelectControl className="ad-input" aria-label={t("drive.teamDrives.quotaUnit")} value={limitUnit}
            onChange={(event) => setLimitUnit(event.target.value as "KB" | "MB" | "GB" | "TB")}>
            <option value="KB">KB</option>
            <option value="MB">MB</option>
            <option value="GB">GB</option>
            <option value="TB">TB</option>
          </SelectControl>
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
      {(administration || showSettings) && edit && <section className="td-section td-gov" aria-label={t("drive.teamDrives.governance.title")}>
        <Heading>{t("drive.teamDrives.governance.title")}</Heading>
        <form className="td-gov-form" onSubmit={(event) => void saveGovernance(event)}>
          <div className="td-gov-grid">
            <label className="td-gov-field">
              <span>{t("drive.teamDrives.governance.ownerDepartment")}</span>
              <SelectControl
                className={administration ? "ad-input" : "td-gov-input"}
                aria-label={t("drive.teamDrives.governance.ownerDepartment")}
                value={governance.ownerDepartmentId ?? ""}
                disabled={busy}
                onChange={(event) => setGovernance((current) => ({ ...current, ownerDepartmentId: event.target.value || null }))}
              >
                <option value="">{t("drive.teamDrives.governance.ownerDeptNone")}</option>
                {departments.map((dept) => (
                  <option key={dept.id} value={dept.id}>{dept.displayPath || dept.name}</option>
                ))}
              </SelectControl>
            </label>

            <label className="td-gov-field">
              <span>{t("drive.teamDrives.governance.defaultAudience")}</span>
              <SelectControl
                className={administration ? "ad-input" : "td-gov-input"}
                aria-label={t("drive.teamDrives.governance.defaultAudience")}
                value={governance.defaultAudience}
                disabled={busy}
                onChange={(event) => setGovernance((current) => ({
                  ...current,
                  defaultAudience: event.target.value as TeamDriveAudienceKind,
                }))}
              >
                {teamDriveAudienceKinds.map((kind) => (
                  <option key={kind} value={kind}>{t(audienceNames[kind])}</option>
                ))}
              </SelectControl>
            </label>
          </div>

          {governance.defaultAudience === "departments" && (
            <fieldset className="td-gov-fieldset">
              <legend>{t("drive.teamDrives.governance.selectDepartments")}</legend>
              {departments.length === 0 ? (
                <p className="td-gov-hint">{t("drive.teamDrives.governance.noDepartments")}</p>
              ) : (
                <div className="td-gov-dept-list">
                  {departments.map((dept) => (
                    <label key={dept.id} className="td-gov-check">
                      <input
                        type="checkbox"
                        checked={governance.defaultDepartmentIds.includes(dept.id)}
                        disabled={busy}
                        onChange={(event) => toggleAudienceDepartment(dept.id, event.target.checked)}
                      />
                      <span><UserText>{dept.displayPath || dept.name}</UserText></span>
                    </label>
                  ))}
                </div>
              )}
            </fieldset>
          )}

          {(governance.defaultAudience === "members" || governance.defaultAudience === "departments") && (
            <label className="td-gov-field">
              <span>{t("drive.teamDrives.governance.defaultRole")}</span>
              <SelectControl
                className={administration ? "ad-input" : "td-gov-input"}
                aria-label={t("drive.teamDrives.governance.defaultRole")}
                value={governance.defaultAudienceRole}
                disabled={busy}
                onChange={(event) => setGovernance((current) => ({
                  ...current,
                  defaultAudienceRole: event.target.value as TeamDriveDefaultAudienceRole,
                }))}
              >
                {audienceRoleOptions}
              </SelectControl>
            </label>
          )}

          <fieldset className="td-gov-fieldset">
            <legend>{t("drive.teamDrives.governance.accessHeading")}</legend>
            <div className="td-gov-grid">
              <label className="td-gov-field">
                <span>{t("drive.teamDrives.governance.approverSource")}</span>
                <SelectControl
                  className={administration ? "ad-input" : "td-gov-input"}
                  aria-label={t("drive.teamDrives.governance.approverSource")}
                  value={governance.accessApproval.approverSource}
                  disabled={busy}
                  onChange={(event) => setGovernance((current) => ({
                    ...current,
                    accessApproval: {
                      ...current.accessApproval,
                      approverSource: event.target.value as DriveApproverSource,
                    },
                  }))}
                >
                  {approverSourceOptions}
                </SelectControl>
              </label>

              <label className="td-gov-field">
                <span>{t("drive.teamDrives.governance.requiredApprovals")}</span>
                <input
                  className={administration ? "ad-input" : "td-gov-input"}
                  type="number"
                  min={1}
                  max={20}
                  step={1}
                  aria-label={t("drive.teamDrives.governance.requiredApprovals")}
                  value={governance.accessApproval.requiredApprovals}
                  disabled={busy}
                  onChange={(event) => setGovernance((current) => ({
                    ...current,
                    accessApproval: {
                      ...current.accessApproval,
                      requiredApprovals: clampApprovals(event.target.value),
                    },
                  }))}
                />
              </label>
            </div>
            <p className="td-gov-hint">
              {t("drive.teamDrives.governance.accessQuorumHint", { count: governance.accessApproval.requiredApprovals })}
            </p>

            {governance.accessApproval.approverSource === "department_heads" && departments.length > 0 && (
              <label className="td-gov-field">
                <span>{t("drive.teamDrives.governance.approverDepartment")}</span>
                <SelectControl
                  className={administration ? "ad-input" : "td-gov-input"}
                  aria-label={t("drive.teamDrives.governance.approverDepartment")}
                  value={governance.accessApproval.departmentId ?? ""}
                  disabled={busy}
                  onChange={(event) => setGovernance((current) => ({
                    ...current,
                    accessApproval: {
                      ...current.accessApproval,
                      departmentId: event.target.value || null,
                    },
                  }))}
                >
                  <option value="">{t("drive.teamDrives.governance.useOwnerDepartment")}</option>
                  {departments.map((dept) => (
                    <option key={dept.id} value={dept.id}>{dept.displayPath || dept.name}</option>
                  ))}
                </SelectControl>
              </label>
            )}

            {governance.accessApproval.approverSource === "designated" && (
              <div className="td-gov-designated">
                <PeoplePicker
                  kinds={["person"]}
                  label={t("drive.teamDrives.governance.designatedApprovers")}
                  placeholder={t("drive.teamDrives.governance.addApproverPlaceholder")}
                  exclude={governance.accessApproval.approverUserIds}
                  disabled={busy}
                  onPick={(entry) => addPolicyApprover("accessApproval", entry.id, entry.name)}
                />
                {governance.accessApproval.approverUserIds.length > 0 && (
                  <div className="td-gov-approvers">
                    {governance.accessApproval.approverUserIds.map((userId) => {
                      const displayName = nameOf(userId);
                      return (
                        <span key={userId} className="td-gov-approver-pill">
                          <PersonChip id={userId} name={displayName} size={20}/>
                          <button
                            type="button"
                            className="td-gov-pill-remove"
                            disabled={busy}
                            aria-label={t("drive.teamDrives.governance.removeApprover", { name: displayName })}
                            onClick={() => removePolicyApprover("accessApproval", userId)}
                          >
                            <X size={14}/>
                          </button>
                        </span>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            <label className="td-gov-check">
              <input
                type="checkbox"
                checked={governance.accessApproval.allowCrossDepartmentRequests}
                disabled={busy}
                onChange={(event) => setGovernance((current) => ({
                  ...current,
                  accessApproval: {
                    ...current.accessApproval,
                    allowCrossDepartmentRequests: event.target.checked,
                  },
                }))}
              />
              <span>{t("drive.teamDrives.governance.allowCrossDepartment")}</span>
            </label>

            <label className="td-gov-check">
              <input
                type="checkbox"
                checked={governance.accessApproval.allowCrossOrganizationRequests}
                disabled={busy}
                onChange={(event) => setGovernance((current) => ({
                  ...current,
                  accessApproval: {
                    ...current.accessApproval,
                    allowCrossOrganizationRequests: event.target.checked,
                  },
                }))}
              />
              <span>{t("drive.teamDrives.governance.allowCrossOrganization")}</span>
            </label>
            <p className="td-gov-hint">{t("drive.teamDrives.governance.crossOrgGuestsHint")}</p>
          </fieldset>

          <fieldset className="td-gov-fieldset">
            <legend>{t("drive.teamDrives.governance.publishHeading")}</legend>
            <label className="td-gov-check">
              <input
                type="checkbox"
                checked={governance.publishApproval.enabled}
                disabled={busy}
                onChange={(event) => setGovernance((current) => ({
                  ...current,
                  publishApproval: {
                    ...current.publishApproval,
                    enabled: event.target.checked,
                  },
                }))}
              />
              <span>{t("drive.teamDrives.governance.publishEnabled")}</span>
            </label>

            {governance.publishApproval.enabled && <>
              <div className="td-gov-grid">
                <label className="td-gov-field">
                  <span>{t("drive.teamDrives.governance.publishApproverSource")}</span>
                  <SelectControl
                    className={administration ? "ad-input" : "td-gov-input"}
                    aria-label={t("drive.teamDrives.governance.publishApproverSource")}
                    value={governance.publishApproval.approverSource}
                    disabled={busy}
                    onChange={(event) => setGovernance((current) => ({
                      ...current,
                      publishApproval: {
                        ...current.publishApproval,
                        approverSource: event.target.value as DriveApproverSource,
                      },
                    }))}
                  >
                    {approverSourceOptions}
                  </SelectControl>
                </label>

                <label className="td-gov-field">
                  <span>{t("drive.teamDrives.governance.publishRequiredApprovals")}</span>
                  <input
                    className={administration ? "ad-input" : "td-gov-input"}
                    type="number"
                    min={1}
                    max={20}
                    step={1}
                    aria-label={t("drive.teamDrives.governance.publishRequiredApprovals")}
                    value={governance.publishApproval.requiredApprovals}
                    disabled={busy}
                    onChange={(event) => setGovernance((current) => ({
                      ...current,
                      publishApproval: {
                        ...current.publishApproval,
                        requiredApprovals: clampApprovals(event.target.value),
                      },
                    }))}
                  />
                </label>
              </div>
              <p className="td-gov-hint">
                {t("drive.teamDrives.governance.publishQuorumHint", { count: governance.publishApproval.requiredApprovals })}
              </p>

              {governance.publishApproval.approverSource === "department_heads" && departments.length > 0 && (
                <label className="td-gov-field">
                  <span>{t("drive.teamDrives.governance.approverDepartment")}</span>
                  <SelectControl
                    className={administration ? "ad-input" : "td-gov-input"}
                    aria-label={t("drive.teamDrives.governance.approverDepartment")}
                    value={governance.publishApproval.departmentId ?? ""}
                    disabled={busy}
                    onChange={(event) => setGovernance((current) => ({
                      ...current,
                      publishApproval: {
                        ...current.publishApproval,
                        departmentId: event.target.value || null,
                      },
                    }))}
                  >
                    <option value="">{t("drive.teamDrives.governance.useOwnerDepartment")}</option>
                    {departments.map((dept) => (
                      <option key={dept.id} value={dept.id}>{dept.displayPath || dept.name}</option>
                    ))}
                  </SelectControl>
                </label>
              )}

              {governance.publishApproval.approverSource === "designated" && (
                <div className="td-gov-designated">
                  <PeoplePicker
                    kinds={["person"]}
                    label={t("drive.teamDrives.governance.designatedApprovers")}
                    placeholder={t("drive.teamDrives.governance.addApproverPlaceholder")}
                    exclude={governance.publishApproval.approverUserIds}
                    disabled={busy}
                    onPick={(entry) => addPolicyApprover("publishApproval", entry.id, entry.name)}
                  />
                  {governance.publishApproval.approverUserIds.length > 0 && (
                    <div className="td-gov-approvers">
                      {governance.publishApproval.approverUserIds.map((userId) => {
                        const displayName = nameOf(userId);
                        return (
                          <span key={userId} className="td-gov-approver-pill">
                            <PersonChip id={userId} name={displayName} size={20}/>
                            <button
                              type="button"
                              className="td-gov-pill-remove"
                              disabled={busy}
                              aria-label={t("drive.teamDrives.governance.removeApprover", { name: displayName })}
                              onClick={() => removePolicyApprover("publishApproval", userId)}
                            >
                              <X size={14}/>
                            </button>
                          </span>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              <label className="td-gov-field">
                <span>{t("drive.teamDrives.governance.defaultLabel")}</span>
                <SelectControl
                  className={administration ? "ad-input" : "td-gov-input"}
                  aria-label={t("drive.teamDrives.governance.defaultLabel")}
                  value={governance.publishApproval.defaultLabelId ?? ""}
                  disabled={busy}
                  onChange={(event) => setGovernance((current) => ({
                    ...current,
                    publishApproval: {
                      ...current.publishApproval,
                      defaultLabelId: event.target.value || null,
                    },
                  }))}
                >
                  <option value="">{t("drive.teamDrives.governance.defaultLabelNone")}</option>
                  {labels.map((labelDef) => (
                    <option key={labelDef.id} value={labelDef.id}>{labelDef.name}</option>
                  ))}
                </SelectControl>
              </label>

              <label className="td-gov-check">
                <input
                  type="checkbox"
                  checked={governance.publishApproval.lockOnPublish}
                  disabled={busy}
                  onChange={(event) => setGovernance((current) => ({
                    ...current,
                    publishApproval: {
                      ...current.publishApproval,
                      lockOnPublish: event.target.checked,
                    },
                  }))}
                />
                <span>{t("drive.teamDrives.governance.lockOnPublish")}</span>
              </label>
            </>}
          </fieldset>

          <div className="td-gov-actions">
            <button className={administration ? "ad-button primary" : "td-done"} type="submit" disabled={busy}>
              {t("drive.teamDrives.governance.save")}
            </button>
            {govFeedback && <p className="td-feedback" role="status">{t(govFeedback)}</p>}
          </div>
        </form>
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
