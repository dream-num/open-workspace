import { useCallback, useEffect, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { fetchContextCompleteness, type ContextCompletenessReport } from "./governance-api";

/*
 * Z.8 Context Completeness Card (DEC-BP-042).
 *
 * Displays live observed internal materials, external references (Y.4), Z.14 accumulation paths,
 * and known gaps — plainly displaying "Part of the discussion happened outside the workspace"
 * whenever gaps exist and NEVER presenting partial context as complete.
 */

export interface ContextCompletenessCardProps {
  decisionId: string;
  refreshKey?: number;
}

export function ContextCompletenessCard({ decisionId, refreshKey = 0 }: ContextCompletenessCardProps) {
  const t = useT();
  const [report, setReport] = useState<ContextCompletenessReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await fetchContextCompleteness(decisionId);
      setReport(data);
      setError("");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [decisionId]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const percent = Math.round((report?.score ?? 0) * 100);

  return (
    <section className="dc-section-box" data-testid="context-completeness-card">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <h3 style={{ margin: 0 }}>{t("projects.detail.completeness")}</h3>
        {report && (
          <span
            className="dc-badge"
            data-testid="completeness-status-badge"
            style={{
              background: report.status === "complete" ? "var(--ow-color-success-container)" : "var(--ow-color-warning-container)",
              color: report.status === "complete" ? "var(--ow-color-on-success-container)" : "var(--ow-color-on-warning-container)",
              padding: "2px 8px",
              borderRadius: 999,
              fontSize: 12,
              fontWeight: 600,
            }}
          >
            {report.status === "complete"
              ? t("projects.completeness.status.complete")
              : t("projects.completeness.status.partial")}
          </span>
        )}
      </div>

      {loading && !report && <LoadingBar label={t("projects.completeness.loading")}/>}
      {error && <p role="alert" style={{ fontSize: 13, color: "var(--ow-color-error)", margin: "8px 0 0" }}>{error}</p>}

      {report && (
        <>
          <div className="dc-meter" aria-hidden style={{ marginTop: 10 }}>
            <span style={{ width: `${percent}%` }} />
          </div>
          <div className="dc-card-meta" style={{ marginTop: 6 }}>
            <strong>{t("projects.detail.completenessScore", { percent })}</strong>
            <span>
              {report.status === "complete"
                ? t("projects.detail.readyToDecide")
                : t("projects.detail.needsMoreContext")}
            </span>
          </div>
          <div className="dc-card-meta" style={{ marginTop: 4 }}>
            <span>
              {t("projects.completeness.observedSummary", {
                internal: report.observed.workspaceMaterialsCount,
                external: report.observed.externalReferencesCount,
                evidence: report.observed.evidenceItemsCount,
              })}
            </span>
          </div>

          {report.status === "partial" && (
            <div
              data-testid="completeness-partial-warning"
              style={{
                marginTop: 10,
                padding: "8px 10px",
                borderRadius: 8,
                background: "var(--ow-color-warning-container)",
                border: "1px solid var(--ow-color-warning)",
                color: "var(--ow-color-on-warning-container)",
                fontSize: 12,
                lineHeight: 1.45,
              }}
            >
              {t("projects.completeness.partialWarning")}
            </div>
          )}

          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10, fontSize: 11 }}>
            {(["structured", "manual", "outside_agent", "model"] as const).map((path) => {
              const count = report.observed.byAccumulationPath[path] ?? 0;
              if (count === 0) return null;
              return (
                <span
                  key={path}
                  style={{
                    padding: "2px 8px",
                    borderRadius: 999,
                    background: "var(--ow-color-surface-tonal)",
                    color: "var(--ow-color-on-surface-variant)",
                  }}
                >
                  {t(`projects.completeness.path.${path}`)}: {count}
                </span>
              );
            })}
          </div>

          {report.knownGaps.length > 0 && (
            <div style={{ marginTop: 10 }}>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                {t("projects.completeness.gapsHeading", { count: report.knownGaps.length })}
              </div>
              <ul data-testid="completeness-gaps-list" style={{ margin: 0, paddingInlineStart: 18, fontSize: 12, lineHeight: 1.5 }}>
                {report.knownGaps.map((gap, idx) => (
                  <li key={`${gap.kind}-${idx}`}>
                    <strong>{t(`projects.detail.gap.${gap.kind}`)}:</strong> {gap.description}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </section>
  );
}
