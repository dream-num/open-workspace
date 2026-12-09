import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useSession } from "@open-workspace/client-core/account";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { adminPrivilegeIds, type AdminMeResult } from "@open-workspace/core/admin-roles";
import { administers } from "@open-workspace/core/organization";
import {
  STAGE_TIME_CLASSES,
  type GradedOutcomeSummary,
  type ProcessStageSummary,
  type StageTimeClass,
} from "@open-workspace/core/outcomes-stages";
import type { ModelCallTraceRecord, ProcessCatalogEntry, ProcessOutcomeMetrics } from "@open-workspace/core/process-ops";
import "./models.css";

interface DeptSummary { id: string; name: string; displayPath?: string }
interface ProcessMapNode {
  id: string;
  name: string;
  app: string;
  avgDurationMs: number;
  hasAi: boolean;
  aiTaskId?: string;
  aiTaskName?: string;
  aiCalls: number;
  aiCostUsd: number;
  qualityScore?: number;
  isSlowest: boolean;
}
interface ProcessMapResponse {
  process: ProcessCatalogEntry;
  suppressed: boolean;
  minimumGroupSize: number;
  headcount: number;
  message?: string;
  nodes?: ProcessMapNode[];
  edges?: { from: string; to: string; count: number }[];
  slowestStep?: ProcessMapNode;
  aiTasks?: { stepId: string; stepName: string; taskId: string; taskName: string; calls: number; totalCostUsd: number; qualityScore: number }[];
  metrics?: ProcessOutcomeMetrics;
  stageBreakdown?: ProcessStageSummary;
  gradedOutcomes?: GradedOutcomeSummary;
}

export default function ProcessesPage(_props: AdminPageProps) {
  const t = useT();
  const locale = useLocale();
  const principal = useSession()?.principal;
  const deployment = Boolean(principal?.scopes.includes("admin"));
  const [adminMe, setAdminMe] = useState<AdminMeResult | null | undefined>(undefined);
  const [processes, setProcesses] = useState<ProcessCatalogEntry[]>([]);
  const [departments, setDepartments] = useState<DeptSummary[]>([]);
  const [selectedSlug, setSelectedSlug] = useState("");
  const [selectedDeptId, setSelectedDeptId] = useState("");
  const [mapData, setMapData] = useState<ProcessMapResponse>();
  const [sloYield, setSloYield] = useState("");
  const [sloCycleHours, setSloCycleHours] = useState("");
  const [sloOverdueShare, setSloOverdueShare] = useState("");
  const [sloCostPerCase, setSloCostPerCase] = useState("");
  const [sloSatisfaction, setSloSatisfaction] = useState("");
  const [tracesOpen, setTracesOpen] = useState(false);
  const [traceScope, setTraceScope] = useState<"process" | "all">("process");
  const [traceStatus, setTraceStatus] = useState<"" | ModelCallTraceRecord["status"]>("");
  const [traces, setTraces] = useState<ModelCallTraceRecord[]>([]);
  const [selectedTrace, setSelectedTrace] = useState<ModelCallTraceRecord | null>(null);
  const [traceBusy, setTraceBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [statusNote, setStatusNote] = useState("");

  useEffect(() => {
    let active = true;
    void capability<AdminMeResult>("admin.me")
      .then((me) => { if (active) setAdminMe(me); })
      .catch(() => { if (active) setAdminMe(null); });
    return () => { active = false; };
  }, [principal?.user?.id, principal?.workspace?.id]);

  const canReadTraces = deployment
    || (adminMe
      ? (adminMe.isUnrestrictedAdmin || adminMe.privileges.includes(adminPrivilegeIds.modelsTraceRead))
      : adminMe === null && administers(principal?.workspace?.role));

  const loadList = useCallback(async () => {
    try {
      const [procRes, deptRes] = await Promise.all([
        capability<{ processes: ProcessCatalogEntry[] }>("models.process.list", {}),
        capability<{ departments: DeptSummary[] }>("organization.department.list", {}).catch(() => ({ departments: [] as DeptSummary[] })),
      ]);
      const list = procRes.processes ?? [];
      setProcesses(list);
      setDepartments(deptRes.departments ?? []);
      if (!selectedSlug && list[0]) setSelectedSlug(list[0].slug);
      setFailure("");
    } catch (err) {
      setFailure(errorText(err));
    }
  }, [selectedSlug]);

  useEffect(() => { void loadList(); }, [loadList]);

  const loadMap = useCallback(async () => {
    if (!selectedSlug) { setMapData(undefined); return; }
    try {
      const res = await capability<ProcessMapResponse>("models.process.map", {
        slug: selectedSlug,
        ...(selectedDeptId ? { departmentId: selectedDeptId } : {}),
      });
      setMapData(res);
      setSloYield(res.process.slo.minFirstPassYield !== undefined ? String(res.process.slo.minFirstPassYield) : "");
      setSloCycleHours(res.process.slo.maxCycleTimeMs !== undefined ? String(Math.round((res.process.slo.maxCycleTimeMs / 3_600_000) * 10) / 10) : "");
      setSloOverdueShare(res.process.slo.maxOverdueShare !== undefined ? String(res.process.slo.maxOverdueShare) : "");
      setSloCostPerCase(res.process.slo.maxCostPerCaseUsd !== undefined ? String(res.process.slo.maxCostPerCaseUsd) : "");
      setSloSatisfaction(res.process.slo.minSatisfactionScore !== undefined ? String(res.process.slo.minSatisfactionScore) : "");
      setFailure("");
    } catch (err) {
      setFailure(errorText(err));
    }
  }, [selectedSlug, selectedDeptId]);

  useEffect(() => { void loadMap(); }, [loadMap]);

  const loadTraces = useCallback(async () => {
    if (!canReadTraces || !tracesOpen) return;
    setTraceBusy(true);
    try {
      const res = await capability<{ traces: ModelCallTraceRecord[] }>("models.trace.list", {
        ...(traceScope === "process" && selectedSlug ? { processId: selectedSlug } : {}),
        ...(selectedDeptId ? { departmentId: selectedDeptId } : {}),
        ...(traceStatus ? { status: traceStatus } : {}),
        limit: 50,
      });
      setTraces(res.traces ?? []);
      setFailure("");
    } catch (err) {
      setFailure(errorText(err));
    } finally {
      setTraceBusy(false);
    }
  }, [canReadTraces, tracesOpen, traceScope, selectedSlug, selectedDeptId, traceStatus]);

  useEffect(() => { void loadTraces(); }, [loadTraces]);

  async function inspectTrace(id: string) {
    setTraceBusy(true); setFailure("");
    try {
      const res = await capability<{ trace: ModelCallTraceRecord }>("models.trace.get", { id });
      setSelectedTrace(res.trace);
    } catch (err) {
      setFailure(errorText(err));
    } finally {
      setTraceBusy(false);
    }
  }

  async function discover() {
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      const res = await capability<{ discoveredCount: number; processes: ProcessCatalogEntry[] }>("models.process.discover", { includeSimulated: true });
      setStatusNote(t("models.processes.discovered", { count: res.discoveredCount }));
      await loadList();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function saveSlo(event: FormEvent) {
    event.preventDefault();
    if (!selectedSlug) return;
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      const slo: Record<string, number> = {};
      if (sloYield.trim() !== "") slo.minFirstPassYield = Number(sloYield);
      if (sloCycleHours.trim() !== "") slo.maxCycleTimeMs = Math.max(1, Math.round(Number(sloCycleHours) * 3_600_000));
      if (sloOverdueShare.trim() !== "") slo.maxOverdueShare = Number(sloOverdueShare);
      if (sloCostPerCase.trim() !== "") slo.maxCostPerCaseUsd = Number(sloCostPerCase);
      if (sloSatisfaction.trim() !== "") slo.minSatisfactionScore = Number(sloSatisfaction);
      await capability("models.process.slo.set", {
        slug: selectedSlug,
        slo,
      });
      setStatusNote(t("models.processes.sloSaved"));
      await loadMap();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  const formatUsd = (amount: number) =>
    new Intl.NumberFormat(locale, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(amount);
  const formatDuration = (ms: number) => ms >= 3_600_000
    ? `${(ms / 3_600_000).toFixed(1)} h`
    : ms >= 60_000
      ? `${(ms / 60_000).toFixed(1)} m`
      : `${Math.round(ms / 1000)} s`;

  const nodes = mapData?.nodes ?? [];

  return <div className="md-learning" role="region" aria-label={t("models.processes.title")}>
    <div className="md-heading">
      <div>
        <h1>{t("models.processes.title")}</h1>
        <p className="ad-lead">{t("models.processes.lead")}</p>
      </div>
      <div className="ad-actions">
        {canReadTraces && (
          <button type="button" className="ad-button" onClick={() => setTracesOpen((open) => !open)}>
            {tracesOpen ? t("models.processes.hideTraces") : t("models.processes.viewTraces")}
          </button>
        )}
        <button type="button" className="ad-button primary" disabled={busy} onClick={() => void discover()}>{t("models.processes.discover")}</button>
      </div>
    </div>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {statusNote && <p className="md-notice" role="status">{statusNote}</p>}

    {/* Process Catalog */}
    <section className="ad-card md-learning-card" aria-label={t("models.processes.catalogTitle")}>
      <h2>{t("models.processes.catalogTitle")}</h2>
      {processes.length === 0 ? <p className="ad-message">{t("models.processes.none")}</p> : (
        <table className="ad-table md-table">
          <thead><tr>
            <th>{t("models.name")}</th><th>{t("models.processes.source")}</th><th>{t("models.actions")}</th>
          </tr></thead>
          <tbody>{processes.map((proc) => <tr key={proc.id} data-process-slug={proc.slug}>
            <td><strong>{proc.name}</strong><span className="md-sub"><code>{proc.slug}</code> · {t("models.processes.stepsCount", { count: proc.steps.length })}</span></td>
            <td><span className="ad-status">{proc.sourceKind}</span></td>
            <td><button type="button" className={selectedSlug === proc.slug ? "ad-button primary" : "ad-button"} onClick={() => setSelectedSlug(proc.slug)}>{t("models.processes.inspect")}</button></td>
          </tr>)}</tbody>
        </table>
      )}
    </section>

    {/* Process Map + Outcome Measures */}
    {mapData && (
      <section className="ad-card md-learning-card md-process-map" aria-label={t("models.processes.mapTitle")}>
        <div className="md-heading">
          <h2>{mapData.process.name} — {t("models.processes.mapTitle")}</h2>
          <label className="md-field">
            <span>{t("models.processes.filterDepartment")}</span>
            <select value={selectedDeptId} onChange={(e) => setSelectedDeptId(e.target.value)}>
              <option value="">{t("models.learning.allDepartments")}</option>
              {departments.map((d) => <option key={d.id} value={d.id}>{d.displayPath ?? d.name}</option>)}
            </select>
          </label>
        </div>

        {mapData.suppressed ? (
          <div className="md-suppressed-box" data-suppressed="true">
            <strong>
              {selectedDeptId
                ? `${departments.find((d) => d.id === selectedDeptId)?.displayPath ?? departments.find((d) => d.id === selectedDeptId)?.name ?? selectedDeptId} | `
                : ""}
              {t("models.learning.fewerThanPeople", { count: mapData.minimumGroupSize })}
            </strong>
          </div>
        ) : (
          <>
            {/* 6 M.2 Outcome Measures */}
            {mapData.metrics && (
              <>
                <p className="md-hint">{t("models.learning.cohortPeople", { name: mapData.process.name, count: mapData.headcount })}</p>
                <div className="md-kpi-grid" role="region" aria-label={t("models.processes.metricsTitle")}>
                  <div className="md-kpi"><span className="md-kpi-label">{t("models.processes.cycleTime")}</span><span className="md-kpi-value">{formatDuration(mapData.metrics.cycleTimeMs)}</span></div>
                  <div className="md-kpi"><span className="md-kpi-label">{t("models.processes.firstPassYield")}</span><span className="md-kpi-value">{Math.round(mapData.metrics.firstPassYield * 100)}%</span></div>
                  <div className="md-kpi"><span className="md-kpi-label">{t("models.processes.overdueShare")}</span><span className="md-kpi-value">{Math.round(mapData.metrics.overdueShare * 100)}%</span></div>
                  <div className="md-kpi"><span className="md-kpi-label">{t("models.processes.casesPerPersonWeek")}</span><span className="md-kpi-value">{mapData.metrics.casesPerPersonPerWeek}</span></div>
                  <div className="md-kpi"><span className="md-kpi-label">{t("models.processes.costPerCase")}</span><span className="md-kpi-value">{formatUsd(mapData.metrics.costPerCaseUsd)}</span></div>
                  <div className="md-kpi"><span className="md-kpi-label">{t("models.processes.satisfaction")}</span><span className="md-kpi-value">{mapData.metrics.satisfactionScore ?? "—"}</span></div>
                </div>
              </>
            )}

            {/* BP77 Separated Stage Times & Isolated Unknown Graded Outcomes */}
            {((mapData.stageBreakdown && mapData.stageBreakdown.totalStages > 0) || (mapData.gradedOutcomes && mapData.gradedOutcomes.totalOutcomes > 0)) && (
              <div className="md-stages-box" data-testid="process-stage-breakdown">
                <h3>{t("models.processes.stagesHeading")}</h3>
                {mapData.stageBreakdown && mapData.stageBreakdown.totalStages > 0 && (
                  <>
                    <div
                      className="md-stage-bar"
                      role="img"
                      aria-label={t("models.processes.stagesBarLabel")}
                      data-testid="process-stage-stacked-bar"
                    >
                      {STAGE_TIME_CLASSES.map((cls: StageTimeClass) => {
                        const bucket = mapData.stageBreakdown!.stageTimeBreakdown.find((b) => b.stageTimeClass === cls);
                        const durationMs = bucket?.totalDurationMs ?? 0;
                        const totalMs = mapData.stageBreakdown!.totalDurationMs;
                        const pct = totalMs > 0 ? (durationMs / totalMs) * 100 : 0;
                        if (pct <= 0) return null;
                        return (
                          <span
                            key={cls}
                            className={`md-stage-seg md-stage-${cls}`}
                            style={{ width: `${Math.max(pct, 2)}%` }}
                            title={`${t(`models.processes.stage.${cls}`)}: ${formatDuration(durationMs)}`}
                          />
                        );
                      })}
                    </div>
                    <div className="md-stage-legend">
                      {STAGE_TIME_CLASSES.map((cls: StageTimeClass) => {
                        const bucket = mapData.stageBreakdown!.stageTimeBreakdown.find((b) => b.stageTimeClass === cls);
                        const durationMs = bucket?.totalDurationMs ?? 0;
                        return (
                          <span key={cls} className="md-stage-legend-item" data-stage-class={cls}>
                            <i className={`md-stage-dot md-stage-${cls}`} aria-hidden />
                            <span>{t(`models.processes.stage.${cls}`)}</span>
                            <strong>{formatDuration(durationMs)}</strong>
                          </span>
                        );
                      })}
                    </div>
                    <div className="md-stage-pills">
                      <span className="ad-status" data-testid="process-llmops-error-rate">
                        {t("models.processes.llmopsErrorRate", {
                          percent: Math.round(mapData.stageBreakdown.llmOpsQuality.aiErrorRate * 100),
                          count: mapData.stageBreakdown.llmOpsQuality.aiAttributableFailures,
                        })}
                      </span>
                      <span className="ad-status">
                        {t("models.processes.aiopsOutsideErrors", {
                          count: mapData.stageBreakdown.aiOpsRouting.outsideErrorCount,
                        })}
                      </span>
                    </div>
                  </>
                )}
                {mapData.gradedOutcomes && mapData.gradedOutcomes.totalOutcomes > 0 && (
                  <div className="md-stage-pills" data-testid="process-graded-outcomes">
                    <span className="ad-status">{t("models.processes.outcomesSucceeded", { count: mapData.gradedOutcomes.succeededCount })}</span>
                    <span className="ad-status">{t("models.processes.outcomesFailed", { count: mapData.gradedOutcomes.failedCount })}</span>
                    <span className="ad-status md-pill-unknown" data-testid="process-outcomes-unknown-pill">
                      {t("models.processes.outcomesUnknown", {
                        count: mapData.gradedOutcomes.unknownCount,
                        percent: Math.round(mapData.gradedOutcomes.unknownRate * 100),
                      })}
                    </span>
                  </div>
                )}
              </div>
            )}

            {/* Visual SVG Process Map */}
            {nodes.length > 0 && (
              <svg className="md-process-svg" viewBox={`0 0 ${Math.max(640, nodes.length * 210)} 140`} role="img" aria-label={mapData.process.name}>
                {nodes.map((node, idx) => {
                  const x = 20 + idx * 205;
                  return <g key={node.id}>
                    {idx > 0 && <line x1={x - 35} y1={68} x2={x - 4} y2={68} stroke="currentColor" strokeWidth="2" opacity="0.45"/>}
                    <rect x={x} y={24} width={170} height={88} rx={10} fill="none" stroke="currentColor" strokeWidth={node.isSlowest ? 3 : 1.5} opacity={node.isSlowest ? 0.95 : 0.45}/>
                    <text x={x + 12} y={50} fontSize="13" fontWeight="600" fill="currentColor">{node.name.slice(0, 20)}</text>
                    <text x={x + 12} y={72} fontSize="11" fill="currentColor" opacity="0.75">{formatDuration(node.avgDurationMs)}</text>
                    <text x={x + 12} y={94} fontSize="11" fill="currentColor" opacity="0.8">{node.isSlowest ? t("models.processes.slowestBadge") : (node.hasAi ? t("models.processes.aiBadge") : node.app)}</text>
                  </g>;
                })}
              </svg>
            )}

            {/* Step Cards */}
            <h3>{t("models.processes.aiParticipation")}</h3>
            <div className="md-process-steps">
              {nodes.map((node) => (
                <div key={node.id} className="md-step-card" data-step-id={node.id} data-slowest={node.isSlowest ? "true" : "false"} data-has-ai={node.hasAi ? "true" : "false"}>
                  <div className="md-heading">
                    <strong>{node.name}</strong>
                    {node.isSlowest && <span className="md-badge-override">{t("models.processes.slowestBadge")}</span>}
                    {node.hasAi && <span className="md-badge-role">{t("models.processes.aiBadge")}</span>}
                  </div>
                  <span className="md-sub">{node.app} · {formatDuration(node.avgDurationMs)}</span>
                  {node.hasAi && <span className="md-sub">{t("models.processes.aiTaskSummary", {
                    calls: node.aiCalls,
                    cost: formatUsd(node.aiCostUsd),
                    quality: Math.round((node.qualityScore ?? 0.95) * 100),
                  })}</span>}
                </div>
              ))}
            </div>

            {/* SLO Configuration (all 5 M.2 outcome targets) */}
            <form className="md-learning-form" onSubmit={(e) => void saveSlo(e)} aria-label={t("models.processes.sloTitle")}>
              <h3>{t("models.processes.sloTitle")}</h3>
              <div className="md-fields">
                <label className="md-field">
                  <span>{t("models.processes.firstPassYield")}</span>
                  <input type="number" step="0.01" min="0" max="1" value={sloYield} onChange={(e) => setSloYield(e.target.value)}/>
                </label>
                <label className="md-field">
                  <span>{t("models.processes.sloMaxCycleHours")}</span>
                  <input type="number" step="0.5" min="0.5" value={sloCycleHours} onChange={(e) => setSloCycleHours(e.target.value)}/>
                </label>
                <label className="md-field">
                  <span>{t("models.processes.overdueShare")}</span>
                  <input type="number" step="0.01" min="0" max="1" value={sloOverdueShare} onChange={(e) => setSloOverdueShare(e.target.value)}/>
                </label>
                <label className="md-field">
                  <span>{t("models.processes.sloMaxCostUsd")}</span>
                  <input type="number" step="0.01" min="0" value={sloCostPerCase} onChange={(e) => setSloCostPerCase(e.target.value)}/>
                </label>
                <label className="md-field">
                  <span>{t("models.processes.satisfaction")}</span>
                  <input type="number" step="0.1" min="1" max="5" value={sloSatisfaction} onChange={(e) => setSloSatisfaction(e.target.value)}/>
                </label>
              </div>
              <div className="ad-actions">
                <button type="submit" className="ad-button primary" disabled={busy}>{t("models.processes.saveSlo")}</button>
              </div>
            </form>
          </>
        )}
      </section>
    )}

    {/* M.6 Redacted Call Trace Viewer (strictly gated on models.trace.read; no per-person filters) */}
    {canReadTraces && tracesOpen && (
      <section className="ad-card md-learning-card" role="region" aria-label={t("models.processes.tracesTitle")} data-trace-viewer="open">
        <div className="md-heading">
          <div>
            <h2>{t("models.processes.tracesTitle")}</h2>
            <p className="md-hint">{t("models.processes.tracesPrivacyHint")}</p>
          </div>
          <div className="ad-actions">
            <button type="button" className="ad-button" disabled={traceBusy} onClick={() => void loadTraces()}>{t("models.processes.tracesRefresh")}</button>
            <button type="button" className="ad-button" onClick={() => { setTracesOpen(false); setSelectedTrace(null); }}>{t("models.close")}</button>
          </div>
        </div>
        <div className="md-fields">
          <label className="md-field">
            <span>{t("models.processes.tracesScope")}</span>
            <select value={traceScope} onChange={(e) => setTraceScope(e.target.value as "process" | "all")}>
              <option value="process">{t("models.processes.tracesScopeProcess")}</option>
              <option value="all">{t("models.processes.tracesScopeAll")}</option>
            </select>
          </label>
          <label className="md-field">
            <span>{t("models.connections.status")}</span>
            <select value={traceStatus} onChange={(e) => setTraceStatus(e.target.value as "" | ModelCallTraceRecord["status"])}>
              <option value="">{t("models.processes.tracesAllStatuses")}</option>
              <option value="done">{t("models.processes.traceStatus.done")}</option>
              <option value="fallback_done">{t("models.processes.traceStatus.fallback_done")}</option>
              <option value="failed">{t("models.processes.traceStatus.failed")}</option>
              <option value="degraded_rules_only">{t("models.processes.traceStatus.degraded_rules_only")}</option>
            </select>
          </label>
        </div>
        {traces.length === 0 ? <p className="ad-message">{t("models.processes.noTraces")}</p> : (
          <table className="ad-table md-table">
            <thead><tr>
              <th>{t("models.processes.traceTime")}</th>
              <th>{t("models.learning.useId")}</th>
              <th>{t("models.processes.traceModel")}</th>
              <th>{t("models.processes.traceLatency")}</th>
              <th>{t("models.processes.traceCost")}</th>
              <th>{t("models.connections.status")}</th>
              <th>{t("models.actions")}</th>
            </tr></thead>
            <tbody>{traces.map((tr) => (
              <tr key={tr.id} data-trace-id={tr.id}>
                <td>{new Date(tr.createdAt).toLocaleString(locale)}</td>
                <td><code>{tr.useId}</code>{tr.taskId && <span className="md-sub"><code>{tr.taskId}</code></span>}</td>
                <td>{tr.connectionId}/{tr.modelId}</td>
                <td>{t("models.processes.traceLatencyValue", { ms: tr.latencyMs })}</td>
                <td>{formatUsd(tr.costUsd)}</td>
                <td><span className="ad-status">{tr.status}</span>{tr.fallbackUsed && <span className="md-sub">{t("models.processes.traceFallbackUsed")}</span>}</td>
                <td><button type="button" className="ad-button" disabled={traceBusy} onClick={() => void inspectTrace(tr.id)}>{t("models.processes.inspect")}</button></td>
              </tr>
            ))}</tbody>
          </table>
        )}
        {selectedTrace && (
          <div className="md-impact" role="region" aria-label={t("models.processes.traceDetailTitle")} data-trace-detail={selectedTrace.id}>
            <div className="md-heading">
              <h3>{t("models.processes.traceDetailTitle")}: <code>{selectedTrace.id}</code></h3>
              <button type="button" className="ad-button" onClick={() => setSelectedTrace(null)}>{t("models.close")}</button>
            </div>
            <p>{t("models.processes.traceMeta", {
              model: `${selectedTrace.connectionId}/${selectedTrace.modelId}`,
              tokensIn: selectedTrace.tokensIn,
              tokensOut: selectedTrace.tokensOut,
              latency: selectedTrace.latencyMs,
              cost: formatUsd(selectedTrace.costUsd),
            })}</p>
            {selectedTrace.redactedIo ? (
              <>
                {selectedTrace.redactedIo.promptSummary && <p><strong>{t("models.processes.tracePrompt")}:</strong> {selectedTrace.redactedIo.promptSummary}</p>}
                {selectedTrace.redactedIo.outputSummary && <p><strong>{t("models.processes.traceOutput")}:</strong> {selectedTrace.redactedIo.outputSummary}</p>}
              </>
            ) : (
              <p className="md-hint">{t("models.processes.traceIoWithheld")}</p>
            )}
          </div>
        )}
      </section>
    )}
  </div>;
}
