import { useCallback, useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { DECISION_CAPABILITIES } from "@open-workspace/core/project-records";
import { departmentCapabilities, type Department } from "@open-workspace/core/departments";
import "./project-admin.css";

/*
 * Admin › Reporting › Projects (BP76; Z.9, Z.11; DEC-BP-043, DEC-BP-045, DEC-BP-AT-07).
 *
 * Reports aggregate decision value measures strictly by decision type, department, and process
 * under full S.1 minimum group size and complementary suppression.
 * ZERO individual scoring, ranking, filtering, or comparison anywhere on this page.
 * Works 100% cleanly without any AI model configured (Part P.3).
 */

interface DecisionValueMetrics {
  decisionCount: number;
  decidedCount: number;
  leadTimeMs: number | null;
  deciderWaitTimeMs: number | null;
  carryOutTimeMs: number | null;
  reopenedShare: number;
  withBriefShare: number;
  withRationaleShare: number;
  withReviewShare: number;
  reviewVerdicts: {
    completedCount: number;
    keptShare: number;
    adjustedShare: number;
    reversedShare: number;
  };
  outcomes: {
    achievedCount: number;
    failedCount: number;
    inProgressCount: number;
    unknownCount: number;
    achievedShareExcludingUnknown: number | null;
    unknownShare: number;
  };
  contextCompleteness: {
    averageScore: number;
    completeShare: number;
    partialShare: number;
  };
  byAccumulationPath: {
    structured: { count: number; share: number };
    manual: { count: number; share: number };
    outside_agent: { count: number; share: number };
    model: { count: number; share: number };
  };
  agentDecisions: {
    totalCount: number;
    withReviewCount: number;
    withoutReviewCount: number;
    withReviewShare: number;
    withoutReviewShare: number;
    reviewerModifyOrDeclineRate: number | null;
  };
}

interface GatedRow {
  suppressed: boolean;
  headcount: number;
  minimumGroupSize: number;
  message?: string;
  metrics: DecisionValueMetrics | null;
}

interface DeptRow extends GatedRow {
  departmentId: string;
  departmentName: string;
}

interface TypeRow extends GatedRow {
  decisionTypeId: string;
  decisionTypeName: string;
}

interface MeasuresSummaryResponse {
  workspace: string;
  minimumGroupSize: number;
  privacyNotice: string;
  overall: GatedRow;
  byDepartment: DeptRow[];
  byDecisionType: TypeRow[];
}

interface DecisionTypeOption {
  id: string;
  slug: string;
  name: string;
}

function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)}m`;
  if (ms < 86_400_000) return `${(ms / 3_600_000).toFixed(1)}h`;
  return `${(ms / 86_400_000).toFixed(1)}d`;
}

function formatPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${Math.round(value * 100)}%`;
}

export default function AdminProjectReporting() {
  const t = useT();
  const [summary, setSummary] = useState<MeasuresSummaryResponse | null>(null);
  const [types, setTypes] = useState<DecisionTypeOption[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [selectedType, setSelectedType] = useState("");
  const [selectedDepartment, setSelectedDepartment] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    void (async () => {
      const [typeRes, deptRes] = await Promise.all([
        callCapability<{ types: DecisionTypeOption[] }>(DECISION_CAPABILITIES.typeList, {}).catch(() => ({ types: [] })),
        callCapability<{ departments?: Department[] } | Department[]>(departmentCapabilities.list.id, {}).catch(() => []),
      ]);
      setTypes(typeRes.types);
      const depts = Array.isArray(deptRes) ? deptRes : (deptRes.departments ?? []);
      setDepartments(depts);
    })();
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const data = await callCapability<MeasuresSummaryResponse>(DECISION_CAPABILITIES.measuresSummary, {
        ...(selectedType ? { decisionTypeId: selectedType } : {}),
        ...(selectedDepartment ? { departmentId: selectedDepartment } : {}),
      });
      setSummary(data);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [selectedType, selectedDepartment]);

  useEffect(() => {
    void load();
  }, [load]);

  const metrics = summary && !summary.overall.suppressed ? summary.overall.metrics : null;

  return (
    <div data-testid="admin-decisions-reporting-page">
      <h1>{t("admin.admin.projects.reporting.name")}</h1>
      <p className="ad-lead">{t("admin.decisionsReport.lead")}</p>

      <div className="da-banner da-banner--info" data-testid="decisions-privacy-banner">
        {t("admin.decisionsReport.privacyBanner", { minSize: summary?.minimumGroupSize ?? 10 })}
      </div>

      {error && <div className="da-banner da-banner--error" role="alert">{error}</div>}

      <div className="da-toolbar">
        <div className="da-actions">
          <label className="da-field">
            {t("admin.decisionsReport.filterType")}
            <SelectControl
              aria-label={t("admin.decisionsReport.filterType")}
              data-testid="report-filter-type"
              value={selectedType}
              onChange={(e) => setSelectedType(e.target.value)}
            >
              <option value="">{t("admin.decisionsReport.allTypes")}</option>
              {types.map((item) => (
                <option key={item.id} value={item.id}>{item.name}</option>
              ))}
            </SelectControl>
          </label>
          <label className="da-field">
            {t("admin.decisionsReport.filterDepartment")}
            <SelectControl
              aria-label={t("admin.decisionsReport.filterDepartment")}
              data-testid="report-filter-department"
              value={selectedDepartment}
              onChange={(e) => setSelectedDepartment(e.target.value)}
            >
              <option value="">{t("admin.decisionsReport.allDepartments")}</option>
              {departments.map((dept) => (
                <option key={dept.id} value={dept.id}>{dept.displayPath || dept.name}</option>
              ))}
            </SelectControl>
          </label>
        </div>
        <button type="button" className="ad-button" onClick={() => void load()} disabled={loading}>
          {t("admin.decisionsReport.refresh")}
        </button>
      </div>

      {loading ? (
        <LoadingBar label={t("admin.decisionsReport.loading")}/>
      ) : !summary ? null : summary.overall.suppressed ? (
        <div className="da-banner da-banner--warn" data-testid="overall-suppressed-banner">
          <strong>{t("admin.decisionsReport.suppressedBadge")}</strong>{" "}
          — {t("admin.decisionsReport.suppressedExplain", { minSize: summary.minimumGroupSize })}
        </div>
      ) : metrics ? (
        <>
          <div className="da-grid" data-testid="decisions-measures-kpis">
            <div className="da-kpi">
              <span className="da-kpi-label">{t("admin.decisionsReport.kpi.leadTime")}</span>
              <span className="da-kpi-value">{formatDuration(metrics.leadTimeMs)}</span>
              <span className="da-kpi-sub">
                {t("admin.decisionsReport.kpi.deciderWait", { duration: formatDuration(metrics.deciderWaitTimeMs) })}
              </span>
            </div>
            <div className="da-kpi">
              <span className="da-kpi-label">{t("admin.decisionsReport.kpi.carryOutTime")}</span>
              <span className="da-kpi-value">{formatDuration(metrics.carryOutTimeMs)}</span>
              <span className="da-kpi-sub">
                {t("admin.decisionsReport.kpi.decidedCount", { decided: metrics.decidedCount, total: metrics.decisionCount })}
              </span>
            </div>
            <div className="da-kpi">
              <span className="da-kpi-label">{t("admin.decisionsReport.kpi.reopened")}</span>
              <span className="da-kpi-value">{formatPct(metrics.reopenedShare)}</span>
              <span className="da-kpi-sub">
                {t("admin.decisionsReport.kpi.rationaleBriefReview", {
                  rationale: formatPct(metrics.withRationaleShare),
                  brief: formatPct(metrics.withBriefShare),
                  review: formatPct(metrics.withReviewShare),
                })}
              </span>
            </div>
            <div className="da-kpi">
              <span className="da-kpi-label">{t("admin.decisionsReport.kpi.outcomesAchieved")}</span>
              <span className="da-kpi-value">{formatPct(metrics.outcomes.achievedShareExcludingUnknown)}</span>
              <span className="da-kpi-sub" data-testid="isolated-unknown-outcomes">
                {t("admin.decisionsReport.kpi.unknownIsolated", {
                  count: metrics.outcomes.unknownCount,
                  share: formatPct(metrics.outcomes.unknownShare),
                })}
              </span>
            </div>
            <div className="da-kpi">
              <span className="da-kpi-label">{t("admin.decisionsReport.kpi.completeness")}</span>
              <span className="da-kpi-value">{formatPct(metrics.contextCompleteness.completeShare)}</span>
              <span className="da-kpi-sub">
                {t("admin.decisionsReport.kpi.partialShare", { share: formatPct(metrics.contextCompleteness.partialShare) })}
              </span>
            </div>
            <div className="da-kpi">
              <span className="da-kpi-label">{t("admin.decisionsReport.kpi.agentDecisions")}</span>
              <span className="da-kpi-value">
                {t("admin.decisionsReport.kpi.agentSplit", {
                  withReview: formatPct(metrics.agentDecisions.withReviewShare),
                  withoutReview: formatPct(metrics.agentDecisions.withoutReviewShare),
                })}
              </span>
              <span className="da-kpi-sub">
                {t("admin.decisionsReport.kpi.agentModifyDecline", {
                  rate: formatPct(metrics.agentDecisions.reviewerModifyOrDeclineRate),
                })}
              </span>
            </div>
          </div>

          <section className="da-card">
            <h2>{t("admin.decisionsReport.pathsHeading")}</h2>
            <div className="da-path-bars">
              {(["structured", "manual", "outside_agent", "model"] as const).map((path) => (
                <div className="da-path-item" key={path}>
                  <div className="da-kpi-label">{t(`admin.decisionsReport.path.${path}`)}</div>
                  <div className="da-kpi-value" style={{ fontSize: 18 }}>
                    {formatPct(metrics.byAccumulationPath[path].share)}
                  </div>
                  <div className="da-muted">
                    {t("admin.decisionsReport.pathCount", { count: metrics.byAccumulationPath[path].count })}
                  </div>
                </div>
              ))}
            </div>
          </section>
        </>
      ) : null}

      {summary && (
        <section className="da-card">
          <h2>{t("admin.decisionsReport.byDepartmentHeading")}</h2>
          {summary.byDepartment.length === 0 ? (
            <p className="da-muted">{t("admin.decisionsReport.emptyBreakdown")}</p>
          ) : (
            <table className="da-table" data-testid="measures-by-department-table">
              <thead>
                <tr>
                  <th>{t("admin.decisionsReport.col.department")}</th>
                  <th>{t("admin.decisionsReport.col.decisions")}</th>
                  <th>{t("admin.decisionsReport.col.leadTime")}</th>
                  <th>{t("admin.decisionsReport.col.deciderWait")}</th>
                  <th>{t("admin.decisionsReport.col.reopened")}</th>
                  <th>{t("admin.decisionsReport.col.outcomes")}</th>
                  <th>{t("admin.decisionsReport.col.unknown")}</th>
                </tr>
              </thead>
              <tbody>
                {summary.byDepartment.map((row) => (
                  <tr key={row.departmentId} data-testid={`dept-measure-row-${row.departmentId}`}>
                    <td>{row.departmentName}</td>
                    {row.suppressed || !row.metrics ? (
                      <td colSpan={6}>
                        <span className="da-chip da-chip--suppressed" data-testid={`dept-suppressed-${row.departmentId}`}>
                          {t("admin.decisionsReport.suppressedBadge")}
                        </span>{" "}
                        <span className="da-muted">
                          {t("admin.decisionsReport.suppressedRowDetail", {
                            min: row.minimumGroupSize || summary.minimumGroupSize,
                          })}
                        </span>
                      </td>
                    ) : (
                      <>
                        <td>{row.metrics.decisionCount}</td>
                        <td>{formatDuration(row.metrics.leadTimeMs)}</td>
                        <td>{formatDuration(row.metrics.deciderWaitTimeMs)}</td>
                        <td>{formatPct(row.metrics.reopenedShare)}</td>
                        <td>{formatPct(row.metrics.outcomes.achievedShareExcludingUnknown)}</td>
                        <td>{row.metrics.outcomes.unknownCount}</td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}

      {summary && (
        <section className="da-card">
          <h2>{t("admin.decisionsReport.byTypeHeading")}</h2>
          {summary.byDecisionType.length === 0 ? (
            <p className="da-muted">{t("admin.decisionsReport.emptyBreakdown")}</p>
          ) : (
            <table className="da-table" data-testid="measures-by-type-table">
              <thead>
                <tr>
                  <th>{t("admin.decisionsReport.col.type")}</th>
                  <th>{t("admin.decisionsReport.col.decisions")}</th>
                  <th>{t("admin.decisionsReport.col.leadTime")}</th>
                  <th>{t("admin.decisionsReport.col.deciderWait")}</th>
                  <th>{t("admin.decisionsReport.col.withRationale")}</th>
                  <th>{t("admin.decisionsReport.col.withReview")}</th>
                  <th>{t("admin.decisionsReport.col.completeness")}</th>
                </tr>
              </thead>
              <tbody>
                {summary.byDecisionType.map((row) => (
                  <tr key={row.decisionTypeId} data-testid={`type-measure-row-${row.decisionTypeId}`}>
                    <td>{row.decisionTypeName}</td>
                    {row.suppressed || !row.metrics ? (
                      <td colSpan={6}>
                        <span className="da-chip da-chip--suppressed">
                          {t("admin.decisionsReport.suppressedBadge")}
                        </span>{" "}
                        <span className="da-muted">
                          {t("admin.decisionsReport.suppressedRowDetail", {
                            min: row.minimumGroupSize || summary.minimumGroupSize,
                          })}
                        </span>
                      </td>
                    ) : (
                      <>
                        <td>{row.metrics.decisionCount}</td>
                        <td>{formatDuration(row.metrics.leadTimeMs)}</td>
                        <td>{formatDuration(row.metrics.deciderWaitTimeMs)}</td>
                        <td>{formatPct(row.metrics.withRationaleShare)}</td>
                        <td>{formatPct(row.metrics.withReviewShare)}</td>
                        <td>{formatPct(row.metrics.contextCompleteness.completeShare)}</td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}
    </div>
  );
}
