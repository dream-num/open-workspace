import { MaterialButton } from "@open-workspace/client-core/ui/MaterialButton";
import { Checkbox } from "@open-workspace/client-core/ui/Checkbox";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { appointmentTime } from "./format";
import type { TimeZoneId } from "@open-workspace/core/localization";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { Modal } from "@open-workspace/client-core/shell";
import { Globe, Plus, RefreshCw, ShieldCheck, Trash2, X } from "@open-workspace/client-core/ui/icons";
import {
  calendarApi,
  type CalendarExternalAccountView,
  type CalendarProviderConnectionView,
} from "./api";

/*
 * Personal external calendar connections dialog (BP81; Part CL — CL.1; COX-BP-002, COX-BP-003, AC 17).
 * Lets a workspace member link their own Google Calendar, Microsoft 365, or CalDAV account, control
 * personal write-back opt-in (`userWriteEnabled`), refresh minimal busy spans, or disconnect.
 */

export function ExternalCalendarsDialog({ onClose, onChanged, reconnect, result, accountId, zone }: {
  zone: TimeZoneId;
  reconnect?: string;
  result?: string;
  accountId?: string;
  onClose: () => void;
  onChanged: (message: string) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const heading = useId();
  const [connections, setConnections] = useState<CalendarProviderConnectionView[]>([]);
  const [accounts, setAccounts] = useState<CalendarExternalAccountView[]>([]);
  const [connectionId, setConnectionId] = useState("");
  const [accountLabel, setAccountLabel] = useState("");
  const [choices, setChoices] = useState<Record<string, { id: string; name: string }[]>>({});
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [accessToken, setAccessToken] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [userWriteEnabled, setUserWriteEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [syncingId, setSyncingId] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const load = useCallback(async () => {
    try {
      const [provRes, acctRes] = await Promise.all([
        calendarApi.providers(),
        calendarApi.externalAccounts(),
      ]);
      const enabledConns = provRes.connections.filter((c) => c.enabled);
      setConnections(enabledConns);
      setConnectionId((prev) => (prev && enabledConns.some((c) => c.id === prev) ? prev : enabledConns[0]?.id ?? ""));
      setAccounts(acctRes);
      for (const account of acctRes) {
        if (account.providerKind === "google" && account.canWrite && !account.meetingCalendarId) {
          const items = await calendarApi.googleCalendars(account.id);
          setChoices(prior => ({ ...prior, [account.id]: items }));
        }
      }
      return acctRes;
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    }
  }, []);

  const authorize = async (id: string, write: boolean, account?: string) => {
    setBusy(true);
    setProblem(undefined);
    try {
      const { url } = await calendarApi.authorizeGoogle(id, write, account);
      window.location.assign(url);
    } catch {
      setBusy(false);
      setProblem(t("calendar.coex.oauth.failed"));
    }
  };

  useEffect(() => { void load(); }, [load]);
  const handled = useRef(false);
  useEffect(() => {
    if (handled.current || !connections.length) return;
    const account = accounts.find(item => item.id === (reconnect ?? accountId));
    if ((reconnect || accountId) && !account) return;
    handled.current = true;
    if (reconnect && account?.autoRefresh && account.status === "reconnect_required" && connections.some(c => c.id === account.connectionId && c.googleOAuth)) {
      void authorize(account.connectionId, account.userWriteEnabled && account.orgWriteAllowed, account.id);
    } else if (result === "connected" && account?.autoRefresh) {
      setNotice(t("calendar.coex.oauth.connected"));
      void syncAccount(account);
    } else if (result) {
      setProblem(t(result === "denied" ? "calendar.coex.oauth.denied" : result === "changed" ? "calendar.coex.oauth.changed" : "calendar.coex.oauth.failed"));
    }
  }, [connections, accounts, reconnect, result, accountId]);

  const selectedConn = connections.find((c) => c.id === connectionId);

  const connect = async (e: FormEvent) => {
    e.preventDefault();
    if (!connectionId || !accountLabel.trim()) return;
    setBusy(true);
    setProblem(undefined);
    setNotice(undefined);
    try {
      const account = await calendarApi.connectExternalAccount({
        connectionId,
        externalAccountLabel: accountLabel.trim(),
        ...(selectedConn?.kind === "caldav"
          ? { ...(username.trim() ? { username: username.trim() } : {}), ...(password ? { password } : {}) }
          : { ...(accessToken.trim() ? { accessToken: accessToken.trim() } : {}) }),
        userWriteEnabled,
        syncNow: true,
      });
      setAccountLabel("");
      setAccessToken("");
      setUsername("");
      setPassword("");
      setUserWriteEnabled(false);
      const msg = t(account.lastSyncedAt ? "calendar.coex.connectedToast" : "calendar.coex.awaitingSync");
      setNotice(msg);
      await load();
      onChanged(msg);
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  const toggleWrite = async (account: CalendarExternalAccountView) => {
    setProblem(undefined);
    setNotice(undefined);
    if (account.autoRefresh && !account.userWriteEnabled) return authorize(account.connectionId, true, account.id);
    try {
      await calendarApi.updateExternalAccount({ id: account.id, userWriteEnabled: !account.userWriteEnabled });
      const msg = t("calendar.coex.writeUpdated");
      setNotice(msg);
      await load();
      onChanged(msg);
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    }
  };

  const reconnectGoogle = async (e: FormEvent<HTMLFormElement>, account: CalendarExternalAccountView) => {
    e.preventDefault();
    const token = String(new FormData(e.currentTarget).get("accessToken") ?? "").trim();
    if (!token) return;
    setSyncingId(account.id);
    setProblem(undefined);
    setNotice(undefined);
    try {
      await calendarApi.updateExternalAccount({ id: account.id, accessToken: token, status: "connected" });
      await calendarApi.syncExternalAccount({ accountId: account.id });
      if (account.meetingSyncEnabled && account.orgWriteAllowed) await calendarApi.syncMeetings(account.id);
      await load();
      const message = t("calendar.coex.connectedToast");
      setNotice(message);
      onChanged(message);
    } catch (failure) {
      await load();
      setProblem(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSyncingId(undefined);
    }
  };

  const syncAccount = async (account: CalendarExternalAccountView) => {
    setSyncingId(account.id);
    setProblem(undefined);
    setNotice(undefined);
    try {
      if (account.meetingSyncEnabled && account.canWrite) await calendarApi.syncMeetings(account.id);
      const res = await calendarApi.syncExternalAccount({ accountId: account.id });
      const count = res.synced[0]?.spanCount ?? 0;
      const refreshed = (await load())?.find(item => item.id === account.id);
      if (!refreshed) return;
      let msg = t("calendar.coex.syncedToast", { count });
      if (refreshed.pendingMeetings) msg = t("calendar.coex.pendingMeetings", { count: refreshed.pendingMeetings });
      else if (account.meetingSyncEnabled && account.canWrite) msg = t("calendar.coex.meetingsRefreshed");
      if (!refreshed.pendingMeetings) setNotice(msg);
      onChanged(msg);
    } catch (failure) {
      await load();
      setProblem(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSyncingId(undefined);
    }
  };

  const disconnect = async (account: CalendarExternalAccountView) => {
    setProblem(undefined);
    setNotice(undefined);
    try {
      await calendarApi.disconnectExternalAccount(account.id);
      const msg = t("calendar.coex.disconnectedToast");
      setNotice(msg);
      await load();
      onChanged(msg);
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    }
  };

  return <Modal className="cal-bp34-modal" labelledBy={heading} onClose={onClose}>
    <header className="cal-bp34-head">
      <h2 id={heading}><Globe size={20} aria-hidden/> {t("calendar.coex.title")}</h2>
      <button type="button" className="cal-round" aria-label={t("calendar.close")} onClick={onClose}><X size={20}/></button>
    </header>
    <div className="cal-bp34-body">
      <div className="cal-coex-banner" role="note">
        <ShieldCheck size={16} aria-hidden/>
        <span>{t("calendar.coex.privacyNote")}</span>
      </div>

      {problem && <p className="cal-problem" role="alert">{problem}</p>}
      {notice && <p className="cal-admin-notice" role="status">{notice}</p>}

      <section className="cal-coex-section" aria-label={t("calendar.coex.connectedAccounts")}>
        <h3>{t("calendar.coex.connectedAccounts")}</h3>
        {accounts.length === 0 ? (
          <p className="cal-muted">{t("calendar.coex.noAccounts")}</p>
        ) : (
          <ul className="cal-discover-list" aria-label={t("calendar.coex.connectedAccounts")}>
            {accounts.map((account) => (
              <li key={account.id} className="cal-discover-item cal-coex-acct-item">
                <div className="cal-discover-info">
                  <div className="cal-discover-title">
                    <strong>{account.externalAccountLabel}</strong>
                    <span className="cal-coex-chip">{account.connectionName}</span>
                    <span className={`cal-coex-chip ${account.status === "connected" ? "" : "muted"}`}>
                      {t(`calendar.coex.status.${account.status}`)}
                    </span>
                  </div>
                  <span className="cal-muted">
                    {account.lastSyncedAt ? t("calendar.coex.busySpanSummary", { count: account.cachedBusyCount ?? 0 }) : t("calendar.coex.awaitingSync")}
                  </span>
                  {account.pendingMeetings ? <span role="status">{t("calendar.coex.pendingMeetings", { count: account.pendingMeetings })}</span> : null}
                  {account.autoRefresh && account.status === "connected" && <span className="cal-muted">{account.renewedAt
                    ? t("calendar.coex.oauth.renewed", { time: appointmentTime({ start: account.renewedAt, end: account.renewedAt }, zone, locale, true) })
                    : t("calendar.coex.oauth.active")}</span>}
                  {account.providerKind === "google" && account.status === "reconnect_required" && (
                    account.autoRefresh
                    ? <MaterialButton variant="filled-tonal" disabled={busy || !connections.some(c => c.id === account.connectionId && c.googleOAuth)} onClick={() => void authorize(account.connectionId, account.orgWriteAllowed && account.userWriteEnabled, account.id)}>
                      {t("calendar.coex.oauth.reconnect")}
                    </MaterialButton> :
                    <form className="cal-coex-form" onSubmit={e => void reconnectGoogle(e, account)}>
                      <label>
                        <span>{t("calendar.coex.newAccessToken")}</span>
                        <input name="accessToken" type="password" autoComplete="new-password" required/>
                      </label>
                      <MaterialButton type="submit" variant="filled-tonal" disabled={Boolean(syncingId)}>
                        {t("calendar.coex.reconnectButton")}
                      </MaterialButton>
                    </form>
                  )}
                  {account.providerKind === "google" && (account.canWrite || account.meetingCalendarId) && <label className="cal-field">
                    <span>{t("calendar.coex.googleCalendar")}</span>
                    <select disabled={Boolean(account.meetingCalendarId)} value={account.meetingCalendarId ?? selected[account.id] ?? ""}
                      onChange={e => setSelected({ ...selected, [account.id]: e.target.value })}>
                      {account.meetingCalendarId
                        ? <option value={account.meetingCalendarId}>{account.meetingCalendarName}</option>
                        : <option value="">{t("calendar.coex.chooseCalendar")}</option>}
                      {(choices[account.id] ?? []).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                    </select>
                  </label>}
                  {account.providerKind === "google" && <label className="cal-coex-check">
                    <input type="checkbox" role="switch" checked={Boolean(account.meetingSyncEnabled)}
                      disabled={Boolean(syncingId) || (!account.meetingSyncEnabled && (!account.canWrite || !(selected[account.id] || account.meetingCalendarId)))}
                      onChange={async () => {
                        setSyncingId(account.id); setProblem(undefined);
                        try { await calendarApi.syncMeetings(account.id, !account.meetingSyncEnabled, selected[account.id]); await load(); onChanged(t("calendar.coex.syncUpdated")); }
                        catch (failure) { await load(); setProblem(failure instanceof Error ? failure.message : String(failure)); }
                        finally { setSyncingId(undefined); }
                      }}/>
                    <span>{t("calendar.coex.privateMeetings")}</span>
                  </label>}
                  <label className="cal-coex-check">
                    <input type="checkbox" role="switch" checked={account.userWriteEnabled}
                      disabled={Boolean(account.autoRefresh && (busy || account.status !== "connected" || !account.orgWriteAllowed))}
                      aria-label={t("calendar.coex.toggleUserWriteFor", { label: account.externalAccountLabel })}
                      onChange={() => void toggleWrite(account)}/>
                    <span>{t("calendar.coex.userWriteToggle")}</span>
                  </label>
                  {!account.orgWriteAllowed && (
                    <span className="cal-muted">{t("calendar.coex.orgWriteOffHint")}</span>
                  )}
                </div>
                <div className="cal-coex-acct-actions">
                  <button type="button" className="cal-round small" disabled={syncingId === account.id || account.status !== "connected"}
                    aria-label={account.meetingSyncEnabled ? t("calendar.coex.refreshCalendar") : t("calendar.coex.syncNamed", { label: account.externalAccountLabel })}
                    title={t(account.meetingSyncEnabled ? "calendar.coex.refreshCalendar" : "calendar.coex.syncNow")}
                    onClick={() => void syncAccount(account)}>
                    <RefreshCw size={16}/>
                  </button>
                  <button type="button" className="cal-round small"
                    aria-label={t("calendar.coex.disconnectNamed", { label: account.externalAccountLabel })}
                    title={t("calendar.coex.disconnect")}
                    onClick={() => void disconnect(account)}>
                    <Trash2 size={16}/>
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="cal-coex-section" aria-label={t("calendar.coex.connectNew")}>
        <h3>{t("calendar.coex.connectNew")}</h3>
        {connections.length === 0 ? (
          <p className="cal-muted">{t("calendar.coex.noOrgProviders")}</p>
        ) : (
          <form className="cal-admin-form" onSubmit={(e) => { if (selectedConn?.googleOAuth) { e.preventDefault(); void authorize(connectionId, userWriteEnabled && selectedConn.orgWriteAllowed); } else void connect(e); }}>
            <label>
              <span>{t("calendar.coex.providerSelect")}</span>
              <select value={connectionId} onChange={(e) => setConnectionId(e.target.value)}>
                {connections.map((conn) => (
                  <option key={conn.id} value={conn.id}>
                    {conn.displayName} ({t(`calendar.coex.provider.${conn.kind}`)})
                  </option>
                ))}
              </select>
            </label>
            {selectedConn?.googleOAuth ? <p className="cal-muted">{t("calendar.coex.oauth.hint")}</p> : <>
            <label>
              <span>{t("calendar.coex.accountLabel")}</span>
              <input value={accountLabel} required onChange={(e) => setAccountLabel(e.target.value)}
                placeholder={t("calendar.coex.accountLabelPlaceholder")}/>
            </label>
            {selectedConn?.kind === "caldav" ? (
              <div className="cal-admin-row">
                <label>
                  <span>{t("calendar.coex.username")}</span>
                  <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username"/>
                </label>
                <label>
                  <span>{t("calendar.coex.password")}</span>
                  <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password"/>
                </label>
              </div>
            ) : (
              <label>
                <span>{t("calendar.coex.accessToken")}</span>
                <input type="password" required value={accessToken} onChange={(e) => setAccessToken(e.target.value)} autoComplete="new-password"
                  placeholder={t("calendar.coex.accessTokenPlaceholder")}/>
              </label>
            )}
            </>}
            <label className="cal-coex-check">
              <Checkbox disabled={Boolean(selectedConn?.googleOAuth && !selectedConn.orgWriteAllowed)} checked={userWriteEnabled && (!selectedConn?.googleOAuth || selectedConn.orgWriteAllowed)} onChange={(e) => setUserWriteEnabled(e.target.checked)}/>
              <span>{t("calendar.coex.userWriteToggle")}</span>
            </label>
            {selectedConn?.googleOAuth ? <MaterialButton type="submit" variant="filled" disabled={busy}>
              {t("calendar.coex.oauth.connect")}
            </MaterialButton> : <MaterialButton type="submit" variant="filled-tonal" icon={Plus} disabled={busy || !connectionId || !accountLabel.trim() || (selectedConn?.kind !== "caldav" && !accessToken.trim())}>
              {t("calendar.coex.connectButton")}
            </MaterialButton>}
          </form>
        )}
      </section>
    </div>
    <div className="cal-dialog-actions">
      <MaterialButton variant="text" onClick={onClose}>{t("calendar.done")}</MaterialButton>
    </div>
  </Modal>;
}
