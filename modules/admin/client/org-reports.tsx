import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { displayDate } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useState } from "react";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Lock } from "@open-workspace/client-core/ui/icons";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  adminReportCapabilities,
  type ActivityRoleFilter, type AppAdoptionReport, type MemberActivityReport,
  type OrganizationTrendReport, type ReportAppId,
} from "@open-workspace/core/admin-reports";
import "./org-reports.css";

/*
 * Reporting › Reports (BP16): organization trend summary, app adoption breakdown and member/administrator
 * activity reports with OWASP-safe CSV export, linking directly into Audit and investigation.
 */

type Tab = "trends" | "apps" | "activity";

const APP_KIND_PREFIX: Record<ReportAppId, string> = {
  drive: "drive.",
  office: "office.",
  chat: "chat.",
  meet: "meet.",
  calendar: "calendar.",
  contacts: "contacts.",
  mail: "mail.",
  sites: "sites.",
  automation: "automation.",
  copilot: "copilot.",
  admin: "admin.",
};

function downloadFile(name: string, mediaType: string, content: string) {
  const address = URL.createObjectURL(new Blob([content], { type: mediaType }));
  const link = Object.assign(document.createElement("a"), { href: address, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(address), 1000);
}

function auditHref(params: Record<string, string | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value) search.set(key, value);
  }
  const encoded = search.toString();
  return encoded ? `#/admin/p/console.audit/q?${encoded}` : "#/admin/p/console.audit";
}

function PrivateReport({ minimum }: { minimum?: number }) {
  const t = useT();
  return <div className="rp-private" role="status">
    <Lock size={24}/>
    <div><strong>{t("admin.reports.private")}</strong>
      {minimum !== undefined && <p>{t("admin.reports.threshold", { count: minimum })}</p>}
    </div>
  </div>;
}

export default function OrganizationReports() {
  const t = useT();
  const locale = useLocale();
  const [tab, setTab] = useState<Tab>("trends");
  const [days, setDays] = useState<number>(7);
  const [role, setRole] = useState<ActivityRoleFilter>("all");
  const [actorFilter, setActorFilter] = useState("");
  const [kindFilter, setKindFilter] = useState("");
  const [trends, setTrends] = useState<OrganizationTrendReport>();
  const [apps, setApps] = useState<AppAdoptionReport>();
  const [activity, setActivity] = useState<MemberActivityReport>();
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [failure, setFailure] = useState("");

  const formatDateTime = useCallback(
    (ms: number | undefined) => ms ? displayDate(ms, locale, { dateStyle: "medium", timeStyle: "short" }) : "—",
    [locale],
  );

  const load = useCallback(async () => {
    setLoading(true);
    setFailure("");
    try {
      if (tab === "trends") {
        setTrends(await capability<OrganizationTrendReport>(adminReportCapabilities.trends.id, { days }));
      } else if (tab === "apps") {
        setApps(await capability<AppAdoptionReport>(adminReportCapabilities.apps.id, { days }));
      } else {
        setActivity(await capability<MemberActivityReport>(adminReportCapabilities.activity.id, {
          days,
          role,
          ...(actorFilter.trim() ? { actor: actorFilter.trim() } : {}),
          ...(kindFilter.trim() ? { kind: kindFilter.trim() } : {}),
          limit: 100,
        }));
      }
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setLoading(false);
    }
  }, [tab, days, role, actorFilter, kindFilter]);

  useEffect(() => { void load(); }, [load]);

  async function exportActivityCsv() {
    setExporting(true);
    setFailure("");
    try {
      const report = await capability<MemberActivityReport>(adminReportCapabilities.activity.id, {
        days,
        role,
        ...(actorFilter.trim() ? { actor: actorFilter.trim() } : {}),
        ...(kindFilter.trim() ? { kind: kindFilter.trim() } : {}),
        format: "csv",
        limit: 500,
      });
      if (report.csv && report.filename) {
        downloadFile(report.filename, report.mediaType ?? "text/csv", report.csv);
      }
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setExporting(false);
    }
  }

  const maxDayEvents = Math.max(1, ...(trends?.series?.map((bucket) => bucket.totalEvents) ?? [1]));

  return <>
    <h1>{t("admin.reports.title")}</h1>
    <p className="ad-lead">{t("admin.reports.lead")}</p>

    <div className="rp-tabs" role="tablist" aria-label={t("admin.reports.tabs")}>
      <button type="button" role="tab" className="rp-tab" aria-selected={tab === "trends"} onClick={() => setTab("trends")}>
        {t("admin.reports.tab.trends")}
      </button>
      <button type="button" role="tab" className="rp-tab" aria-selected={tab === "apps"} onClick={() => setTab("apps")}>
        {t("admin.reports.tab.apps")}
      </button>
      <button type="button" role="tab" className="rp-tab" aria-selected={tab === "activity"} onClick={() => setTab("activity")}>
        {t("admin.reports.tab.activity")}
      </button>
    </div>

    <div className="rp-toolbar">
      <label className="ad-field">
        {t("admin.reports.period")}
        <SelectControl className="ad-input" aria-label={t("admin.reports.period")} value={days} onChange={(event) => setDays(Number(event.target.value))}>
          <option value={7}>{t("admin.reports.days7")}</option>
          <option value={14}>{t("admin.reports.days14")}</option>
          <option value={30}>{t("admin.reports.days30")}</option>
          <option value={90}>{t("admin.reports.days90")}</option>
        </SelectControl>
      </label>

      {tab === "activity" && <>
        <label className="ad-field">
          {t("admin.reports.roleFilter")}
          <SelectControl className="ad-input" aria-label={t("admin.reports.roleFilter")} value={role} onChange={(event) => setRole(event.target.value as ActivityRoleFilter)}>
            <option value="all">{t("admin.reports.role.all")}</option>
            <option value="admins">{t("admin.reports.role.admins")}</option>
            <option value="members">{t("admin.reports.role.members")}</option>
          </SelectControl>
        </label>
        <label className="ad-field">
          {t("admin.reports.actorFilter")}
          <input className="ad-input" aria-label={t("admin.reports.actorFilter")} placeholder={t("admin.audit.personHint")} value={actorFilter} onChange={(event) => setActorFilter(event.target.value)} />
        </label>
        <label className="ad-field">
          {t("admin.reports.kindFilter")}
          <input className="ad-input" aria-label={t("admin.reports.kindFilter")} placeholder={t("admin.reports.kindHint")} value={kindFilter} onChange={(event) => setKindFilter(event.target.value)} />
        </label>
      </>}

      <div className="rp-toolbar-end">
        <button type="button" className="ad-button" disabled={loading} onClick={() => void load()}>{t("admin.reports.refresh")}</button>
        {tab === "activity" && (
          <button type="button" className="ad-button primary" disabled={exporting || loading} onClick={() => void exportActivityCsv()}>
            {t("admin.reports.exportCsv")}
          </button>
        )}
      </div>
    </div>

    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {loading && <LoadingBar label={t("admin.loading")}/>}

    {tab === "trends" && trends && !loading && (trends.suppressed
      ? <PrivateReport minimum={trends.minimumGroupSize}/>
      : !trends.totals || !trends.series
      ? trends.message ? <p className="ad-message" role="status">{trends.message}</p> : <LoadingBar label={t("admin.loading")}/>
      : <>
      <div className="rp-metrics" aria-label={t("admin.reports.summaryHeading")}>
        <div className="rp-metric"><span className="rp-metric-label">{t("admin.reports.metric.activeUsers")}</span><span className="rp-metric-value">{trends.totals.activeUsers}</span></div>
        <div className="rp-metric"><span className="rp-metric-label">{t("admin.reports.metric.totalEvents")}</span><span className="rp-metric-value">{trends.totals.totalEvents}</span></div>
        <div className="rp-metric"><span className="rp-metric-label">{t("admin.reports.metric.filesCreated")}</span><span className="rp-metric-value">{trends.totals.filesCreated}</span></div>
        <div className="rp-metric"><span className="rp-metric-label">{t("admin.reports.metric.filesShared")}</span><span className="rp-metric-value">{trends.totals.filesShared}</span></div>
        <div className="rp-metric"><span className="rp-metric-label">{t("admin.reports.metric.filesDownloaded")}</span><span className="rp-metric-value">{trends.totals.filesDownloaded}</span></div>
        <div className="rp-metric"><span className="rp-metric-label">{t("admin.reports.metric.meetingsHeld")}</span><span className="rp-metric-value">{trends.totals.meetingsHeld}</span></div>
        <div className="rp-metric"><span className="rp-metric-label">{t("admin.reports.metric.messagesSent")}</span><span className="rp-metric-value">{trends.totals.messagesSent}</span></div>
        <div className="rp-metric"><span className="rp-metric-label">{t("admin.reports.metric.signIns")}</span><span className="rp-metric-value">{trends.totals.signIns}</span></div>
        <div className="rp-metric"><span className="rp-metric-label">{t("admin.reports.metric.failedSignIns")}</span><span className="rp-metric-value">{trends.totals.failedSignIns}</span></div>
        <div className="rp-metric"><span className="rp-metric-label">{t("admin.reports.metric.aiRuns")}</span><span className="rp-metric-value">{trends.totals.aiRuns}</span></div>
        <div className="rp-metric"><span className="rp-metric-label">{t("admin.reports.metric.adminActions")}</span><span className="rp-metric-value">{trends.totals.adminActions}</span></div>
      </div>

      <section className="ad-section">
        <h2>{t("admin.reports.dailyHeading")}</h2>
        <div className="rp-scroll">
          <table className="ad-table ad-records" aria-label={t("admin.reports.dailyHeading")}>
            <thead>
              <tr>
                <th>{t("admin.reports.col.date")}</th>
                <th>{t("admin.reports.col.activity")}</th>
                <th>{t("admin.reports.metric.activeUsers")}</th>
                <th>{t("admin.reports.metric.filesCreated")}</th>
                <th>{t("admin.reports.metric.filesDownloaded")}</th>
                <th>{t("admin.reports.metric.signIns")}</th>
                <th>{t("admin.reports.metric.failedSignIns")}</th>
                <th>{t("admin.reports.metric.adminActions")}</th>
              </tr>
            </thead>
            <tbody>
              {trends.series.map((bucket) => {
                const width = Math.round((bucket.totalEvents / maxDayEvents) * 100);
                return (
                  <tr key={bucket.date}>
                    <td className="ad-record-title"><code className="ad-code">{bucket.date}</code></td>
                    <td className="rp-bar-cell">
                      <div className="rp-bar-wrap">
                        <div className="rp-bar-track"><div className="rp-bar-fill" style={{ width: `${width}%` }} /></div>
                        <span className="rp-pct">{bucket.totalEvents}</span>
                      </div>
                    </td>
                    <td data-label={t("admin.reports.metric.activeUsers")}>{bucket.activeUsers}</td>
                    <td data-label={t("admin.reports.metric.filesCreated")}>{bucket.filesCreated}</td>
                    <td data-label={t("admin.reports.metric.filesDownloaded")}>{bucket.filesDownloaded}</td>
                    <td data-label={t("admin.reports.metric.signIns")}>{bucket.signIns}</td>
                    <td data-label={t("admin.reports.metric.failedSignIns")}>{bucket.failedSignIns}</td>
                    <td data-label={t("admin.reports.metric.adminActions")}>{bucket.adminActions}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </>)}

    {tab === "apps" && apps && !loading && (
      <section className="ad-section">
        {apps.suppressed ? <PrivateReport minimum={apps.minimumGroupSize}/> : !apps.apps ? (
          apps.message ? <p className="ad-message" role="status">{apps.message}</p> : <LoadingBar label={t("admin.loading")}/>
        ) : <>
        <p className="ad-hint">{t("admin.reports.appsSummary", { active: apps.activeMembers ?? 0, total: apps.totalMembers })}</p>
        <div className="rp-scroll">
          <table className="ad-table ad-records" aria-label={t("admin.reports.tab.apps")}>
            <thead>
              <tr>
                <th>{t("admin.reports.col.app")}</th>
                <th>{t("admin.reports.metric.activeUsers")}</th>
                <th>{t("admin.reports.col.adoption")}</th>
                <th>{t("admin.reports.col.actions")}</th>
                <th>{t("admin.reports.col.refused")}</th>
                <th>{t("admin.reports.col.lastActivity")}</th>
                <th><span className="ad-hidden">{t("admin.reports.col.investigate")}</span></th>
              </tr>
            </thead>
            <tbody>
              {apps.apps.map((row) => {
                const pct = Math.round(row.adoptionRate * 100);
                return (
                  <tr key={row.app}>
                    <td className="ad-record-title">{t(`admin.reports.app.${row.app}`)}</td>
                    <td data-label={t("admin.reports.metric.activeUsers")}>{row.activeUsers}</td>
                    <td className="rp-bar-cell">
                      <div className="rp-bar-wrap">
                        <div className="rp-bar-track"><div className="rp-bar-fill" style={{ width: `${pct}%` }} /></div>
                        <span className="rp-pct">{pct}%</span>
                      </div>
                    </td>
                    <td data-label={t("admin.reports.col.actions")}>{row.totalActions}</td>
                    <td data-label={t("admin.reports.col.refused")}>{row.refusedActions}</td>
                    <td data-label={t("admin.reports.col.lastActivity")}>{formatDateTime(row.lastActivityAt)}</td>
                    <td><a className="rp-link" href={auditHref({ kind: APP_KIND_PREFIX[row.app] })}>{t("admin.reports.investigate")}</a></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        </>}
      </section>
    )}

    {tab === "activity" && activity && !loading && (
      <section className="ad-section">
        {activity.rows.length === 0 ? <p className="ad-message">{t("admin.reports.activityNone")}</p> : (
          <div className="rp-scroll">
            <table className="ad-table ad-records" aria-label={t("admin.reports.tab.activity")}>
              <thead>
                <tr>
                  <th>{t("admin.reports.col.actor")}</th>
                  <th>{t("admin.reports.col.role")}</th>
                  <th>{t("admin.reports.col.actions")}</th>
                  <th>{t("admin.reports.col.refused")}</th>
                  <th>{t("admin.reports.metric.adminActions")}</th>
                  <th>{t("admin.reports.col.appsUsed")}</th>
                  <th>{t("admin.reports.col.lastActivity")}</th>
                  <th><span className="ad-hidden">{t("admin.reports.col.investigate")}</span></th>
                </tr>
              </thead>
              <tbody>
                {activity.rows.map((row) => (
                  <tr key={row.actorId}>
                    <td className="ad-record-title">
                      <div><PersonChip id={row.actorId} name={row.actorName} size={22}/></div>
                      <code className="ad-code">{row.actorId}</code>
                    </td>
                    <td className="ad-record-status"><span className="rp-chip">{row.role}</span></td>
                    <td data-label={t("admin.reports.col.actions")}>{row.totalActions}</td>
                    <td data-label={t("admin.reports.col.refused")}>{row.refusedActions}</td>
                    <td data-label={t("admin.reports.metric.adminActions")}>{row.adminActions}</td>
                    <td data-label={t("admin.reports.col.appsUsed")}>
                      <div className="rp-chips">
                        {row.appsUsed.map((app) => <span key={app} className="rp-chip">{t(`admin.reports.app.${app}`)}</span>)}
                      </div>
                    </td>
                    <td data-label={t("admin.reports.col.lastActivity")}>{formatDateTime(row.lastActiveAt)}</td>
                    <td><a className="rp-link" href={auditHref({ actor: row.actorId })}>{t("admin.reports.investigate")}</a></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    )}
  </>;
}
