import { useCallback, useEffect, useId, useState } from "react";
import { useAdminGrants } from "@open-workspace/client-core/admin";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { displayFormats } from "@open-workspace/client-core/localization";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { appSessionChoices, appSessionScopes, sessionCapabilities as ops, sessionSettingKeys as keys, webSessionChoices, type MemberSession } from "@open-workspace/core/session-control";
import "./apps.css";

/*
 * Security › Session control (BP18; ADP-001 to ADP-003), where Google's console has "Google session control" and
 * "Google Cloud session control" under Access and data control: how long a web session lasts, how often the apps and
 * programs people connected sign in again, and where a member is signed in to this organization, with signing them out
 * of one browser or of the organization. The settings are the organization's, saved against the version they were read at (ADM-05); the
 * capabilities behind the list (modules/identity/server/session-control.ts) decide what the caller may do.
 */

/** A setting as admin.setting.list answers it. */
interface Setting { key: string; minimum?: number; maximum?: number; effective: { value?: unknown; locked?: { by: string; reason: string } }; own?: { version: number } }
interface Member { userId: string; name: string; email?: string; state?: string }

type Translate = (id: string, params?: Record<string, string | number>) => string;
/** A length in hours as the console says it: whole days from a day on. */
const lengthText = (hours: number, t: Translate) => hours >= 24 && hours % 24 === 0 ? t("identity.sessions.days", { count: hours / 24 }) : t("identity.sessions.hours", { count: hours });

export default function SessionControl() {
  const t = useT();
  const locale = useLocale();
  const id = useId();
  const assigned = Boolean(useAdminGrants());
  const when = (time: number) => displayFormats()?.dateTime(time, { dateStyle: "medium", timeStyle: "short" })
    ?? new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(time);
  const [settings, setSettings] = useState<Record<string, Setting>>();
  const [failure, setFailure] = useState("");
  const [saved, setSaved] = useState("");
  const [members, setMembers] = useState<Member[]>();
  const [member, setMember] = useState("");
  const [sessions, setSessions] = useState<{ sessions: MemberSession[]; apps: number }>();
  const [listFailure, setListFailure] = useState("");
  const [ended, setEnded] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const loadSettings = useCallback(async () => {
    const listed = await callCapability<Setting[]>("admin.setting.list", { scope: "organization" });
    setSettings(Object.fromEntries(listed.filter((entry) => (Object.values(keys) as string[]).includes(entry.key)).map((entry) => [entry.key, entry])));
  }, []);
  useEffect(() => {
    loadSettings().catch((error: unknown) => {
      // A role such as Help desk ends sessions and does not set how long they last.
      if (!(assigned && error instanceof CapabilityRefusal && error.code === "forbidden")) setFailure(errorText(error));
    });
    callCapability<Member[]>("organization.member.list").then((listed) => setMembers(listed.filter((entry) => entry.state === undefined || entry.state === "active")), () => setMembers([]));
  }, [loadSettings, assigned]);

  async function change(key: string, value: number | boolean | string) {
    setFailure("");
    setSaved("");
    const expectedVersion = settings?.[key]?.own?.version ?? 0;
    // The control shows the choice at once; what stands is read again once it is saved, or refused.
    setSettings((current) => current?.[key] ? { ...current, [key]: { ...current[key], effective: { ...current[key].effective, value } } } : current);
    try {
      await callCapability("admin.setting.change", { key, value, expectedVersion });
      await loadSettings();
      setSaved(t("identity.sessions.saved"));
    } catch (error) {
      setFailure(errorText(error));
      // Someone else may have changed it meanwhile: show what stands.
      await loadSettings().catch(() => undefined);
    }
  }

  const loadSessions = useCallback(async (user: string) => {
    setListFailure("");
    setSessions(undefined);
    if (!user) return;
    try {
      setSessions(await callCapability<{ sessions: MemberSession[]; apps: number }>(ops.list.id, { user }));
    } catch (error) { setListFailure(errorText(error)); }
  }, []);
  useEffect(() => void loadSessions(member), [member, loadSessions]);

  const chosen = members?.find((entry) => entry.userId === member);
  const deviceOf = (session: MemberSession) => session.browser && session.system ? t("identity.sessions.deviceOn", { browser: session.browser, system: session.system })
    : session.device ?? t("identity.sessions.deviceUnknown");
  async function end(input: { session: string } | { all: true }) {
    setBusy(true);
    setListFailure("");
    setEnded("");
    try {
      const result = await callCapability<{ sessions: number; apps: number }>(ops.end.id, { user: member, ...input });
      setEnded("all" in input ? t("identity.sessions.endedAll", { name: chosen?.name ?? member, sessions: result.sessions, apps: result.apps }) : t("identity.sessions.endedOne", { name: chosen?.name ?? member }));
      setConfirming(false);
      await loadSessions(member);
    } catch (error) {
      setListFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  /** A length chosen from Google's list; a value set elsewhere that is not on it is shown as it stands. */
  const lengthField = (key: string, choices: readonly number[], label: string) => {
    const setting = settings?.[key];
    const value = typeof setting?.effective.value === "number" ? setting.effective.value : undefined;
    const offered = value === undefined || choices.includes(value) ? choices : [...choices, value].sort((left, right) => left - right);
    return <SelectControl id={`${id}-${key}`} className="ad-input" aria-label={label} disabled={!setting || Boolean(lockedAbove(key))} value={value ?? ""}
      onChange={(event) => void change(key, Number(event.target.value))}>
      {offered.map((hours) => <option key={hours} value={hours}>{lengthText(hours, t)}</option>)}
    </SelectControl>;
  };
  const exempt = settings?.[keys.trustedExempt];
  const scope = settings?.[keys.appScope];
  /** Why a setting cannot be changed here, where a higher place locked it. The organization's own lock binds the places below it, not itself. */
  const lockedAbove = (key: string) => {
    const lock = settings?.[key]?.effective.locked;
    return lock && lock.by !== "organization" ? lock : undefined;
  };
  const locked = (key: string) => {
    const lock = settings?.[key]?.effective.locked;
    return lock && <p className="id-note">{t("admin.lockedBy", { layer: t(`admin.layer.${lock.by}`), reason: lock.reason })}</p>;
  };
  const nothingToEnd = Boolean(sessions) && !sessions!.sessions.length && !sessions!.apps;

  return <>
    <h1>{t("identity.sessions.title")}</h1>
    {!failure && ((!assigned && !settings) || !members) && <LoadingBar/>}
    {failure && <p className="ad-error" role="alert">{t(failure)}</p>}
    {saved && !failure && <p className="ad-message" role="status">{saved}</p>}
    {(settings || !assigned) && <><section className="ad-section" aria-labelledby={`${id}-web`}>
      <h2 id={`${id}-web`}>{t("identity.sessions.web.title")}</h2>
      <p className="ad-lead">{t("identity.sessions.web.lead")}</p>
      <div className="id-form">
        <label htmlFor={`${id}-${keys.web}`}>{t("identity.sessions.web.label")}</label>
        {lengthField(keys.web, webSessionChoices, t("identity.sessions.web.label"))}
        {locked(keys.web)}
      </div>
    </section>
    <section className="ad-section" aria-labelledby={`${id}-apps`}>
      <h2 id={`${id}-apps`}>{t("identity.sessions.apps.title")}</h2>
      <p className="ad-lead">{t("identity.sessions.apps.lead")}</p>
      <div className="id-form">
        <label htmlFor={`${id}-${keys.appScope}`}>{t("identity.sessions.apps.scope")}</label>
        <SelectControl id={`${id}-${keys.appScope}`} className="ad-input" disabled={!scope || Boolean(lockedAbove(keys.appScope))}
          value={typeof scope?.effective.value === "string" ? scope.effective.value : "administration"} onChange={(event) => void change(keys.appScope, event.target.value)}>
          {appSessionScopes.map((option) => <option key={option} value={option}>{t(`identity.sessions.apps.scope.${option}`)}</option>)}
        </SelectControl>
        {locked(keys.appScope)}
        <p className="id-note">{t("identity.sessions.apps.scopeNote")}</p>
        <label htmlFor={`${id}-${keys.apps}`}>{t("identity.sessions.apps.label")}</label>
        {lengthField(keys.apps, appSessionChoices, t("identity.sessions.apps.label"))}
        {locked(keys.apps)}
        <label className="id-check">
          <input type="checkbox" disabled={!exempt || Boolean(lockedAbove(keys.trustedExempt))} checked={exempt?.effective.value === true}
            onChange={(event) => void change(keys.trustedExempt, event.target.checked)}/>
          <span>{t("identity.sessions.apps.exempt")}<small>{t("identity.sessions.apps.exemptNote")}</small></span>
        </label>
        {locked(keys.trustedExempt)}
      </div>
    </section></>}
    <section className="ad-section" aria-labelledby={`${id}-members`}>
      <h2 id={`${id}-members`}>{t("identity.sessions.members.title")}</h2>
      <p className="ad-lead">{t("identity.sessions.members.lead")}</p>
      <div className="id-form">
        <label htmlFor={`${id}-member`}>{t("identity.sessions.members.member")}</label>
        <SelectControl id={`${id}-member`} className="ad-input" value={member} disabled={!members} onChange={(event) => { setEnded(""); setMember(event.target.value); }}>
          <option value="">{t("identity.sessions.members.choose")}</option>
          {members?.map((entry) => <option key={entry.userId} value={entry.userId}>{entry.email ? `${entry.name} (${entry.email})` : entry.name}</option>)}
        </SelectControl>
      </div>
      {listFailure && <p className="ad-error" role="alert">{t(listFailure)}</p>}
      {ended && !listFailure && <p className="ad-message" role="status">{ended}</p>}
      {chosen && !sessions && !listFailure && <LoadingBar/>}
      {chosen && sessions && <>
        {!sessions.sessions.length && <p className="ad-message">{t("identity.sessions.members.none", { name: chosen.name })}</p>}
        {sessions.sessions.length > 0 && <div className="id-scroll"><table className="ad-table" aria-label={t("identity.sessions.members.tableOf", { name: chosen.name })}>
          <thead><tr>
            <th>{t("identity.sessions.members.device")}</th><th>{t("identity.sessions.members.signedIn")}</th><th>{t("identity.sessions.members.lastUsed")}</th>
            <th>{t("identity.sessions.members.ends")}</th><th>{t("identity.sa.actions")}</th>
          </tr></thead>
          <tbody>{sessions.sessions.map((session) => <tr key={session.id}>
            <td><strong>{deviceOf(session)}</strong></td>
            <td>{when(session.signedInAt)}</td>
            <td>{session.lastUsedAt === undefined ? t("identity.sa.never") : when(session.lastUsedAt)}</td>
            <td>{when(session.endsAt)}</td>
            <td><button type="button" className="ad-button" disabled={busy} aria-label={t("identity.sessions.members.signOutOf", { name: chosen.name, device: deviceOf(session) })}
              onClick={() => void end({ session: session.id })}>{t("identity.sessions.members.signOut")}</button></td>
          </tr>)}</tbody>
        </table></div>}
        <p className="id-note">{t("identity.sessions.members.apps", { count: sessions.apps })}</p>
        <div className="ad-actions">
          <button type="button" className="ad-button" disabled={busy || nothingToEnd} aria-describedby={nothingToEnd ? `${id}-nothing` : undefined} onClick={() => setConfirming(true)}>{t("identity.sessions.members.signOutAll")}</button>
        </div>
        {nothingToEnd && <p id={`${id}-nothing`} className="id-note">{t("identity.sessions.members.nothingToEnd", { name: chosen.name })}</p>}
      </>}
      {confirming && chosen && <Dialog title={t("identity.sessions.members.allTitle", { name: chosen.name })} className="id-dialog" onClose={() => { if (!busy) setConfirming(false); }}>
        <p>{t("identity.sessions.members.allNotice", { name: chosen.name })}</p>
        <div className="ad-actions">
          <button type="button" className="ad-button" disabled={busy} onClick={() => setConfirming(false)}>{t("identity.sa.cancel")}</button>
          <button type="button" className="ad-button primary" disabled={busy} onClick={() => void end({ all: true })}>{t("identity.sessions.members.signOutAll")}</button>
        </div>
      </Dialog>}
    </section>
  </>;
}
