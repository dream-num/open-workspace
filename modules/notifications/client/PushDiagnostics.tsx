import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { pushServices, type PushService, type PushTestDelivery } from "@open-workspace/core/notification";
import { sendTest } from "./data";

interface Status { push: boolean; services: Record<PushService, boolean>; manufacturerCalls?: { enabled: boolean; configured: boolean }; test?: PushTestDelivery[] }
const names: Record<PushService, string> = { apns: "Apple (APNs)", fcm: "FCM", huawei: "Huawei", honor: "Honor", xiaomi: "Xiaomi", oppo: "OPPO", vivo: "vivo" };
const readStatus = (test?: string) => callCapability<Status>("notifications.status.get", test ? { test } : {});

export default function PushDiagnostics() {
  const t = useT();
  const [status, setStatus] = useState<Status>();
  const [showAll, setShowAll] = useState(false);
  const [test, setTest] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [reload, setReload] = useState(0);
  const [gateway, setGateway] = useState<"checking" | "ready" | "incomplete" | "unavailable" | "rejected">();
  useEffect(() => {
    let active = true, timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = Date.now() + 30_000;
    async function load() {
      try {
        const current = await readStatus(test);
        if (!active) return;
        setStatus(current);
        setError("");
        if (current.test?.some(device => device.state === "pending") && Date.now() < deadline) timer = setTimeout(load, 1200);
      } catch (cause) { if (active) setError(cause instanceof Error ? cause.message : String(cause)); }
    }
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, [test, reload]);
  async function send() {
    setSending(true);
    setError("");
    try {
      const result = await sendTest();
      if (result.notification) { setTest(result.notification); setReload(value => value + 1); }
      else setError(t("notifications.push.testNotCreated"));
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setSending(false); }
  }
  async function checkGateway() {
    setGateway("checking");
    try { setGateway((await callCapability<{ state: "ready" | "incomplete" | "unavailable" | "rejected" }>("notifications.gateway.check", {})).state); }
    catch (cause) { setGateway(undefined); setError(cause instanceof Error ? cause.message : String(cause)); }
  }
  return <>
    <h1>{t("notifications.push.title")}</h1>
    <p className="ad-lead">{t("notifications.push.statusNote")}</p>
    <div className="ad-actions">
      <a className="ad-button" href="#/admin/p/notifications.settings/push">{t("notifications.push.configure")}</a>
    </div>
    <section className="ad-section" aria-labelledby="nt-push-credentials">
      <h2 id="nt-push-credentials">{t("notifications.push.credentials")}</h2>
      {!status && !error && <LoadingBar/>}
      {status && <>
        <p className="ad-message">{t(status.push ? "notifications.push.enabled" : "notifications.push.disabled")}</p>
        <div className="ad-scroll"><table className="ad-table" aria-label={t("notifications.push.credentials")}><thead><tr>
          <th>{t("notifications.push.provider")}</th><th>{t("notifications.push.credentials")}</th>
        </tr></thead><tbody>{pushServices.filter(provider => showAll || provider === "apns" || provider === "fcm" || status.services[provider]).map(provider => <tr key={provider}><td>{names[provider]}</td>
          <td><span className={`ad-status${status.services[provider] ? "" : " not_loaded"}`}>{t(status.services[provider] ? "notifications.push.configured" : "notifications.push.missing")}</span></td>
        </tr>)}</tbody></table></div>
        {pushServices.some(provider => provider !== "apns" && provider !== "fcm" && !status.services[provider]) &&
          <button className="ad-link" type="button" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>{t(showAll ? "notifications.push.less" : "notifications.push.more")}</button>}
        <p className="ad-message">{t(status.manufacturerCalls?.enabled ? status.manufacturerCalls.configured ? "notifications.push.gatewayOn" : "notifications.push.gatewayMissing" : "notifications.push.gatewayOff")}</p>
        <div className="ad-actions">
          <button type="button" className="ad-button" disabled={gateway === "checking"} onClick={() => void checkGateway()}>{t("notifications.push.gatewayCheck")}</button>
        </div>
        {gateway && <p className="ad-message" role="status">{t(`notifications.push.gateway.${gateway}`)}</p>}
      </>}
    </section>
    <section className="ad-section" aria-labelledby="nt-push-test">
      <h2 id="nt-push-test">{t("notifications.push.testHeading")}</h2>
      <p className="ad-message">{t("notifications.push.testNote")}</p>
      {status && !Object.values(status.services).some(Boolean) && <p className="ad-hint">{t("notifications.push.noService")}</p>}
      <div className="ad-actions">
        <button type="button" className="ad-button primary" disabled={sending || !status?.push || !Object.values(status.services).some(Boolean)} onClick={() => void send()}>{t("notifications.test.send")}</button>
        {test && <button type="button" className="ad-button" onClick={() => setReload(value => value + 1)}>{t("notifications.push.refresh")}</button>}
      </div>
      {error && <p className="ad-error" role="alert">{error}</p>}
      {status?.test && <div className="ad-message" role="status">{status.test.length ? <ul>{status.test.map(device => <li key={device.device}>
        {device.name} ({names[device.service]}) · {t(`notifications.push.receipt.${device.state}`)}
      </li>)}</ul> : <p>{t("notifications.devices.none")}</p>}</div>}
    </section>
  </>;
}
