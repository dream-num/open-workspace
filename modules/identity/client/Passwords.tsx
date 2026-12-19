import { useCallback, useEffect, useId, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { displayFormats } from "@open-workspace/client-core/localization";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { passwordPolicyKeys, passwordReport, type PasswordPolicy, type PasswordReportRow } from "@open-workspace/core/accounts";
import "./apps.css";

/*
 * Security › Password management (BP18; ADP-020, ADP-021), after Google's Password management and its Accounts report:
 * the organization's least and greatest password length, whether strong passwords are enforced, whether a password
 * used before may be chosen again and how many are remembered, after
 * how many days one expires, and whether the policy is enforced at the next sign-in; and, under them, each member who
 * signs in with a workspace password against that policy. The report never shows a password, a hash or a code.
 */

interface Setting { key: string; minimum?: number; maximum?: number; effective: { value?: unknown; locked?: { by: string; reason: string } }; own?: { version: number } }

export const passwordKeys = passwordPolicyKeys;
/** Google's choices of expiry: never, or after 30, 60, 90, 180 or 365 days. */
const expiryChoices = [0, 30, 60, 90, 180, 365];
/** How many passwords are remembered: the current one alone, and up to Microsoft's default of 24. */
const historyChoices = [1, 3, 5, 10, 24];

export default function Passwords() {
  const t = useT();
  const locale = useLocale();
  const id = useId();
  const when = (time: number) => displayFormats()?.dateTime(time, { dateStyle: "medium" }) ?? new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(time);
  const [settings, setSettings] = useState<Record<string, Setting>>();
  const [report, setReport] = useState<{ policy: PasswordPolicy; accounts: PasswordReportRow[] }>();
  const [lengths, setLengths] = useState({ min: "", max: "" });
  const [failure, setFailure] = useState("");
  const [saved, setSaved] = useState("");

  const load = useCallback(async () => {
    const listed = await callCapability<Setting[]>("admin.setting.list", { scope: "organization" });
    const found = Object.fromEntries(listed.filter((entry) => (Object.values(passwordKeys) as string[]).includes(entry.key)).map((entry) => [entry.key, entry]));
    setSettings(found);
    setLengths({ min: String(found[passwordKeys.minLength]?.effective.value ?? ""), max: String(found[passwordKeys.maxLength]?.effective.value ?? "") });
    setReport(await callCapability(passwordReport.id, {}));
  }, []);
  useEffect(() => { load().catch((error: unknown) => setFailure(errorText(error))); }, [load]);

  async function change(key: string, value: number | boolean) {
    setFailure("");
    setSaved("");
    // Shown at once, as a checkbox is expected to; what the server keeps is read back below either way.
    setSettings((place) => place?.[key] ? { ...place, [key]: { ...place[key], effective: { ...place[key].effective, value } } } : place);
    try {
      await callCapability("admin.setting.change", { key, value, expectedVersion: settings?.[key]?.own?.version ?? 0 });
      setSaved(t("identity.passwords.saved"));
    } catch (error) {
      setFailure(errorText(error));
    }
    await load().catch(() => undefined);
  }
  /** Only a lock from above disables a setting here: the organization's own lock binds the places below it. */
  const lockedAbove = (key: string) => {
    const lock = settings?.[key]?.effective.locked;
    return lock && lock.by !== "organization" ? lock : undefined;
  };
  const lockNote = (key: string) => {
    const lock = settings?.[key]?.effective.locked;
    return lock && <p className="id-note">{t("admin.lockedBy", { layer: t(`admin.layer.${lock.by}`), reason: lock.reason })}</p>;
  };
  const expiry = settings?.[passwordKeys.expiryDays]?.effective.value;
  const history = settings?.[passwordKeys.history]?.effective.value;
  const lengthText = (row: PasswordReportRow) => !row.password ? t("identity.passwords.noPassword") : t(`identity.passwords.length.${row.length ?? "unknown"}`);

  return <>
    <h1>{t("identity.passwords.title")}</h1>
    {!settings && !failure && <LoadingBar/>}
    {failure && <p className="ad-error" role="alert">{t(failure)}</p>}
    {saved && !failure && <p className="ad-message" role="status">{saved}</p>}
    <section className="ad-section" aria-labelledby={`${id}-policy`}>
      <h2 id={`${id}-policy`}>{t("identity.passwords.policy")}</h2>
      <p className="ad-lead">{t("identity.passwords.policyLead")}</p>
      <form className="id-form" onSubmit={(event) => {
        event.preventDefault();
        void (async () => {
          if (Number(lengths.min) !== settings?.[passwordKeys.minLength]?.effective.value) await change(passwordKeys.minLength, Number(lengths.min));
          if (Number(lengths.max) !== settings?.[passwordKeys.maxLength]?.effective.value) await change(passwordKeys.maxLength, Number(lengths.max));
        })();
      }}>
        <div className="id-field-pair">
          <div>
            <label htmlFor={`${id}-min`}>{t("identity.passwords.minLength")}</label>
            <input id={`${id}-min`} type="number" min={settings?.[passwordKeys.minLength]?.minimum} max={settings?.[passwordKeys.minLength]?.maximum} value={lengths.min}
              disabled={!settings || Boolean(lockedAbove(passwordKeys.minLength))} onChange={(event) => setLengths({ ...lengths, min: event.target.value })}/>
            {lockNote(passwordKeys.minLength)}
          </div>
          <div>
            <label htmlFor={`${id}-max`}>{t("identity.passwords.maxLength")}</label>
            <input id={`${id}-max`} type="number" min={settings?.[passwordKeys.maxLength]?.minimum} max={settings?.[passwordKeys.maxLength]?.maximum} value={lengths.max}
              disabled={!settings || Boolean(lockedAbove(passwordKeys.maxLength))} onChange={(event) => setLengths({ ...lengths, max: event.target.value })}/>
            {lockNote(passwordKeys.maxLength)}
          </div>
        </div>
        <p className="id-note">{t("identity.passwords.lengthNote")}</p>
        <div className="ad-actions"><button type="submit" className="ad-button" disabled={!settings}>{t("identity.passwords.saveLengths")}</button></div>
        <label className="id-check">
          <input type="checkbox" disabled={!settings || Boolean(lockedAbove(passwordKeys.strong))} checked={settings?.[passwordKeys.strong]?.effective.value !== false}
            onChange={(event) => void change(passwordKeys.strong, event.target.checked)}/>
          <span>{t("identity.passwords.strong")}<small>{t("identity.passwords.strongNote")}</small></span>
        </label>
        <label className="id-check">
          <input type="checkbox" disabled={!settings || Boolean(lockedAbove(passwordKeys.reuse))} checked={settings?.[passwordKeys.reuse]?.effective.value === true}
            onChange={(event) => void change(passwordKeys.reuse, event.target.checked)}/>
          <span>{t("identity.passwords.reuse")}<small>{t("identity.passwords.reuseNote")}</small></span>
        </label>
        <div className="id-field-pair">
          <div>
            <label htmlFor={`${id}-history`}>{t("identity.passwords.history")}</label>
            <SelectControl id={`${id}-history`} className="ad-input" value={typeof history === "number" ? history : 24}
              disabled={!settings || settings?.[passwordKeys.reuse]?.effective.value === true || Boolean(lockedAbove(passwordKeys.history))}
              onChange={(event) => void change(passwordKeys.history, Number(event.target.value))}>
              {[...new Set([...historyChoices, typeof history === "number" ? history : 24])].sort((a, b) => a - b).map((count) =>
                <option key={count} value={count}>{t("identity.passwords.historyCount", { count })}</option>)}
            </SelectControl>
          </div>
          <div>
            <label htmlFor={`${id}-expiry`}>{t("identity.passwords.expiry")}</label>
            <SelectControl id={`${id}-expiry`} className="ad-input" disabled={!settings || Boolean(lockedAbove(passwordKeys.expiryDays))} value={typeof expiry === "number" ? expiry : 0}
              onChange={(event) => void change(passwordKeys.expiryDays, Number(event.target.value))}>
              {[...new Set([...expiryChoices, typeof expiry === "number" ? expiry : 0])].sort((a, b) => a - b).map((days) =>
                <option key={days} value={days}>{days === 0 ? t("identity.passwords.never") : t("identity.sessions.days", { count: days })}</option>)}
            </SelectControl>
          </div>
        </div>
        <label className="id-check">
          <input type="checkbox" disabled={!settings || Boolean(lockedAbove(passwordKeys.enforceAtNextSignIn))} checked={settings?.[passwordKeys.enforceAtNextSignIn]?.effective.value === true}
            onChange={(event) => void change(passwordKeys.enforceAtNextSignIn, event.target.checked)}/>
          <span>{t("identity.passwords.enforce")}<small>{t("identity.passwords.enforceNote")}</small></span>
        </label>
      </form>
    </section>
    <section className="ad-section" aria-labelledby={`${id}-report`}>
      <h2 id={`${id}-report`}>{t("identity.passwords.report")}</h2>
      <p className="ad-lead">{t("identity.passwords.reportLead")}</p>
      {report && !report.accounts.length && <p className="ad-message">{t("identity.passwords.none")}</p>}
      {report && report.accounts.length > 0 && <div className="id-scroll"><table className="ad-table" aria-label={t("identity.passwords.report")}>
        <thead><tr>
          <th>{t("identity.passwords.member")}</th><th>{t("identity.passwords.lengthColumn")}</th><th>{t("identity.passwords.changed")}</th>
          <th>{t("identity.passwords.expiredColumn")}</th><th>{t("identity.auth.twoStep")}</th><th>{t("identity.auth.keys")}</th>
        </tr></thead>
        <tbody>{report.accounts.map((row) => <tr key={row.userId}>
          <td><strong>{row.name}</strong><br/><span className="id-note">{row.email}</span></td>
          <td><span className={`ad-status${row.password && row.length !== "compliant" ? " not_loaded" : ""}`}>{lengthText(row)}</span></td>
          <td>{row.changedAt === undefined ? "" : when(row.changedAt)}</td>
          <td>{t(row.expired ? "identity.passwords.yes" : "identity.passwords.no")}</td>
          <td>{t(row.secondStep ? "identity.passwords.on" : "identity.passwords.off")}</td>
          <td>{row.securityKey ? t("identity.passwords.on") : t("identity.passwords.off")}</td>
        </tr>)}</tbody>
      </table></div>}
    </section>
  </>;
}
