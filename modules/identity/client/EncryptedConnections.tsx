import { useCallback, useEffect, useId, useState } from "react";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { errorText } from "@open-workspace/client-core/shell";
import { transportCapabilities, transportSettingKeys, type TransportPosture } from "@open-workspace/core/transport";
import "./apps.css";

/*
 * Security › Encrypted connections (BP18; ADP-030): lets an organization's administrators require TLS on every sign-in
 * and API call, and shows the current request's transport status alongside the deployment's trusted reverse proxy
 * addresses (WORKSPACE_TRUSTED_PROXIES).
 */

interface Setting { key: string; effective: { value?: unknown; locked?: { by: string; reason: string } }; own?: { version: number } }

export default function EncryptedConnections() {
  const t = useT();
  const id = useId();
  const [setting, setSetting] = useState<Setting>();
  const [posture, setPosture] = useState<TransportPosture>();
  const [failure, setFailure] = useState("");
  const [saved, setSaved] = useState("");

  const load = useCallback(async () => {
    const [listed, current] = await Promise.all([
      // A role may reach this page and no settings: what the posture says of the policy is shown then.
      callCapability<Setting[]>("admin.setting.list", { scope: "organization" }).catch((error: unknown) => {
        if (error instanceof CapabilityRefusal && error.code === "forbidden") return [];
        throw error;
      }),
      callCapability<TransportPosture>(transportCapabilities.get.id, {}),
    ]);
    setSetting(listed.find((entry) => entry.key === transportSettingKeys.requireEncrypted));
    setPosture(current);
  }, []);
  useEffect(() => { load().catch((error: unknown) => setFailure(errorText(error))); }, [load]);

  async function toggle(required: boolean) {
    setFailure("");
    setSaved("");
    setSetting((current) => current ? { ...current, effective: { ...current.effective, value: required } } : current);
    try {
      await callCapability("admin.setting.change", {
        key: transportSettingKeys.requireEncrypted,
        value: required,
        expectedVersion: setting?.own?.version ?? 0,
      });
      setSaved(t("identity.transport.saved"));
    } catch (error) {
      setFailure(errorText(error));
    }
    await load().catch(() => undefined);
  }

  const lock = setting?.effective.locked;
  const lockedAbove = lock && lock.by !== "organization" ? lock : undefined;
  const required = setting ? setting.effective.value === true : posture?.required === true;

  return <>
    <h1>{t("identity.transport.title")}</h1>
    {!posture && !failure && <LoadingBar/>}
    {failure && <p className="ad-error" role="alert">{t(failure)}</p>}
    {saved && !failure && <p className="ad-message" role="status">{saved}</p>}
    <section className="ad-section" aria-labelledby={`${id}-policy`}>
      <h2 id={`${id}-policy`}>{t("identity.transport.policy")}</h2>
      <p className="ad-lead">{t("identity.transport.policyLead")}</p>
      <div className="id-form">
        <label className="id-check">
          <input type="checkbox" disabled={!setting || Boolean(lockedAbove)} checked={required}
            onChange={(event) => void toggle(event.target.checked)}/>
          <span>{t("identity.transport.require")}<small>{t("identity.transport.requireNote")}</small></span>
        </label>
        {lock && <p className="id-note">{t("admin.lockedBy", { layer: t(`admin.layer.${lock.by}`), reason: lock.reason })}</p>}
        {posture && !posture.currentRequest.encrypted && <p className="id-note" role="note">{t("identity.transport.httpWarning")}</p>}
      </div>
    </section>
    <section className="ad-section" aria-labelledby={`${id}-posture`}>
      <h2 id={`${id}-posture`}>{t("identity.transport.posture")}</h2>
      <p className="ad-lead">{t("identity.transport.postureLead")}</p>
      {posture && <table className="ad-table" aria-label={t("identity.transport.posture")}>
        <tbody>
          <tr>
            <th>{t("identity.transport.current")}</th>
            <td>{t(`identity.transport.via.${posture.currentRequest.via}`)}</td>
          </tr>
          <tr>
            <th>{t("identity.transport.proxies")}</th>
            <td>{posture.trustedProxies.length ? <code>{posture.trustedProxies.join(", ")}</code> : t("identity.transport.noProxies")}</td>
          </tr>
        </tbody>
      </table>}
    </section>
  </>;
}
