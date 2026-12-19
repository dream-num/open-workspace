import { useCallback, useEffect, useId, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { memberPasskeys, secondStepReset, signInRequirementKeys } from "@open-workspace/core/accounts";
import "./apps.css";

/*
 * Security › Authentication (BP18; ADP-010, ADP-011), where Google's console keeps 2-Step Verification and the
 * security-key policy: whether the organization requires the second step, from when, how long a new member has to
 * set it up, which groups require it or a security key where the organization does not, and the help an administrator
 * gives a member who lost their authenticator. The settings are the organization's and its groups', saved against the
 * version they were read at (ADM-05); a group may only make them stricter. The capabilities behind them
 * (modules/identity/server/sign-in-requirements.ts, own-accounts.ts) decide what the caller may do.
 */

interface Setting { key: string; effective: { value?: unknown; source?: string; locked?: { by: string; reason: string } }; own?: { value?: unknown; version: number } }
interface Group { id: string; name: string }
interface Member { userId: string; name: string; email?: string; state?: string; role?: string }
interface MemberPasskey { id: string; name: string; createdAt: number; lastUsedAt?: number; securityKey: boolean }

export const authenticationKeys = signInRequirementKeys;
/** Google's "New user enrollment period": none, a day, a week, two weeks, one, three and six months. */
const enrollmentChoices = [0, 1, 7, 14, 30, 90, 180];

export default function Authentication() {
  const t = useT();
  const id = useId();
  const [settings, setSettings] = useState<Record<string, Setting>>();
  const [groups, setGroups] = useState<Group[]>([]);
  const [group, setGroup] = useState("");
  const [groupSettings, setGroupSettings] = useState<Record<string, Setting>>();
  const [members, setMembers] = useState<Member[]>([]);
  const [member, setMember] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [failure, setFailure] = useState("");
  const [saved, setSaved] = useState("");
  const [busy, setBusy] = useState(false);
  const [passkeys, setPasskeys] = useState<MemberPasskey[]>();
  const [removing, setRemoving] = useState<MemberPasskey>();
  /** The administrators without a security key, asked about before the whole organization must have one. */
  const [keyless, setKeyless] = useState<string[]>();

  const read = useCallback(async (groupId?: string) => {
    const listed = await callCapability<Setting[]>("admin.setting.list", groupId ? { scope: "group", groupId } : { scope: "organization" });
    return Object.fromEntries(listed.filter((entry) => (Object.values(authenticationKeys) as string[]).includes(entry.key)).map((entry) => [entry.key, entry]));
  }, []);
  useEffect(() => {
    read().then(setSettings, (error: unknown) => setFailure(errorText(error)));
    callCapability<Group[]>("organization.group.list").then(setGroups, () => setGroups([]));
    callCapability<Member[]>("organization.member.list").then((listed) => setMembers(listed.filter((entry) => entry.state === undefined || entry.state === "active")), () => setMembers([]));
  }, [read]);
  const readPasskeys = useCallback(async (userId: string) => {
    setPasskeys(undefined);
    if (!userId) return;
    try {
      setPasskeys((await callCapability<{ passkeys: MemberPasskey[] }>(memberPasskeys.list.id, { userId })).passkeys);
    } catch (error) {
      setFailure(errorText(error));
    }
  }, []);
  useEffect(() => { void readPasskeys(member); }, [member, readPasskeys]);
  async function removePasskey(passkey: MemberPasskey) {
    setBusy(true);
    setFailure("");
    setSaved("");
    try {
      await callCapability(memberPasskeys.remove.id, { userId: member, id: passkey.id });
      setSaved(t("identity.auth.passkeyRemoved", { name: passkey.name, member: members.find((entry) => entry.userId === member)?.name ?? member }));
      setRemoving(undefined);
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
    await readPasskeys(member);
  }
  /** Before the whole organization must use security keys: whether its administrators would still get in. */
  async function requireKeys() {
    setFailure("");
    const administrators = members.filter((entry) => entry.role === "owner" || entry.role === "admin");
    const without: string[] = [];
    for (const administrator of administrators) {
      const theirs = await callCapability<{ passkeys: MemberPasskey[] }>(memberPasskeys.list.id, { userId: administrator.userId }).catch(() => undefined);
      // One who signs in with the company's service is not asked; one whose keys cannot be read is named, to be safe.
      if (!theirs?.passkeys.some((passkey) => passkey.securityKey)) without.push(administrator.name);
    }
    if (without.length) setKeyless(without);
    else await change(authenticationKeys.securityKey, "required");
  }
  useEffect(() => {
    setGroupSettings(undefined);
    if (group) read(group).then(setGroupSettings, (error: unknown) => setFailure(errorText(error)));
  }, [group, read]);

  /** Saves one value, the organization's or the chosen group's; `undefined` takes the place's own value away. */
  async function change(key: string, value: string | number | boolean | undefined, groupId?: string) {
    setFailure("");
    setSaved("");
    const place = groupId ? groupSettings : settings;
    try {
      await callCapability("admin.setting.change", { key, ...(value === undefined ? {} : { value }), expectedVersion: place?.[key]?.own?.version ?? 0, ...(groupId ? { groupId } : {}) });
      setSaved(t("identity.auth.saved"));
    } catch (error) {
      setFailure(errorText(error));
    }
    // What stands now, whether or not it was saved: someone else may have changed it meanwhile.
    if (groupId) setGroupSettings(await read(groupId).catch(() => undefined));
    else setSettings(await read().catch(() => undefined));
  }
  async function reset() {
    setBusy(true);
    setFailure("");
    setSaved("");
    try {
      const answer = await callCapability<{ reset: boolean }>(secondStepReset.id, { userId: member });
      const name = members.find((entry) => entry.userId === member)?.name ?? member;
      setSaved(t(answer.reset ? "identity.auth.resetDone" : "identity.auth.resetNone", { name }));
      setConfirming(false);
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  const valueOf = (place: Record<string, Setting> | undefined, key: string) => place?.[key]?.effective.value;
  const locked = (place: Record<string, Setting> | undefined, key: string) => {
    const lock = place?.[key]?.effective.locked;
    return lock && <p className="id-note">{t("admin.lockedBy", { layer: t(`admin.layer.${lock.by}`), reason: lock.reason })}</p>;
  };
  /** A required-or-not choice of the organization's, or of a group's, where "As the organization" takes the group's own value away. */
  const requirement = (key: string, label: string, place: Record<string, Setting> | undefined, groupId?: string) => {
    const own = place?.[key]?.own?.value;
    const value = groupId ? (own === "required" ? "required" : "inherit") : valueOf(place, key) === "required" ? "required" : "optional";
    return <>
      <label htmlFor={`${id}-${groupId ?? "org"}-${key}`}>{label}</label>
      <SelectControl id={`${id}-${groupId ?? "org"}-${key}`} className="ad-input" disabled={!place || Boolean(place[key]?.effective.locked)} value={value}
        onChange={(event) => {
          const chosenValue = event.target.value === "inherit" ? undefined : event.target.value;
          if (!groupId && key === authenticationKeys.securityKey && chosenValue === "required") void requireKeys();
          else void change(key, chosenValue, groupId);
        }}>
        {groupId && <option value="inherit">{t("identity.auth.asOrganization")}</option>}
        {!groupId && <option value="optional">{t("identity.auth.off")}</option>}
        <option value="required">{t("identity.auth.required")}</option>
      </SelectControl>
      {locked(place, key)}
    </>;
  };
  const from = valueOf(settings, authenticationKeys.from);
  const days = valueOf(settings, authenticationKeys.enrollmentDays);
  const chosenGroup = groups.find((entry) => entry.id === group);

  return <>
    <h1>{t("identity.auth.title")}</h1>
    {!failure && (!settings || (group && !groupSettings) || (member && !passkeys)) && <LoadingBar/>}
    {failure && <p className="ad-error" role="alert">{t(failure)}</p>}
    {saved && !failure && <p className="ad-message" role="status">{saved}</p>}
    <section className="ad-section id-auth-card" aria-labelledby={`${id}-two`}>
      <h2 id={`${id}-two`}>{t("identity.auth.twoStep")}</h2>
      <p className="ad-lead">{t("identity.auth.twoStepLead")}</p>
      <div className="id-form">
        {requirement(authenticationKeys.secondStep, t("identity.auth.enforcement"), settings)}
        <label htmlFor={`${id}-from`}>{t("identity.auth.from")}</label>
        <input id={`${id}-from`} className="ad-input" type="date" value={typeof from === "string" ? from : ""} disabled={!settings}
          onChange={(event) => void change(authenticationKeys.from, event.target.value || undefined)}/>
        <p className="id-note">{t("identity.auth.fromNote")}</p>
        <label htmlFor={`${id}-days`}>{t("identity.auth.enrollment")}</label>
        <SelectControl id={`${id}-days`} className="ad-input" disabled={!settings} value={typeof days === "number" ? days : 0}
          onChange={(event) => void change(authenticationKeys.enrollmentDays, Number(event.target.value))}>
          {[...new Set([...enrollmentChoices, typeof days === "number" ? days : 0])].sort((a, b) => a - b).map((count) =>
            <option key={count} value={count}>{count === 0 ? t("identity.auth.none") : t("identity.sessions.days", { count })}</option>)}
        </SelectControl>
        <p className="id-note">{t("identity.auth.enrollmentNote")}</p>
        {locked(settings, authenticationKeys.enrollmentDays)}
      </div>
    </section>
    <section className="ad-section id-auth-card" aria-labelledby={`${id}-keys`}>
      <h2 id={`${id}-keys`}>{t("identity.auth.keys")}</h2>
      <p className="ad-lead">{t("identity.auth.keysLead")}</p>
      <div className="id-form">{requirement(authenticationKeys.securityKey, t("identity.auth.keyRequired"), settings)}</div>
    </section>
    <section className="ad-section id-auth-card" aria-labelledby={`${id}-groups`}>
      <h2 id={`${id}-groups`}>{t("identity.auth.groups")}</h2>
      <p className="ad-lead">{t("identity.auth.groupsLead")}</p>
      <div className="id-form">
        <label htmlFor={`${id}-group`}>{t("identity.auth.group")}</label>
        <SelectControl id={`${id}-group`} className="ad-input" value={group} onChange={(event) => { setSaved(""); setGroup(event.target.value); }}>
          <option value="">{t("identity.auth.chooseGroup")}</option>
          {groups.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
        </SelectControl>
        {!groups.length && <p className="id-note">{t("identity.auth.noGroups")}</p>}
        {chosenGroup && groupSettings && <>
          {requirement(authenticationKeys.secondStep, t("identity.auth.groupTwoStep", { group: chosenGroup.name }), groupSettings, group)}
          {requirement(authenticationKeys.securityKey, t("identity.auth.groupKey", { group: chosenGroup.name }), groupSettings, group)}
          <label className="id-check">
            <input type="checkbox" checked={groupSettings[authenticationKeys.secondStepApplies]?.own?.value === false}
              disabled={Boolean(groupSettings[authenticationKeys.secondStepApplies]?.effective.locked)}
              onChange={(event) => void change(authenticationKeys.secondStepApplies, event.target.checked ? false : undefined, group)}/>
            <span>{t("identity.auth.exempt", { group: chosenGroup.name })}<small>{t("identity.auth.exemptNote")}</small></span>
          </label>
        </>}
      </div>
    </section>
    <section className="ad-section id-auth-card" aria-labelledby={`${id}-help`}>
      <h2 id={`${id}-help`}>{t("identity.auth.help")}</h2>
      <p className="ad-lead">{t("identity.auth.helpLead")}</p>
      <div className="id-form">
        <label htmlFor={`${id}-member`}>{t("identity.sessions.members.member")}</label>
        <SelectControl id={`${id}-member`} className="ad-input" value={member} onChange={(event) => { setSaved(""); setMember(event.target.value); }}>
          <option value="">{t("identity.sessions.members.choose")}</option>
          {members.map((entry) => <option key={entry.userId} value={entry.userId}>{entry.email ? `${entry.name} (${entry.email})` : entry.name}</option>)}
        </SelectControl>
      </div>
      <div className="ad-actions">
        <button type="button" className="ad-button" disabled={!member || busy} aria-describedby={member ? undefined : `${id}-pick`} onClick={() => setConfirming(true)}>{t("identity.auth.reset")}</button>
      </div>
      {!member && <p id={`${id}-pick`} className="id-note">{t("identity.auth.pickMember")}</p>}
      {member && passkeys && <>
        <h3>{t("identity.auth.passkeys")}</h3>
        {!passkeys.length && <p className="id-note">{t("identity.auth.noPasskeys")}</p>}
        {passkeys.length > 0 && <table className="ad-table" aria-label={t("identity.auth.passkeys")}>
          <tbody>{passkeys.map((passkey) => <tr key={passkey.id}>
            <td>{passkey.name}</td>
            <td>{t(passkey.securityKey ? "identity.auth.isKey" : "identity.auth.isPasskey")}</td>
            <td><button type="button" className="ad-button" disabled={busy} onClick={() => setRemoving(passkey)}>{t("identity.auth.removePasskey")}</button></td>
          </tr>)}</tbody>
        </table>}
      </>}
      {removing && <Dialog title={t("identity.auth.removeTitle", { name: removing.name })} className="id-dialog" onClose={() => { if (!busy) setRemoving(undefined); }}>
        <p>{t("identity.auth.removeNotice")}</p>
        <div className="ad-actions">
          <button type="button" className="ad-button" disabled={busy} onClick={() => setRemoving(undefined)}>{t("identity.sa.cancel")}</button>
          <button type="button" className="ad-button primary" disabled={busy} onClick={() => void removePasskey(removing)}>{t("identity.auth.removePasskey")}</button>
        </div>
      </Dialog>}
      {keyless && <Dialog title={t("identity.auth.keylessTitle")} className="id-dialog" onClose={() => setKeyless(undefined)}>
        <p>{t("identity.auth.keylessNotice", { names: keyless.join(", "), count: keyless.length })}</p>
        <div className="ad-actions">
          <button type="button" className="ad-button" onClick={() => setKeyless(undefined)}>{t("identity.sa.cancel")}</button>
          <button type="button" className="ad-button primary" onClick={() => { setKeyless(undefined); void change(authenticationKeys.securityKey, "required"); }}>{t("identity.auth.requireAnyway")}</button>
        </div>
      </Dialog>}
      {confirming && member && <Dialog title={t("identity.auth.resetTitle", { name: members.find((entry) => entry.userId === member)?.name ?? member })} className="id-dialog" onClose={() => { if (!busy) setConfirming(false); }}>
        <p>{t("identity.auth.resetNotice")}</p>
        <div className="ad-actions">
          <button type="button" className="ad-button" disabled={busy} onClick={() => setConfirming(false)}>{t("identity.sa.cancel")}</button>
          <button type="button" className="ad-button primary" disabled={busy} onClick={() => void reset()}>{t("identity.auth.reset")}</button>
        </div>
      </Dialog>}
    </section>
  </>;
}
