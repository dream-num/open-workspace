import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { displayDate } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useModelsConfigured } from "@open-workspace/client-core/account";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import { notifyEmergencyStopChanged } from "@open-workspace/client-core/EmergencyStopBanner";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { askSecretary } from "@open-workspace/client-core/surface";
import { TriangleAlert } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { adminPrivilegeIds, adminRoleCapabilities, type AdminMeResult } from "@open-workspace/core/admin-roles";
import {
  aiopsCapabilities, incidentSeverities, incidentStates,
  type EmergencyStopState, type Incident, type IncidentDiagnosisResult,
  type IncidentRemediationResult, type IncidentSeverity, type IncidentState,
  type PatrolRun, type RunbookEffectivenessStat,
} from "@open-workspace/core/aiops";
import "./incidents.css";

interface IncidentDetailResult {
  incident: Incident;
  runbookStats?: RunbookEffectivenessStat;
}

function stateBadgeClass(state: IncidentState): string {
  if (state === "open") return "ad-status refused";
  if (state === "investigating") return "ad-status task-queued";
  if (state === "mitigated") return "ad-status task-running";
  return "ad-status";
}

function checkBadgeClass(status: "ok" | "pass" | "warn" | "warning" | "fail" | "critical" | "skipped"): string {
  if (status === "fail" || status === "critical") return "aiops-badge danger";
  if (status === "warn" || status === "warning") return "aiops-badge warn";
  if (status === "skipped") return "aiops-badge";
  return "aiops-badge ok";
}

function checkStatusKey(status: "ok" | "pass" | "warn" | "warning" | "fail" | "critical" | "skipped"): string {
  if (status === "fail" || status === "critical") return "admin.aiops.check.fail";
  if (status === "warn" || status === "warning") return "admin.aiops.check.warn";
  if (status === "skipped") return "admin.aiops.check.skipped";
  return "admin.aiops.check.ok";
}

/**
 * Compact AIOps incidents and Emergency Stop summary shown on Admin Home (`#/admin`).
 */
export function IncidentsSummary() {
  const t = useT();
  const modelsConfigured = useModelsConfigured();
  const [incidents, setIncidents] = useState<Incident[]>();
  const [stopState, setStopState] = useState<EmergencyStopState>();

  useEffect(() => {
    let live = true;
    void Promise.all([
      capability<Incident[]>(aiopsCapabilities.incidentList.id, { limit: 5 }).catch(() => undefined),
      capability<EmergencyStopState>(aiopsCapabilities.emergencyStopGet.id, {}).catch(() => undefined),
    ]).then(([list, stop]) => {
      if (!live) return;
      if (list) setIncidents(list);
      if (stop) setStopState(stop);
    });
    return () => { live = false; };
  }, []);

  if (!incidents && !stopState) return null;
  const openIncidents = (incidents ?? []).filter((item) => item.state !== "resolved");

  return <section className={`aiops-card ${stopState?.active ? "active" : ""}`} aria-label={t("admin.aiops.homeTitle")} data-testid="admin-home-incidents">
    <div className="aiops-card-head">
      <div className="aiops-card-lead">
        <h2 className="aiops-card-title">
          <span className="aiops-card-name">
            {stopState?.active && <TriangleAlert size={18} aria-hidden="true"/>}
            <span>{t("admin.aiops.homeTitle")}</span>
          </span>
          {openIncidents.length > 0 && <span className="aiops-badge danger">{t("admin.aiops.openCount", { count: openIncidents.length })}</span>}
          {stopState?.active && <span className="aiops-badge danger">{t("admin.aiops.emergencyStop.activeBadge")}</span>}
        </h2>
        {stopState?.active && <p className="ad-hint">{t("admin.aiops.emergencyStop.activeSummary", { reason: stopState.reason || t("admin.aiops.emergencyStop.noReason") })}</p>}
        {openIncidents.length === 0 && <p className="ad-message">{t("admin.aiops.noOpenIncidents")}</p>}
      </div>
      <a className="ad-button" href="#/admin/p/console.alerts">{t("admin.aiops.openCenter")}</a>
    </div>
    {openIncidents.length > 0 && <ul className="aiops-list">
          {openIncidents.slice(0, 5).map((incident) => <li key={incident.id} className="aiops-list-item">
            <div className="aiops-item-main">
              <span className="aiops-item-title">
                <span className={`aiops-severity ${incident.severity}`}>{incident.severity.toUpperCase()}</span>{" "}
                {incident.title}
              </span>
              <span className="aiops-meta">
                <span>{t("admin.aiops.componentLabel", { component: incident.component })}</span>
                <span>{t("admin.aiops.evidenceCount", { count: incident.evidence.length })}</span>
                <span>{t("admin.aiops.runbookLabel", { skill: incident.runbookSkill })}</span>
              </span>
            </div>
            <div className="aiops-card-actions">
              {modelsConfigured && <button
                type="button"
                className="ad-button"
                onClick={() => askSecretary({
                  adminContext: { app: "admin", page: "home", openIncidentId: incident.id },
                  surfaceId: "#/admin",
                  prompt: t("admin.aiops.askSecretaryIncidentPrompt", { title: incident.title }),
                })}
              >
                <AgentEntryMark size={16}/>{t("admin.aiops.askSecretary")}
              </button>}
              <a className="ad-button" href={`#/admin/p/console.alerts?incident=${encodeURIComponent(incident.id)}`}>{t("admin.aiops.inspect")}</a>
            </div>
          </li>)}
        </ul>}
  </section>;
}

/**
 * Full AIOps Incidents, Daily Patrol & Org-Wide Emergency Stop workspace inside Alert Center.
 */
export function IncidentsSection({ onOpenIncident }: { onOpenIncident?: (incidentId?: string) => void }) {
  const t = useT();
  const locale = useLocale();
  const modelsConfigured = useModelsConfigured();
  const [standing, setStanding] = useState<AdminMeResult>();
  const [stopState, setStopState] = useState<EmergencyStopState>();
  const [incidents, setIncidents] = useState<Incident[]>();
  const [patrols, setPatrols] = useState<PatrolRun[]>();
  const [stateFilter, setStateFilter] = useState<"" | IncidentState>("");
  const [severityFilter, setSeverityFilter] = useState<"" | IncidentSeverity>("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [notice, setNotice] = useState("");

  // Emergency Stop activation dialog state
  const [activatingStop, setActivatingStop] = useState(false);
  const [stopReason, setStopReason] = useState("");

  // Open incident detail + diagnosis dialog
  const [detail, setDetail] = useState<IncidentDetailResult>();
  const [diagnosis, setDiagnosis] = useState<IncidentDiagnosisResult>();
  const [remediatingStep, setRemediatingStep] = useState<string>();
  const openedHashIncidentRef = useRef<string | undefined>(undefined);
  const inspectedIncident = useRef<string | undefined>(undefined);

  function closeIncident() {
    inspectedIncident.current = undefined;
    setDetail(undefined);
    setDiagnosis(undefined);
  }

  const formatDateTime = useCallback(
    (ms: number) => displayDate(ms, locale, { dateStyle: "medium", timeStyle: "short" }),
    [locale],
  );

  const canToggleEmergencyStop = Boolean(
    standing?.isUnrestrictedAdmin
    || standing?.orgWidePrivileges.includes(adminPrivilegeIds.adminEmergencyStopManage)
    || standing?.orgWidePrivileges.includes(adminPrivilegeIds.adminSecurityManage),
  );

  const load = useCallback(async () => {
    setLoading(true);
    setFailure("");
    try {
      const [me, stop, list, patrolList] = await Promise.all([
        capability<AdminMeResult>(adminRoleCapabilities.me.id, {}).catch(() => undefined),
        capability<EmergencyStopState>(aiopsCapabilities.emergencyStopGet.id, {}).catch(() => undefined),
        capability<Incident[]>(aiopsCapabilities.incidentList.id, {
          ...(stateFilter ? { state: stateFilter } : {}),
          ...(severityFilter ? { severity: severityFilter } : {}),
          limit: 100,
        }),
        capability<PatrolRun[]>(aiopsCapabilities.patrolList.id, { limit: 10 }).catch(() => [] as PatrolRun[]),
      ]);
      if (me) setStanding(me);
      if (stop) setStopState(stop);
      setIncidents(list);
      setPatrols(patrolList);
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setLoading(false);
    }
  }, [stateFilter, severityFilter]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    onOpenIncident?.(detail?.incident.id);
  }, [detail?.incident.id, onOpenIncident]);

  async function submitActivateStop(event: FormEvent) {
    event.preventDefault();
    if (!stopReason.trim()) return;
    setBusy(true);
    setFailure("");
    setNotice("");
    try {
      const next = await capability<EmergencyStopState>(aiopsCapabilities.emergencyStopActivate.id, { reason: stopReason.trim() });
      setStopState(next);
      setActivatingStop(false);
      setStopReason("");
      setNotice(t("admin.aiops.emergencyStop.activatedNotice"));
      notifyEmergencyStopChanged();
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  async function liftStop() {
    setBusy(true);
    setFailure("");
    setNotice("");
    try {
      const next = await capability<EmergencyStopState>(aiopsCapabilities.emergencyStopLift.id, { note: "Lifted from Admin Alert Center" });
      setStopState(next);
      setNotice(t("admin.aiops.emergencyStop.liftedNotice"));
      notifyEmergencyStopChanged();
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  async function runPatrolNow() {
    setBusy(true);
    setFailure("");
    setNotice("");
    try {
      const run = await capability<PatrolRun>(aiopsCapabilities.patrolRun.id, {});
      setNotice(run.status === "paused_emergency_stop"
        ? t("admin.aiops.patrol.pausedNotice")
        : t("admin.aiops.patrol.ranNotice", { count: run.incidentsOpened, predictions: run.predictions.length }));
      await load();
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  const openIncidentDetail = useCallback(async (id: string) => {
    inspectedIncident.current = id;
    setBusy(true);
    setFailure("");
    try {
      const [fetched, diag] = await Promise.all([
        capability<IncidentDetailResult>(aiopsCapabilities.incidentGet.id, { id }),
        capability<IncidentDiagnosisResult>(aiopsCapabilities.incidentDiagnose.id, { id }),
      ]);
      // A refresh finishing after Cancel must not bring the modal back over the incident list.
      if (inspectedIncident.current !== id) return;
      setDetail(fetched);
      setDiagnosis(diag);
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    const inspectHashQuery = () => {
      if (typeof window === "undefined") return;
      const hash = window.location.hash;
      const qIdx = hash.indexOf("?");
      if (qIdx < 0) return;
      const params = new URLSearchParams(hash.slice(qIdx + 1));
      const targetId = params.get("incident")?.trim();
      if (targetId && openedHashIncidentRef.current !== targetId) {
        openedHashIncidentRef.current = targetId;
        void openIncidentDetail(targetId);
      }
    };
    inspectHashQuery();
    window.addEventListener("hashchange", inspectHashQuery);
    return () => window.removeEventListener("hashchange", inspectHashQuery);
  }, [openIncidentDetail]);

  async function acknowledgeIncident(id: string) {
    setBusy(true);
    setFailure("");
    setNotice("");
    try {
      await capability<Incident>(aiopsCapabilities.incidentAcknowledge.id, { id });
      setNotice(t("admin.aiops.acknowledgedNotice"));
      await load();
      if (inspectedIncident.current === id) await openIncidentDetail(id);
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  async function resolveIncident(id: string) {
    setBusy(true);
    setFailure("");
    setNotice("");
    try {
      await capability<Incident>(aiopsCapabilities.incidentResolve.id, { id });
      setNotice(t("admin.aiops.resolvedNotice"));
      await load();
      if (inspectedIncident.current === id) closeIncident();
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  async function executeRemediation(incidentId: string, stepId: string) {
    setRemediatingStep(stepId);
    setFailure("");
    setNotice("");
    try {
      const result = await capability<IncidentRemediationResult>(aiopsCapabilities.incidentRemediate.id, {
        id: incidentId,
        stepId,
        confirmed: true,
      });
      setNotice(result.verified
        ? t("admin.aiops.remediate.verifiedNotice")
        : t("admin.aiops.remediate.failedNotice"));
      await load();
      if (inspectedIncident.current === incidentId) await openIncidentDetail(incidentId);
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setRemediatingStep(undefined);
    }
  }

  const latestPatrol = patrols?.[0];

  return <section className="ad-section" aria-label={t("admin.aiops.sectionTitle")} data-testid="aiops-incidents-section">
    {/* 1. Org-wide Emergency Stop Control */}
    <div className={`aiops-card ${stopState?.active ? "active" : ""}`} data-testid="emergency-stop-card">
      <div className="aiops-card-head">
        <div className="aiops-card-lead">
          <h2 className="aiops-card-title">
            <span className="aiops-card-name">
              <TriangleAlert size={20} aria-hidden="true"/>
              <span>{t("admin.aiops.emergencyStop.title")}</span>
            </span>
            <span className={`aiops-badge ${stopState?.active ? "danger" : "ok"}`} data-testid="emergency-stop-status">
              {stopState?.active ? t("admin.aiops.emergencyStop.activeBadge") : t("admin.aiops.emergencyStop.inactiveBadge")}
            </span>
          </h2>
          <p className="ad-hint">{t("admin.aiops.emergencyStop.lead")}</p>
        </div>
        <div className="aiops-card-actions">
          {canToggleEmergencyStop && !stopState?.active && (
            <button
              type="button"
              className="ad-button aiops-button-danger"
              disabled={busy}
              data-testid="emergency-stop-activate-btn"
              onClick={() => { setStopReason(""); setActivatingStop(true); }}
            >
              {t("admin.aiops.emergencyStop.activate")}
            </button>
          )}
          {canToggleEmergencyStop && stopState?.active && (
            <button
              type="button"
              className="ad-button primary"
              disabled={busy}
              data-testid="emergency-stop-lift-btn"
              onClick={() => void liftStop()}
            >
              {t("admin.aiops.emergencyStop.lift")}
            </button>
          )}
        </div>
      </div>
      {stopState?.active && (
        <div className="aiops-meta">
          <span><strong>{t("admin.aiops.emergencyStop.reasonLabel")}:</strong> {stopState.reason || t("admin.aiops.emergencyStop.noReason")}</span>
          {stopState.activatedAt && <span>{t("admin.aiops.emergencyStop.activatedAt", { time: formatDateTime(stopState.activatedAt) })}</span>}
        </div>
      )}
      {!canToggleEmergencyStop && <p className="ad-hint">{t("admin.aiops.emergencyStop.restrictedHint")}</p>}
    </div>

    {/* 2. Correlated Incidents */}
    <h2>{t("admin.aiops.sectionTitle")}</h2>
    <p className="ad-lead">{t("admin.aiops.sectionLead")}</p>
    {!modelsConfigured && (
      <p className="ad-message" role="status" data-testid="aiops-no-model-notice">{t("admin.aiops.noModelNotice")}</p>
    )}

    <div className="al-toolbar">
      <label className="ad-field">
        {t("admin.aiops.state")}
        <SelectControl className="ad-input" aria-label={t("admin.aiops.state")} value={stateFilter} onChange={(event) => setStateFilter(event.target.value as "" | IncidentState)}>
          <option value="">{t("admin.aiops.anyState")}</option>
          {incidentStates.map((state) => <option key={state} value={state}>{t(`admin.aiops.state.${state}`)}</option>)}
        </SelectControl>
      </label>
      <label className="ad-field">
        {t("admin.aiops.severity")}
        <SelectControl className="ad-input" aria-label={t("admin.aiops.severity")} value={severityFilter} onChange={(event) => setSeverityFilter(event.target.value as "" | IncidentSeverity)}>
          <option value="">{t("admin.aiops.anySeverity")}</option>
          {incidentSeverities.map((severity) => <option key={severity} value={severity}>{severity.toUpperCase()}</option>)}
        </SelectControl>
      </label>
      <div className="al-toolbar-end">
        <button type="button" className="ad-button" disabled={busy || loading} onClick={() => void load()}>{t("admin.alerts.refresh")}</button>
        <button type="button" className="ad-button primary" disabled={busy} data-testid="run-patrol-btn" onClick={() => void runPatrolNow()}>
          {t("admin.aiops.patrol.run")}
        </button>
      </div>
    </div>

    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {notice && <p className="ad-message" role="status">{notice}</p>}
    {loading && !incidents && <p className="ad-message" role="status">{t("admin.loading")}</p>}

    {incidents && (incidents.length === 0 ? <p className="ad-message">{t("admin.aiops.none")}</p> : (
      <div className="al-scroll">
        <table className="ad-table" aria-label={t("admin.aiops.sectionTitle")}>
          <thead>
            <tr>
              <th>{t("admin.aiops.severity")}</th>
              <th>{t("admin.aiops.incident")}</th>
              <th>{t("admin.aiops.privilege")}</th>
              <th>{t("admin.aiops.state")}</th>
              <th>{t("admin.aiops.updated")}</th>
              <th>{t("admin.alerts.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {incidents.map((incident) => (
              <tr key={incident.id} data-incident-id={incident.id}>
                <td><span className={`aiops-severity ${incident.severity}`}>{incident.severity.toUpperCase()}</span></td>
                <td>
                  <div className="al-title">{incident.title}</div>
                  {incident.diagnosisSummary && <p className="al-summary">{incident.diagnosisSummary}</p>}
                  <div className="aiops-meta">
                    <span>{t("admin.aiops.componentLabel", { component: incident.component })}</span>
                    <span>{t("admin.aiops.runbookLabel", { skill: incident.runbookSkill })}</span>
                    <span>{t("admin.aiops.evidenceCount", { count: incident.evidence.length })}</span>
                  </div>
                </td>
                <td><code className="ad-code">{incident.requiredPrivilege}</code></td>
                <td><span className={stateBadgeClass(incident.state)}>{t(`admin.aiops.state.${incident.state}`)}</span></td>
                <td>{formatDateTime(incident.updatedAt)}</td>
                <td>
                  <div className="al-row-actions">
                    <button type="button" className="ad-button" disabled={busy} onClick={() => void openIncidentDetail(incident.id)}>
                      {t("admin.aiops.inspect")}
                    </button>
                    {incident.state === "open" && (
                      <button type="button" className="ad-button" disabled={busy} onClick={() => void acknowledgeIncident(incident.id)}>
                        {t("admin.aiops.acknowledge")}
                      </button>
                    )}
                    {incident.state !== "resolved" && (
                      <button type="button" className="ad-button" disabled={busy} onClick={() => void resolveIncident(incident.id)}>
                        {t("admin.aiops.resolve")}
                      </button>
                    )}
                    {modelsConfigured && <button
                      type="button"
                      className="ad-button"
                      onClick={() => askSecretary({
                        adminContext: { app: "admin", page: "console.alerts", openIncidentId: incident.id },
                        surfaceId: "#/admin/p/console.alerts",
                        prompt: t("admin.aiops.askSecretaryIncidentPrompt", { title: incident.title }),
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

    {/* 3. Latest Daily Patrol & Predictions */}
    {latestPatrol && (
      <div className="aiops-card" style={{ marginTop: 16 }} data-testid="latest-patrol-card">
        <div className="aiops-card-head">
          <h3 className="aiops-card-title">
            {t("admin.aiops.patrol.latestTitle")}
            <span className={`aiops-badge ${latestPatrol.status === "paused_emergency_stop" || latestPatrol.status === "warnings" ? "warn" : latestPatrol.status === "incidents_opened" ? "danger" : "ok"}`}>
              {t(`admin.aiops.patrol.status.${latestPatrol.status}`)}
            </span>
          </h3>
          <span className="ad-hint">{formatDateTime(latestPatrol.ranAt)}</span>
        </div>
        {latestPatrol.predictions.length > 0 && (
          <ul className="aiops-checks">
            {latestPatrol.predictions.map((pred, idx) => (
              <li key={idx} className="aiops-check-row">
                <span className={`aiops-severity ${pred.severity}`}>{pred.severity.toUpperCase()}</span>
                <span><strong>{pred.summary}</strong></span>
                {pred.projectedAt && <span className="ad-hint">({pred.projectedAt})</span>}
                <code className="ad-code">{pred.requiredPrivilege}</code>
              </li>
            ))}
          </ul>
        )}
        {latestPatrol.checks.length > 0 && (
          <ul className="aiops-checks">
            {latestPatrol.checks.map((check) => (
              <li key={check.id} className="aiops-check-row">
                <span className={checkBadgeClass(check.status)}>{t(checkStatusKey(check.status))}</span>
                <span><strong>{check.title}</strong></span>
                <span>{check.summary}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    )}

    {/* Activate Emergency Stop Dialog */}
    {activatingStop && (
      <Dialog title={t("admin.aiops.emergencyStop.dialogTitle")} onClose={() => setActivatingStop(false)}>
        <p className="al-summary">{t("admin.aiops.emergencyStop.dialogLead")}</p>
        <form className="al-form" onSubmit={(event) => void submitActivateStop(event)}>
          <label className="ad-field">
            {t("admin.aiops.emergencyStop.reasonLabel")}
            <textarea
              className="ad-input"
              required
              autoFocus
              aria-label={t("admin.aiops.emergencyStop.reasonLabel")}
              placeholder={t("admin.aiops.emergencyStop.reasonPlaceholder")}
              value={stopReason}
              onChange={(event) => setStopReason(event.target.value)}
            />
          </label>
          <div className="al-dialog-actions">
            <button type="button" className="ad-button" onClick={() => setActivatingStop(false)}>{t("admin.cancel")}</button>
            <button type="submit" className="ad-button aiops-button-danger" disabled={busy || !stopReason.trim()} data-testid="emergency-stop-confirm-btn">
              {t("admin.aiops.emergencyStop.confirmActivate")}
            </button>
          </div>
        </form>
      </Dialog>
    )}

    {/* Incident Detail, Diagnosis & Confirmed Remediation Dialog */}
    {detail && (
      <Dialog title={detail.incident.title} onClose={closeIncident}>
        <dl className="al-detail-list">
          <dt>{t("admin.aiops.severity")}</dt><dd><span className={`aiops-severity ${detail.incident.severity}`}>{detail.incident.severity.toUpperCase()}</span></dd>
          <dt>{t("admin.aiops.state")}</dt><dd>{t(`admin.aiops.state.${detail.incident.state}`)}</dd>
          <dt>{t("admin.aiops.component")}</dt><dd><code className="ad-code">{detail.incident.component}</code></dd>
          <dt>{t("admin.aiops.privilege")}</dt><dd><code className="ad-code">{detail.incident.requiredPrivilege}</code></dd>
          <dt>{t("admin.aiops.runbook")}</dt><dd><code className="ad-code">{detail.incident.runbookSkill}</code></dd>
          {detail.runbookStats && <>
            <dt>{t("admin.aiops.runbookStats")}</dt>
            <dd>
              {t("admin.aiops.runbookStatsSummary", {
                attempts: detail.runbookStats.attempts,
                successes: detail.runbookStats.successes,
                failures: detail.runbookStats.failures,
              })}
              {detail.runbookStats.revisionProposedAt && (
                <>{" "}<span className="aiops-badge warn">{t("admin.aiops.revisionProposed")}</span></>
              )}
            </dd>
          </>}
        </dl>

        <h3 className="aiops-subhead">{t("admin.aiops.evidenceHeading", { count: detail.incident.evidence.length })}</h3>
        <ul className="aiops-checks">
          {detail.incident.evidence.map((ev, index) => (
            <li key={index} className="aiops-check-row">
              <code className="ad-code">{ev.source}</code>
              <span>{ev.summary}</span>
            </li>
          ))}
        </ul>

        {diagnosis && <>
          <h3 className="aiops-subhead">{t("admin.aiops.diagnosisHeading")}</h3>
          {diagnosis.incident.diagnosisSummary && <p className="al-summary">{diagnosis.incident.diagnosisSummary}</p>}
          {(!modelsConfigured || diagnosis.modelConfigured === false || diagnosis.secretaryDiagnosisAvailable === false) && (
            <p className="ad-message" role="status" data-testid="aiops-diagnosis-no-model-notice">
              {t("admin.aiops.noModelNotice")}
            </p>
          )}
          <ul className="aiops-checks">
            {diagnosis.readOnlyChecks.map((check) => (
              <li key={check.id} className="aiops-check-row">
                <span className={checkBadgeClass(check.status)}>{t(checkStatusKey(check.status))}</span>
                <span><strong>{check.title}</strong></span>
                <span>{check.summary}</span>
              </li>
            ))}
          </ul>

          {diagnosis.proposedPlan.length > 0 && <>
            <h3 className="aiops-subhead">{t("admin.aiops.remediationsHeading")}</h3>
            <p className="ad-hint">{t("admin.aiops.remediationsLead")}</p>
            {diagnosis.proposedPlan.map((step) => (
              <div key={step.stepId} className="aiops-plan-card">
                <div className="aiops-plan-head">
                  <strong>{step.title}</strong>
                  <button
                    type="button"
                    className="ad-button primary"
                    disabled={Boolean(stopState?.active) || remediatingStep !== undefined || detail.incident.state === "resolved"}
                    title={stopState?.active ? t("admin.aiops.remediate.blockedByStop") : undefined}
                    onClick={() => void executeRemediation(detail.incident.id, step.stepId)}
                  >
                    {t("admin.aiops.remediate.confirmStep")}
                  </button>
                </div>
                <p className="al-summary">{step.effectPreview}</p>
                <p className="ad-hint">{t("admin.aiops.remediate.verifyLabel", { check: step.verifyCheck })}</p>
              </div>
            ))}
          </>}
        </>}

        <div className="al-dialog-actions">
          {modelsConfigured && <button
            type="button"
            className="ad-button"
            onClick={() => {
              askSecretary({
                adminContext: { app: "admin", page: "console.alerts", openIncidentId: detail.incident.id },
                surfaceId: "#/admin/p/console.alerts",
                prompt: t("admin.aiops.askSecretaryIncidentPrompt", { title: detail.incident.title }),
              });
            }}
          >
            <AgentEntryMark size={16}/>{t("admin.aiops.askSecretary")}
          </button>}
          <button type="button" className="ad-button" onClick={closeIncident}>{t("admin.cancel")}</button>
        </div>
      </Dialog>
    )}
  </section>;
}
