import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import type { ProcessCatalogEntry, ProcessOutcomeMetrics } from "@open-workspace/core/process-ops";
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
}

export default function ProcessesPage(_props: AdminPageProps) {
  const t = useT();
  const locale = useLocale();
  const [processes, setProcesses] = useState<ProcessCatalogEntry[]>([]);
  const [departments, setDepartments] = useState<DeptSummary[]>([]);
  const [selectedSlug, setSelectedSlug] = useState("");
  const [selectedDeptId, setSelectedDeptId] = useState("");
  const [mapData, setMapData] = useState<ProcessMapResponse>();
  const [sloYield, setSloYield] = useState("0.85");
  const [sloCycleHours, setSloCycleHours] = useState("48");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [statusNote, setStatusNote] = useState("");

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
      if (res.process.slo.minFirstPassYield !== undefined) setSloYield(String(res.process.slo.minFirstPassYield));
      if (res.process.slo.maxCycleTimeMs !== undefined) setSloCycleHours(String(Math.round(res.process.slo.maxCycleTimeMs / 3_600_000)));
      setFailure("");
    } catch (err) {
      setFailure(errorText(err));
    }
  }, [selectedSlug, selectedDeptId]);

  useEffect(() => { void loadMap(); }, [loadMap]);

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
      await capability("models.process.slo.set", {
        slug: selectedSlug,
        slo: {
          minFirstPassYield: Number(sloYield),
          maxCycleTimeMs: Math.max(1, Math.round(Number(sloCycleHours) * 3_600_000)),
        },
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
      <button type="button" className="ad-button primary" disabled={busy} onClick={() => void discover()}>{t("models.processes.discover")}</button>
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

            {/* SLO Configuration */}
            <form className="md-learning-form" onSubmit={(e) => void saveSlo(e)} aria-label={t("models.processes.sloTitle")}>
              <h3>{t("models.processes.sloTitle")}</h3>
              <div className="md-fields">
                <label className="md-field"><span>{t("models.processes.firstPassYield")}</span><input type="number" step="0.01" min="0" max="1" value={sloYield} onChange={(e) => setSloYield(e.target.value)}/></label>
                <label className="md-field"><span>{t("models.processes.cycleTime")} (h)</span><input type="number" min="1" value={sloCycleHours} onChange={(e) => setSloCycleHours(e.target.value)}/></label>
              </div>
              <div className="ad-actions">
                <button type="submit" className="ad-button primary" disabled={busy}>{t("models.processes.saveSlo")}</button>
              </div>
            </form>
          </>
        )}
      </section>
    )}
  </div>;
}
