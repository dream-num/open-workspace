import { Checkbox } from "@open-workspace/client-core/ui/Checkbox";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { CalendarDays, Check, Globe, Plus, ShieldCheck, Trash2 } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  calendarApi,
  type CalendarProviderAbilities,
  type CalendarProviderCatalogEntry,
  type CalendarProviderConnectionView,
  type ExternalCalendarProviderKind,
} from "./api";
import "./calendar.css";

/*
 * Admin › Apps › Calendar (BP81; Part CL — CL.1, CL.2; COX-BP-001 to COX-BP-004):
 * Connects external calendar providers (Google Calendar, Microsoft 365, CalDAV) under sealed-secret
 * rules and controls organization-wide write-back permission. Calendar's organization settings render
 * directly below this component in the Admin console.
 */

const abilityKeys: readonly (keyof CalendarProviderAbilities)[] = [
  "readEvents",
  "writeEvents",
  "freeBusy",
  "invitations",
  "rooms",
  "changeNotifications",
];

export default function AdminCalendarProviders() {
  const t = useT();
  const [redirectUri, setRedirectUri] = useState<string>();
  const [providers, setProviders] = useState<CalendarProviderCatalogEntry[]>([]);
  const [connections, setConnections] = useState<CalendarProviderConnectionView[]>();
  const [problem, setProblem] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [saving, setSaving] = useState(false);

  // Add connection form state
  const [kind, setKind] = useState<ExternalCalendarProviderKind>("microsoft");
  const [displayName, setDisplayName] = useState("");
  const [endpointUrl, setEndpointUrl] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [orgWriteAllowed, setOrgWriteAllowed] = useState(false);
  const [enabled, setEnabled] = useState(true);

  const load = useCallback(async () => {
    try {
      const answer = await calendarApi.providers({ includeDisabled: true });
      setRedirectUri(answer.googleRedirectUri);
      setProviders(answer.providers);
      setConnections(answer.connections);
      setProblem(undefined);
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const addConnection = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setProblem(undefined);
    setNotice(undefined);
    try {
      await calendarApi.createProvider({
        kind,
        displayName: displayName.trim(),
        ...(endpointUrl.trim() ? { endpointUrl: endpointUrl.trim() } : {}),
        ...(clientId.trim() ? { clientId: clientId.trim() } : {}),
        ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
        orgWriteAllowed,
        enabled,
      });
      setDisplayName("");
      setEndpointUrl("");
      setClientId("");
      setClientSecret("");
      setOrgWriteAllowed(false);
      setEnabled(true);
      setNotice(t("calendar.coex.admin.created"));
      await load();
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  };

  const toggleField = async (conn: CalendarProviderConnectionView, field: "enabled" | "orgWriteAllowed") => {
    setProblem(undefined);
    setNotice(undefined);
    try {
      await calendarApi.updateProvider({ id: conn.id, [field]: !conn[field] });
      setNotice(t("calendar.coex.admin.updated"));
      await load();
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    }
  };

  const removeConnection = async (conn: CalendarProviderConnectionView) => {
    setProblem(undefined);
    setNotice(undefined);
    try {
      await calendarApi.deleteProvider(conn.id);
      setNotice(t("calendar.coex.admin.deleted"));
      await load();
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    }
  };

  const providerLabel = (k: string) => t(`calendar.coex.provider.${k}`);

  return <section className="cal-admin-page" aria-label={t("calendar.coex.admin.title")}>
    <header className="cal-admin-header">
      <h1>{t("calendar.coex.admin.title")}</h1>
      <p className="cal-muted">{t("calendar.coex.admin.subtitle")}</p>
    </header>

    <div className="cal-coex-banner" role="note">
      <ShieldCheck size={18} aria-hidden/>
      <span>{t("calendar.coex.admin.privacyBoundary")}</span>
    </div>

    {!connections && !problem && <LoadingBar/>}
    {problem && <p className="cal-problem" role="alert">{problem}</p>}
    {notice && <p className="cal-admin-notice" role="status">{notice}</p>}

    <div className="cal-admin-grid">
      <section className="cal-admin-card" aria-label={t("calendar.coex.admin.addProviderHeading")}>
        <h2><Globe size={20} aria-hidden/> {t("calendar.coex.admin.addProviderHeading")}</h2>
        <form className="cal-admin-form" onSubmit={(e) => void addConnection(e)}>
          <div className="cal-admin-row">
            <label>
              <span>{t("calendar.coex.admin.providerKind")}</span>
              <SelectControl value={kind} onChange={(e) => setKind(e.target.value as ExternalCalendarProviderKind)}>
                <option value="microsoft">{t("calendar.coex.provider.microsoft")}</option>
                <option value="google">{t("calendar.coex.provider.google")}</option>
                <option value="caldav">{t("calendar.coex.provider.caldav")}</option>
              </SelectControl>
            </label>
            <label>
              <span>{t("calendar.coex.admin.displayName")}</span>
              <input value={displayName} required onChange={(e) => setDisplayName(e.target.value)}
                placeholder={t("calendar.coex.admin.displayNamePlaceholder")}/>
            </label>
          </div>
          <label>
            <span>{t("calendar.coex.admin.endpointUrl")}</span>
            <input type="url" value={endpointUrl} required={kind === "caldav"} onChange={(e) => setEndpointUrl(e.target.value)}
              placeholder={kind === "caldav" ? t("calendar.coex.admin.caldavUrlPlaceholder") : t("calendar.coex.admin.endpointOptionalPlaceholder")}/>
          </label>
          {kind === "google" && redirectUri && <label>
            <span>{t("calendar.coex.oauth.redirect")}</span>
            <input readOnly value={redirectUri} onFocus={e => e.currentTarget.select()}/>
          </label>}
          <div className="cal-admin-row">
            <label>
              <span>{t("calendar.coex.admin.clientId")}</span>
              <input value={clientId} onChange={(e) => setClientId(e.target.value)} autoComplete="off"
                placeholder={t("calendar.coex.admin.clientIdPlaceholder")}/>
            </label>
            <label>
              <span>{t("calendar.coex.admin.clientSecret")}</span>
              <input type="password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} autoComplete="new-password"
                placeholder={t("calendar.coex.admin.clientSecretPlaceholder")}/>
            </label>
          </div>
          <label className="cal-coex-check">
            <Checkbox checked={orgWriteAllowed} onChange={(e) => setOrgWriteAllowed(e.target.checked)}/>
            <span>{t("calendar.coex.admin.allowOrgWrite")}</span>
          </label>
          <label className="cal-coex-check">
            <Checkbox checked={enabled} onChange={(e) => setEnabled(e.target.checked)}/>
            <span>{t("calendar.coex.admin.enabled")}</span>
          </label>
          <button type="submit" className="cal-filled" disabled={saving || !displayName.trim() || (kind === "caldav" && !endpointUrl.trim())}>
            <Plus size={16} aria-hidden/> {t("calendar.coex.admin.addProvider")}
          </button>
        </form>
      </section>

      <section className="cal-admin-card" aria-label={t("calendar.coex.admin.configuredHeading")}>
        <h2><CalendarDays size={20} aria-hidden/> {t("calendar.coex.admin.configuredHeading")}</h2>
        {!connections ? null : connections.length === 0 ? (
          <p className="cal-muted">{t("calendar.coex.admin.empty")}</p>
        ) : (
          <ul className="cal-admin-list" aria-label={t("calendar.coex.admin.configuredHeading")}>
            {connections.map((conn) => (
              <li key={conn.id} className="cal-admin-item cal-coex-conn-item">
                <div className="cal-admin-item-info">
                  <div className="cal-coex-conn-head">
                    <strong>{conn.displayName}</strong>
                    <span className="cal-coex-chip">{providerLabel(conn.kind)}</span>
                    {conn.hasSecret && <span className="cal-coex-chip">{t("calendar.coex.admin.secretSealed")}</span>}
                    {!conn.enabled && <span className="cal-coex-chip muted">{t("calendar.admin.inactive")}</span>}
                  </div>
                  {conn.endpointUrl && <span className="cal-muted">{conn.endpointUrl}</span>}
                  <div className="cal-coex-toggles">
                    <label className="cal-coex-check">
                      <input type="checkbox" role="switch" checked={conn.orgWriteAllowed}
                        aria-label={t("calendar.coex.admin.toggleOrgWriteFor", { name: conn.displayName })}
                        onChange={() => void toggleField(conn, "orgWriteAllowed")}/>
                      <span>{t("calendar.coex.admin.allowOrgWriteShort")}</span>
                    </label>
                    <label className="cal-coex-check">
                      <input type="checkbox" role="switch" checked={conn.enabled}
                        aria-label={t("calendar.coex.admin.toggleEnabledFor", { name: conn.displayName })}
                        onChange={() => void toggleField(conn, "enabled")}/>
                      <span>{t("calendar.coex.admin.enabled")}</span>
                    </label>
                  </div>
                </div>
                <button type="button" className="cal-round small"
                  aria-label={t("calendar.coex.admin.deleteNamed", { name: conn.displayName })}
                  onClick={() => void removeConnection(conn)}>
                  <Trash2 size={16}/>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>

    {providers.length > 0 && (
      <section className="cal-admin-card" aria-label={t("calendar.coex.admin.abilitiesHeading")}>
        <h2>{t("calendar.coex.admin.abilitiesHeading")}</h2>
        <div className="cal-coex-table-wrap">
          <table className="cal-coex-table ad-records">
            <thead>
              <tr>
                <th>{t("calendar.coex.admin.providerKind")}</th>
                {abilityKeys.map((key) => <th key={key}>{t(`calendar.coex.ability.${key}`)}</th>)}
              </tr>
            </thead>
            <tbody>
              {providers.map((entry) => (
                <tr key={entry.kind}>
                  <td className="ad-record-title">
                    <strong>{providerLabel(entry.kind)}</strong>
                    {entry.builtIn && <span className="cal-coex-chip">{t("calendar.coex.admin.builtIn")}</span>}
                  </td>
                  {abilityKeys.map((key) => (
                    <td key={key} data-label={t(`calendar.coex.ability.${key}`)} className={entry.abilities[key] ? "supported" : "unsupported"}>
                      {entry.abilities[key]
                        ? <span aria-label={t("calendar.coex.supported")}><Check size={16} aria-hidden/></span>
                        : <span className="cal-muted" aria-label={t("calendar.coex.notSupported")}>—</span>}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    )}
  </section>;
}
