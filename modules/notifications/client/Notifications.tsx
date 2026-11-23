import { useEffect, useState } from "react";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import type { DeviceView, NotificationPreferences } from "@open-workspace/core/notification";
import { desktopState, mark, prefer, readDevices, readPreferences, refresh, revokeDevice, sendTest, setDesktop, useUnread, useVersion, type DesktopState } from "./data";
import { ago, NotificationList, sourceName } from "./List";
import "./notifications.css";

/*
 * The Notifications page: the whole list, all or unread, and the settings. Settings follow the three places Google
 * keeps them in: what each app may tell (a product's notification settings), desktop notifications in this browser
 * (Gmail's "Desktop notifications"), and the phones push reaches, each removable (the devices of a Google account).
 */

const services: Record<string, string> = { apns: "iOS", fcm: "Android", huawei: "Huawei", honor: "Honor", xiaomi: "Xiaomi", oppo: "OPPO", vivo: "vivo" };

export default function Notifications({ app, route }: AppPageProps) {
  const t = useT();
  const settings = route.split("?")[0].split("/")[2] === "settings";
  return <div className="ph nt-page">
    <ProductBar app={app}/>
    <main className="nt-main">
      <nav className="nt-tabs" aria-label={t("notifications.title")}>
        <a href="#/notifications" aria-current={settings ? undefined : "page"}>{t("notifications.title")}</a>
        <a href="#/notifications/settings" aria-current={settings ? "page" : undefined}>{t("notifications.settings")}</a>
      </nav>
      {settings ? <SettingsView/> : <ListView/>}
    </main>
  </div>;
}

function ListView() {
  const t = useT();
  const unread = useUnread();
  const [unreadOnly, setUnreadOnly] = useState(false);
  return <section className="nt-card" aria-label={t("notifications.title")}>
    <div className="nt-head">
      <div className="nt-filter" role="group" aria-label={t("notifications.show")}>
        <button type="button" aria-pressed={!unreadOnly} onClick={() => setUnreadOnly(false)}>{t("notifications.all")}</button>
        <button type="button" aria-pressed={unreadOnly} onClick={() => setUnreadOnly(true)}>{t("notifications.unreadOnly")}</button>
      </div>
      <button type="button" className="nt-text-button" disabled={!unread} onClick={() => void mark({ all: true }).then(refresh, refresh)}>{t("notifications.markAllRead")}</button>
    </div>
    <NotificationList unreadOnly={unreadOnly} limit={20} more/>
  </section>;
}

function SettingsView() {
  const t = useT();
  const locale = useLocale();
  const version = useVersion();
  const [preferences, setPreferences] = useState<NotificationPreferences>();
  const [devices, setDevices] = useState<DeviceView[]>();
  const [savingPreference, setSavingPreference] = useState(false);
  const [desktop, setDesktopState] = useState<DesktopState>(desktopState);
  const [message, setMessage] = useState<{ text: string; failed?: boolean }>();
  const failed = (error: Error) => setMessage({ text: error.message, failed: true });
  useEffect(() => {
    if (savingPreference) return;
    let current = true;
    void readPreferences().then((result) => { if (current) setPreferences(result); }, (error: Error) => { if (current) failed(error); });
    void readDevices().then((result) => { if (current) setDevices(result); }, (error: Error) => { if (current) failed(error); });
    return () => { current = false; };
  }, [version, savingPreference]);

  async function changePreference(app: string, value: { inApp?: boolean; push?: boolean }) {
    if (!preferences || savingPreference) return;
    const before = preferences;
    setMessage(undefined);
    setSavingPreference(true);
    setPreferences({ ...before, apps: before.apps.map((entry) => entry.app === app
      ? { ...entry, ...value, ...(value.inApp === false ? { push: false } : {}) } : entry) });
    try { setPreferences(await prefer({ app, ...value })); }
    catch (error) { setPreferences(before); failed(error as Error); }
    finally { setSavingPreference(false); }
  }

  const desktopNote = desktop === "unsupported" ? t("notifications.desktop.unsupported") : desktop === "blocked" ? t("notifications.desktop.blocked")
    : desktop === "ask" ? t("notifications.desktop.ask") : t("notifications.desktop.note");
  const active = devices?.filter((device) => device.revokedAt === undefined) ?? [];
  return <>
    {message && <p className={`nt-message ${message.failed ? "failed" : ""}`} role={message.failed ? "alert" : "status"}>{message.text}</p>}
    <section className="nt-card" aria-labelledby="nt-desktop">
      <h2 id="nt-desktop">{t("notifications.desktop.title")}</h2>
      <label className="nt-row">
        <span><strong>{t("notifications.desktop.label")}</strong><small>{desktopNote}</small></span>
        <input type="checkbox" role="switch" checked={desktop === "on"} disabled={desktop === "unsupported" || desktop === "blocked"}
          title={desktop === "unsupported" || desktop === "blocked" ? desktopNote : undefined}
          onChange={(event) => void setDesktop(event.target.checked).then(setDesktopState)}/>
      </label>
    </section>

    <section className="nt-card" aria-labelledby="nt-apps">
      <h2 id="nt-apps">{t("notifications.apps.title")}</h2>
      <p className="nt-note">{t("notifications.apps.note")}</p>
      {preferences && !preferences.pushAllowed && <p className="nt-note">{t("notifications.apps.pushOff")}</p>}
      <table className="nt-table">
        <thead><tr><th scope="col">{t("notifications.apps.app")}</th><th scope="col">{t("notifications.apps.inApp")}</th><th scope="col">{t("notifications.apps.push")}</th></tr></thead>
        <tbody>
          {preferences?.apps.map((entry) => {
            const name = sourceName(entry.app, locale);
            return <tr key={entry.app}>
              <th scope="row">{name}</th>
              <td><input type="checkbox" aria-label={t("notifications.apps.inAppFor", { app: name })} checked={entry.inApp} disabled={savingPreference} onChange={(event) => void changePreference(entry.app, { inApp: event.target.checked })}/></td>
              <td><input type="checkbox" aria-label={t("notifications.apps.pushFor", { app: name })} checked={entry.push && preferences.pushAllowed} disabled={savingPreference || !entry.inApp || !preferences.pushAllowed}
                title={!preferences.pushAllowed ? t("notifications.apps.pushOff") : !entry.inApp ? t("notifications.apps.pushNeedsList") : undefined}
                onChange={(event) => void changePreference(entry.app, { push: event.target.checked })}/></td>
            </tr>;
          })}
        </tbody>
      </table>
    </section>

    <section className="nt-card" aria-labelledby="nt-devices">
      <h2 id="nt-devices">{t("notifications.devices.title")}</h2>
      <p className="nt-note">{t("notifications.devices.note")}</p>
      {devices && !devices.length && <p className="nt-empty">{t("notifications.devices.none")}</p>}
      <ul className="nt-devices">
        {devices?.map((device) => <li key={device.id} className={device.revokedAt === undefined ? "" : "revoked"}>
          <span>
            <strong>{device.name}</strong>
            <small>{services[device.service] ?? device.service}{device.client ? ` · ${device.client.name}` : ""} · {device.revokedAt === undefined
              ? t("notifications.devices.seen", { when: ago(device.seenAt, locale) }) : t(`notifications.devices.revoked.${device.revokedBy ?? "person"}`)}</small>
          </span>
          {device.revokedAt === undefined && <button type="button" className="nt-text-button" aria-label={t("notifications.devices.removeNamed", { name: device.name })}
            onClick={() => void revokeDevice(device.id).then(() => readDevices().then(setDevices), failed)}>{t("notifications.devices.remove")}</button>}
        </li>)}
      </ul>
      <button type="button" className="nt-outline-button" onClick={() => void sendTest().then(() => {
        setMessage({ text: t(active.length ? "notifications.test.sentDevices" : "notifications.test.sent", { count: active.length }) });
        return refresh();
      }, failed)}>{t("notifications.test.send")}</button>
    </section>
  </>;
}
