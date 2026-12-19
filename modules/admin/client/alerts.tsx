import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { displayDate } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useModelsConfigured } from "@open-workspace/client-core/account";
import { holdsPrivilege, useAdminGrants } from "@open-workspace/client-core/admin";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { askSecretary, provideAdminSurface } from "@open-workspace/client-core/surface";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { adminPrivilegeIds } from "@open-workspace/core/admin-privileges";
import {
  securityAlertCapabilities, securityAlertKinds, securityAlertSeverities, securityAlertStatuses,
  type AlertEvaluationResult, type SecurityAlert, type SecurityAlertKind,
  type SecurityAlertSeverity, type SecurityAlertStatus,
} from "@open-workspace/core/admin-reports";
import { IncidentsSection } from "./incidents";
import "./alerts.css";

/*
 * Security › Alert center (BP16): lists organization security alerts, evaluates recent audit records
 * on demand, triages alerts (acknowledge / resolve / dismiss with assignee & resolution note), and
 * links directly to filtered Audit and investigation views.
 */

function statusClass(status: SecurityAlertStatus): string {
  if (status === "open") return "ad-status refused";
  if (status === "acknowledged") return "ad-status task-queued";
  if (status === "resolved") return "ad-status";
  return "ad-status task-cancelled";
}

function investigationHref(alert: SecurityAlert): string {
  const params = new URLSearchParams();
  if (alert.auditFilter.kind) params.set("kind", alert.auditFilter.kind);
  if (alert.auditFilter.actor) params.set("actor", alert.auditFilter.actor);
  if (alert.auditFilter.resource) params.set("resource", alert.auditFilter.resource);
  if (alert.auditFilter.outcome) params.set("outcome", alert.auditFilter.outcome);
  const query = params.toString();
  return query ? `#/admin/p/console.audit/q?${query}` : "#/admin/p/console.audit";
}

export default function AlertCenter() {
  const t = useT();
  const locale = useLocale();
  const modelsConfigured = useModelsConfigured();
  const grants = useAdminGrants();
  // A role may handle incidents and not the security alerts behind them.
  const readsAlerts = !grants || holdsPrivilege(grants, adminPrivilegeIds.adminSecurityManage);
  const [alerts, setAlerts] = useState<SecurityAlert[]>();
  const [statusFilter, setStatusFilter] = useState<"" | SecurityAlertStatus>("");
  const [severityFilter, setSeverityFilter] = useState<"" | SecurityAlertSeverity>("");
  const [kindFilter, setKindFilter] = useState<"" | SecurityAlertKind>("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [notice, setNotice] = useState("");
  const [selected, setSelected] = useState<SecurityAlert>();
  const [openIncidentId, setOpenIncidentId] = useState<string>();
  const [triageStatus, setTriageStatus] = useState<SecurityAlertStatus>("acknowledged");
  const [assignee, setAssignee] = useState("");
  const [resolutionNote, setResolutionNote] = useState("");

  useEffect(() => provideAdminSurface({
    app: "admin",
    page: "console.alerts",
    ...(openIncidentId ? { openIncidentId } : {}),
    ...(selected ? { openAlertId: selected.id } : {}),
  }, "#/admin/p/console.alerts", "editor"), [openIncidentId, selected]);

  const formatDateTime = useCallback(
    (ms: number) => displayDate(ms, locale, { dateStyle: "medium", timeStyle: "short" }),
    [locale],
  );

  const load = useCallback(async () => {
    setLoading(true);
    setFailure("");
    try {
      const found = await capability<SecurityAlert[]>(securityAlertCapabilities.list.id, {
        ...(statusFilter ? { status: statusFilter } : {}),
        ...(severityFilter ? { severity: severityFilter } : {}),
        ...(kindFilter ? { kind: kindFilter } : {}),
        limit: 100,
      });
      setAlerts(found);
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setLoading(false);
    }
  }, [statusFilter, severityFilter, kindFilter]);

  useEffect(() => { if (readsAlerts) void load(); }, [load, readsAlerts]);

  async function evaluateNow() {
    setBusy(true);
    setFailure("");
    setNotice("");
    try {
      const result = await capability<AlertEvaluationResult>(securityAlertCapabilities.evaluate.id, { windowMinutes: 60 });
      setNotice(t("admin.alerts.evaluatedNotice", { count: result.raised.length, open: result.totalOpen }));
      await load();
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  function openTriage(alert: SecurityAlert) {
    setSelected(alert);
    setTriageStatus(alert.status === "open" ? "acknowledged" : alert.status);
    setAssignee(alert.assignee ?? "");
    setResolutionNote(alert.resolutionNote ?? "");
    setFailure("");
    setNotice("");
  }

  async function saveTriage(event: FormEvent) {
    event.preventDefault();
    if (!selected) return;
    setBusy(true);
    setFailure("");
    setNotice("");
    try {
      await capability<SecurityAlert>(securityAlertCapabilities.update.id, {
        id: selected.id,
        status: triageStatus,
        assignee,
        resolutionNote,
      });
      setSelected(undefined);
      setNotice(t("admin.alerts.updatedNotice"));
      await load();
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return <>
    <h1>{t("admin.alerts.title")}</h1>
    <p className="ad-lead">{t("admin.alerts.lead")}</p>

    <IncidentsSection onOpenIncident={setOpenIncidentId}/>

    {readsAlerts && <section className="ad-section" aria-label={t("admin.alerts.securityHeading")}>
    <h2>{t("admin.alerts.securityHeading")}</h2>
    <div className="al-toolbar">
      <label className="ad-field">
        {t("admin.alerts.status")}
        <SelectControl className="ad-input" aria-label={t("admin.alerts.status")} value={statusFilter} onChange={(event) => setStatusFilter(event.target.value as "" | SecurityAlertStatus)}>
          <option value="">{t("admin.alerts.anyStatus")}</option>
          {securityAlertStatuses.map((status) => <option key={status} value={status}>{t(`admin.alerts.status.${status}`)}</option>)}
        </SelectControl>
      </label>
      <label className="ad-field">
        {t("admin.alerts.severity")}
        <SelectControl className="ad-input" aria-label={t("admin.alerts.severity")} value={severityFilter} onChange={(event) => setSeverityFilter(event.target.value as "" | SecurityAlertSeverity)}>
          <option value="">{t("admin.alerts.anySeverity")}</option>
          {securityAlertSeverities.map((severity) => <option key={severity} value={severity}>{t(`admin.alerts.severity.${severity}`)}</option>)}
        </SelectControl>
      </label>
      <label className="ad-field">
        {t("admin.alerts.kind")}
        <SelectControl className="ad-input" aria-label={t("admin.alerts.kind")} value={kindFilter} onChange={(event) => setKindFilter(event.target.value as "" | SecurityAlertKind)}>
          <option value="">{t("admin.alerts.anyKind")}</option>
          {securityAlertKinds.map((kind) => <option key={kind} value={kind}>{t(`admin.alerts.kind.${kind}`)}</option>)}
        </SelectControl>
      </label>
      <div className="al-toolbar-end">
        <button type="button" className="ad-button" disabled={busy || loading} onClick={() => void load()}>{t("admin.alerts.refresh")}</button>
        <button type="button" className="ad-button primary" disabled={busy} onClick={() => void evaluateNow()}>{t("admin.alerts.evaluate")}</button>
      </div>
    </div>

    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {notice && <p className="ad-message" role="status">{notice}</p>}
    {loading && !alerts && <LoadingBar label={t("admin.loading")}/>}

    {alerts && (alerts.length === 0 ? <p className="ad-message">{t("admin.alerts.none")}</p> : (
      <div className="al-scroll">
        <table className="ad-table ad-records" aria-label={t("admin.alerts.title")}>
          <thead>
            <tr>
              <th>{t("admin.alerts.severity")}</th>
              <th>{t("admin.alerts.alert")}</th>
              <th>{t("admin.alerts.status")}</th>
              <th>{t("admin.alerts.events")}</th>
              <th>{t("admin.alerts.lastSeen")}</th>
              <th>{t("admin.alerts.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {alerts.map((alert) => (
              <tr key={alert.id}>
                <td className="ad-record-status"><span className={`al-severity ${alert.severity}`}>{t(`admin.alerts.severity.${alert.severity}`)}</span></td>
                <td className="ad-record-title">
                  <div className="al-title">{alert.title}</div>
                  <p className="al-summary">{alert.summary}</p>
                  {alert.assignee && <p className="ad-hint">{t("admin.alerts.assignedTo", { assignee: alert.assignee })}</p>}
                </td>
                <td data-label={t("admin.alerts.status")}><span className={statusClass(alert.status)}>{t(`admin.alerts.status.${alert.status}`)}</span></td>
                <td data-label={t("admin.alerts.events")}>{alert.eventCount}</td>
                <td data-label={t("admin.alerts.lastSeen")}>{formatDateTime(alert.lastSeenAt)}</td>
                <td>
                  <div className="al-row-actions">
                    <button type="button" className="ad-button" onClick={() => openTriage(alert)}>{t("admin.alerts.triage")}</button>
                    <a className="ad-button" href={investigationHref(alert)}>{t("admin.alerts.investigate")}</a>
                    {modelsConfigured && <button
                      type="button"
                      className="ad-button"
                      onClick={() => askSecretary({
                        adminContext: { app: "admin", page: "console.alerts", openAlertId: alert.id },
                        surfaceId: "#/admin/p/console.alerts",
                        prompt: t("admin.aiops.askSecretaryAlertPrompt", { title: alert.title }),
                      })}
                    >
                      <AgentEntryMark size={16}/>{t("admin.aiops.askSecretary")}
                    </button>}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    ))}
    </section>}

    {selected && (
      <Dialog title={selected.title} onClose={() => setSelected(undefined)}>
        <p className="al-summary">{selected.summary}</p>
        <dl className="al-detail-list">
          <dt>{t("admin.alerts.severity")}</dt><dd>{t(`admin.alerts.severity.${selected.severity}`)}</dd>
          <dt>{t("admin.alerts.kind")}</dt><dd>{t(`admin.alerts.kind.${selected.kind}`)}</dd>
          <dt>{t("admin.alerts.events")}</dt><dd>{selected.eventCount}</dd>
          {selected.actorId && <><dt>{t("admin.alerts.actor")}</dt><dd><PersonChip id={selected.actorId} name={selected.actorName} size={22}/> <code className="ad-code">{selected.actorId}</code></dd></>}
          {selected.resourceId && <><dt>{t("admin.alerts.resource")}</dt><dd><code className="ad-code">{selected.resourceId}</code></dd></>}
          <dt>{t("admin.alerts.firstSeen")}</dt><dd>{formatDateTime(selected.firstSeenAt)}</dd>
          <dt>{t("admin.alerts.lastSeen")}</dt><dd>{formatDateTime(selected.lastSeenAt)}</dd>
        </dl>
        <form className="ad-edit" onSubmit={(event) => void saveTriage(event)}>
          <label className="ad-field">
            {t("admin.alerts.triageStatus")}
            <SelectControl className="ad-input" aria-label={t("admin.alerts.triageStatus")} value={triageStatus} onChange={(event) => setTriageStatus(event.target.value as SecurityAlertStatus)}>
              {securityAlertStatuses.map((status) => <option key={status} value={status}>{t(`admin.alerts.status.${status}`)}</option>)}
            </SelectControl>
          </label>
          <label className="ad-field">
            {t("admin.alerts.assignee")}
            <input className="ad-input" aria-label={t("admin.alerts.assignee")} placeholder={t("admin.alerts.assigneeHint")} value={assignee} onChange={(event) => setAssignee(event.target.value)} />
          </label>
          <label className="ad-field">
            {t("admin.alerts.resolutionNote")}
            <textarea className="ad-input" aria-label={t("admin.alerts.resolutionNote")} placeholder={t("admin.alerts.resolutionNoteHint")} value={resolutionNote} onChange={(event) => setResolutionNote(event.target.value)} />
          </label>
          <div className="al-dialog-actions">
            {modelsConfigured && <button
              type="button"
              className="ad-button"
              onClick={() => askSecretary({
                adminContext: { app: "admin", page: "console.alerts", openAlertId: selected.id },
                surfaceId: "#/admin/p/console.alerts",
                prompt: t("admin.aiops.askSecretaryAlertPrompt", { title: selected.title }),
              })}
            >
              <AgentEntryMark size={16}/>{t("admin.aiops.askSecretary")}
            </button>}
            <a className="ad-button" href={investigationHref(selected)} onClick={() => setSelected(undefined)}>{t("admin.alerts.openAudit")}</a>
            <button type="button" className="ad-button" onClick={() => setSelected(undefined)}>{t("admin.cancel")}</button>
            <button type="submit" className="ad-button primary" disabled={busy}>{t("admin.save")}</button>
          </div>
        </form>
      </Dialog>
    )}
  </>;
}
