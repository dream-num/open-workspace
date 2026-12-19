import { attentionKindName } from "@open-workspace/client-core/attention";
import { startTransition, useActionState, useEffect, useLayoutEffect, useOptimistic, useRef, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { PageSurface } from "@open-workspace/client-core/frames/PageSurface";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import { Popover } from "@open-workspace/client-core/shell";
import { listFiles } from "@open-workspace/client-core/storage";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { EllipsisVertical, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { ATTENTION_FILTER_KINDS, type AttentionKindDeclaration, type AttentionPreferencesView } from "@open-workspace/core/attention";
import { DEFAULT_RESOURCE_SUBSCRIPTION, type DeviceView, type NotificationPreferences, type ResourceNotificationSubscription } from "@open-workspace/core/notification";
import {
  buildAttentionDigest,
  desktopState,
  getAttentionPreferences,
  listAttentionKinds,
  mark,
  notificationRoute,
  prefer,
  readDevices,
  readFileSubscriptions,
  readPreferences,
  refresh,
  revokeDevice,
  sendTest,
  setDesktop,
  setFileSubscription,
  updateAttentionPreferences,
  useUnread,
  useVersion,
  type DesktopState,
} from "./data";
import { ago, NotificationFilters, NotificationList, sourceName } from "./List";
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
  const pane = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { pane.current?.scrollTo(0, 0); }, [route]);
  return <PageSurface mode="workspace" app={app} className="ph nt-page" rootRef={pane}>
    <main className="nt-main">
      <nav className="nt-tabs" aria-label={t("notifications.title")}>
        <a href="#/notifications" aria-current={settings ? undefined : "page"}>{t("notifications.title")}</a>
        <a href="#/notifications/settings" aria-current={settings ? "page" : undefined}>{t("notifications.settings")}</a>
      </nav>
      {settings ? <SettingsView/> : <ListView route={route}/>}
    </main>
  </PageSurface>;
}

function ListView({ route }: { route: string }) {
  const t = useT();
  const unread = useUnread();
  const params = new URLSearchParams(route.split("?")[1]);
  const filter = params.get("status");
  const status = filter === "unread" || filter === "todo" || filter === "done" || filter === "dismissed" ? filter : "all";
  const kind = ATTENTION_FILTER_KINDS.find(entry => entry.id === params.get("kind"))?.id ?? "";
  const [digestNote, setDigestNote] = useState("");
  return <section className="nt-card nt-inbox" aria-label={t("notifications.title")}>
    <NotificationFilters status={status} onChange={value => { location.hash = notificationRoute(value, kind); }}/>
    <div className="nt-head">
      <SelectControl className="nt-kind-select" aria-label={t("notifications.attention.filterKind")} value={kind} onChange={(event) => { location.hash = notificationRoute(status, event.target.value); }}>
        <option value="">{t("notifications.attention.allKinds")}</option>
        {ATTENTION_FILTER_KINDS.map((entry) => <option key={entry.id} value={entry.id}>{t(`notifications.attention.kind.${entry.key}`)}</option>)}
      </SelectControl>
      {status !== "dismissed" && <>
        <button type="button" className="nt-text-button" disabled={!unread} onClick={() => void mark({ all: true }).then(refresh, refresh)}>{unread ? t("notifications.markAllReadCount", { count: unread }) : t("notifications.markAllRead")}</button>
        <Popover label={t("notifications.moreActions")} icon={<EllipsisVertical size={20}/>}>
          <button type="button" onClick={() => void buildAttentionDigest().then((res) => {
            setDigestNote(res.itemCount > 0 ? t("notifications.attention.digestCreated", { count: res.itemCount }) : t("notifications.attention.digestEmpty"));
            return refresh();
          }, () => undefined)}>{t("notifications.attention.buildDigest")}</button>
        </Popover>
      </>}
    </div>
    {digestNote && <p className="nt-note" role="status">{digestNote}</p>}
    <NotificationList status={status} kind={kind || undefined} limit={20} variant="page"/>
  </section>;
}

type AttentionPatch = Parameters<typeof updateAttentionPreferences>[0];

function SettingsView() {
  const t = useT();
  const locale = useLocale();
  const who = useSession();
  const version = useVersion();
  const [preferences, setPreferences] = useState<NotificationPreferences>();
  const [savedAttention, setSavedAttention] = useState<AttentionPreferencesView>();
  const [attentionPrefs, previewAttention] = useOptimistic(savedAttention, (prefs, patch: AttentionPatch) => {
    // The delegate's display name comes from the server together with the ID.
    const { delegateUserId, ...changes } = patch;
    if (!prefs || delegateUserId !== undefined) return prefs;
    return { ...prefs, ...changes };
  });
  const [declaredKinds, setDeclaredKinds] = useState<AttentionKindDeclaration[]>([]);
  const [newDigestTime, setNewDigestTime] = useState("12:00");
  const [devices, setDevices] = useState<DeviceView[]>();
  const [fileSubs, setFileSubs] = useState<ResourceNotificationSubscription[]>();
  const [fileNames, setFileNames] = useState<Record<string, string>>({});
  const [savingPreference, setSavingPreference] = useState(false);
  const [desktop, setDesktopState] = useState<DesktopState>(desktopState);
  const [message, setMessage] = useState<{ text: string; failed?: boolean }>();
  const failed = (error: Error) => setMessage({ text: error.message, failed: true });
  useEffect(() => {
    if (savingPreference) return;
    let current = true;
    void readPreferences().then((result) => { if (current) setPreferences(result); }, (error: Error) => { if (current) failed(error); });
    void listAttentionKinds().then((result) => { if (current) setDeclaredKinds(result.kinds); }, () => undefined);
    void readDevices().then((result) => { if (current) setDevices(result); }, (error: Error) => { if (current) failed(error); });
    void readFileSubscriptions().then((result) => {
      if (!current) return;
      setFileSubs(result.subscriptions);
      if (result.subscriptions.length > 0) {
        void listFiles().then((listed: WorkspaceFile[]) => {
          if (!current) return;
          const map: Record<string, string> = {};
          for (const entry of listed) map[entry.id] = entry.name;
          setFileNames(map);
        }, () => undefined);
      }
    }, () => undefined);
    return () => { current = false; };
  }, [version, savingPreference]);

  // Apply clicks immediately, but write in order so an earlier response cannot undo a later click.
  const latestAttention = useRef(0);
  const [, saveAttention, savingAttention] = useActionState(async (_: void, { patch, request }: { patch: AttentionPatch; request: number }) => {
    try {
      const saved = await updateAttentionPreferences(patch);
      setSavedAttention(saved);
      if (request === latestAttention.current) setMessage({ text: t("notifications.attention.settingsSaved") });
    } catch (error) {
      if (request === latestAttention.current) failed(error as Error);
    }
  }, undefined);

  useEffect(() => {
    if (savingAttention) return;
    let current = true;
    void getAttentionPreferences().then((result) => { if (current) setSavedAttention(result); }, () => undefined);
    return () => { current = false; };
  }, [version, savingAttention]);

  useEffect(() => {
    if (!message || message.failed) return;
    const timer = window.setTimeout(() => setMessage(undefined), 4000);
    return () => window.clearTimeout(timer);
  }, [message]);

  function saveAttentionPref(patch: AttentionPatch) {
    setMessage(undefined);
    startTransition(() => {
      previewAttention(patch);
      saveAttention({ patch, request: ++latestAttention.current });
    });
  }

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
    {message && <p className={`nt-message ${message.failed ? "failed" : ""}`} role={message.failed ? "alert" : "status"}>
      {message.text}
      {message.failed && <button type="button" className="nt-text-button" aria-label={t("workspace.close")} onClick={() => setMessage(undefined)}><X size={18}/></button>}
    </p>}
    <section className="nt-card" aria-labelledby="nt-desktop">
      <h2 id="nt-desktop">{t("notifications.desktop.title")}</h2>
      <label className="nt-row">
        <span><strong>{t("notifications.desktop.label")}</strong><small>{desktopNote}</small></span>
        <input type="checkbox" role="switch" checked={desktop === "on"} disabled={desktop === "unsupported" || desktop === "blocked"}
          title={desktop === "unsupported" || desktop === "blocked" ? desktopNote : undefined}
          onChange={(event) => void setDesktop(event.target.checked).then(setDesktopState)}/>
      </label>
    </section>

    {attentionPrefs && <section className="nt-card" aria-labelledby="nt-attention-prefs">
      <h2 id="nt-attention-prefs">{t("notifications.attention.prefsTitle")}</h2>
      <label className="nt-row">
        <span><strong>{t("notifications.attention.allowP0OutsideHours")}</strong><small>{t("notifications.attention.allowP0OutsideHoursHint")}</small></span>
        <input type="checkbox" role="switch" checked={attentionPrefs.allowP0OutsideHours}
          onChange={(event) => void saveAttentionPref({ allowP0OutsideHours: event.target.checked })}/>
      </label>
      <label className="nt-row">
        <span><strong>{t("notifications.attention.cardCollapseSeconds")}</strong><small>{t("notifications.attention.cardCollapseSecondsHint")}</small></span>
        <input className="nt-num-input" type="number" min={5} max={300} value={attentionPrefs.cardCollapseSeconds}
          onChange={(event) => {
            const val = Number(event.target.value);
            if (Number.isInteger(val) && val >= 5 && val <= 300) void saveAttentionPref({ cardCollapseSeconds: val });
          }}/>
      </label>
      <label className="nt-row">
        <span><strong>{t("notifications.attention.digestMail")}</strong><small>{t("notifications.attention.digestMailHint")}</small></span>
        <input type="checkbox" role="switch" checked={attentionPrefs.digestMail}
          onChange={(event) => void saveAttentionPref({ digestMail: event.target.checked })}/>
      </label>
      <div className="nt-muted-list">
        <p className="nt-note"><strong>{t("notifications.attention.digestTimes")}</strong> — {t("notifications.attention.digestTimesHint")}</p>
        <div className="nt-muted-chips">
          {attentionPrefs.digestTimes.map((slot) => <button key={slot} type="button" className="nt-text-button"
            onClick={() => void saveAttentionPref({ digestTimes: attentionPrefs.digestTimes.filter((s) => s !== slot) })}>
            {t("notifications.attention.removeDigestTime", { time: slot })}
          </button>)}
          <input type="time" aria-label={t("notifications.attention.addDigestTimeLabel")} value={newDigestTime}
            onChange={(event) => setNewDigestTime(event.target.value)}/>
          <button type="button" className="nt-outline-button" onClick={() => {
            const clean = newDigestTime.trim();
            if (!/^\d{2}:\d{2}$/.test(clean) || attentionPrefs.digestTimes.includes(clean)) return;
            void saveAttentionPref({ digestTimes: [...attentionPrefs.digestTimes, clean].sort() });
          }}>{t("notifications.attention.addDigestTime")}</button>
        </div>
      </div>
      <div className="nt-muted-list">
        <p className="nt-note"><strong>{t("notifications.attention.desktopKinds")}</strong> — {t("notifications.attention.desktopKindsHint")}</p>
        <div className="nt-muted-chips">
          {(declaredKinds.length ? declaredKinds.map((k) => k.id) : ATTENTION_FILTER_KINDS.map((k) => k.id)).map((kindId) => {
            const checked = attentionPrefs.desktopKinds.includes(kindId);
            return <label key={kindId} className="nt-kind-toggle">
              <input type="checkbox" checked={checked} onChange={(event) => {
                const next = event.target.checked
                  ? [...attentionPrefs.desktopKinds, kindId]
                  : attentionPrefs.desktopKinds.filter((k) => k !== kindId);
                void saveAttentionPref({ desktopKinds: next });
              }}/>
              <span>{attentionKindName(t, kindId, declaredKinds.find((kind) => kind.id === kindId)?.description)}</span>
            </label>;
          })}
        </div>
      </div>
      <div className="nt-muted-list">
        <p className="nt-note"><strong>{t("notifications.attention.delegateHeading")}</strong> — {t("notifications.attention.delegateHint")}</p>
        {attentionPrefs.delegateUserId && <p className="nt-note">
          {t("notifications.attention.delegateCurrent", { name: attentionPrefs.delegateUserName ?? attentionPrefs.delegateUserId })}{" "}
          <button type="button" className="nt-text-button" onClick={() => void saveAttentionPref({ delegateUserId: null })}>
            {t("notifications.attention.delegateClear")}
          </button>
        </p>}
        <PeoplePicker
          kinds={["person"]}
          label={t("notifications.attention.delegatePickerLabel")}
          placeholder={t("notifications.attention.delegatePlaceholder")}
          exclude={who?.principal?.user.id ? [who.principal.user.id] : undefined}
          onPick={(entry) => void saveAttentionPref({ delegateUserId: entry.id })}
        />
      </div>
      {attentionPrefs.mutedKinds.length > 0 && <div className="nt-muted-list">
        <p className="nt-note">{t("notifications.attention.mutedKindsHeading")}</p>
        <div className="nt-muted-chips">
          {attentionPrefs.mutedKinds.map((kind) => <button key={kind} type="button" className="nt-text-button"
            onClick={() => void saveAttentionPref({ mutedKinds: attentionPrefs.mutedKinds.filter((k) => k !== kind) })}>
            {t("notifications.attention.unmuteKind", { kind: attentionKindName(t, kind, declaredKinds.find((entry) => entry.id === kind)?.description) })}
          </button>)}
        </div>
      </div>}
    </section>}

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

    <section className="nt-card" aria-labelledby="nt-files">
      <h2 id="nt-files">{t("notifications.files.title")}</h2>
      <p className="nt-note">{t("notifications.files.note")}</p>
      {fileSubs && !fileSubs.length && <p className="nt-empty">{t("notifications.files.none")}</p>}
      {fileSubs && fileSubs.length > 0 && <ul className="nt-devices">
        {fileSubs.map((sub) => {
          const label = fileNames[sub.resource.id] || sub.resource.id;
          return <li key={sub.resource.id}>
            <span>
              <strong><a href={`#/file/${encodeURIComponent(sub.resource.id)}`}>{label}</a></strong>
              <small>{t("notifications.files.summary", {
                comments: t(`workspace.fileNotifications.comments.${sub.comments}`),
                edits: t(`workspace.fileNotifications.edits.${sub.edits}`),
              })}</small>
            </span>
            <button type="button" className="nt-text-button" onClick={() => void setFileSubscription({
              resourceId: sub.resource.id,
              comments: DEFAULT_RESOURCE_SUBSCRIPTION.comments,
              edits: DEFAULT_RESOURCE_SUBSCRIPTION.edits,
            }).then(() => {
              setFileSubs((prev) => prev?.filter((entry) => entry.resource.id !== sub.resource.id));
              setMessage({ text: t("notifications.files.resetDone") });
            }, failed)}>
              {t("notifications.files.reset")}
            </button>
          </li>;
        })}
      </ul>}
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
