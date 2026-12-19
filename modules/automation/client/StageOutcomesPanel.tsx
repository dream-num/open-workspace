import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { useEffect, useMemo, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import {
  FAILURE_CLASSES,
  GRADED_OUTCOME_STATES,
  STAGE_TIME_CLASSES,
  type FailureClass,
  type GradedOutcomeState,
  type GradedOutcomeSummary,
  type ProcessStageSummary,
  type StageTimeClass,
} from "@open-workspace/core/outcomes-stages";

function formatDurationMs(ms: number): string {
  if (ms >= 3_600_000) return `${(ms / 3_600_000).toFixed(1)}h`;
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)}m`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

/**
 * Separated Stage Times (Y.2) and Graded Outside Outcomes with isolated Unknown pill (Y.3).
 * Works with zero model configured (Part P.3).
 */
export function StageOutcomesPanel() {
  const t = useT();
  const [stageSummary, setStageSummary] = useState<ProcessStageSummary>();
  const [outcomeSummary, setOutcomeSummary] = useState<GradedOutcomeSummary>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    void Promise.all([
      callCapability<ProcessStageSummary>("automation.stages.summary", {}),
      callCapability<GradedOutcomeSummary>("automation.outcomes.summary", {}),
    ])
      .then(([stages, outcomes]) => {
        if (!active) return;
        setStageSummary(stages);
        setOutcomeSummary(outcomes);
      })
      .catch((err) => {
        if (active) setError(errorText(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, []);

  const stageByClass = useMemo(() => {
    const map = new Map<StageTimeClass, number>();
    for (const item of stageSummary?.stageTimeBreakdown ?? []) {
      map.set(item.stageTimeClass, item.totalDurationMs);
    }
    return map;
  }, [stageSummary]);

  const failureByClass = useMemo(() => {
    const map = new Map<FailureClass, number>();
    for (const item of stageSummary?.failureBreakdown ?? []) {
      map.set(item.failureClass, item.count);
    }
    return map;
  }, [stageSummary]);

  const totalMs = stageSummary?.totalDurationMs ?? 0;

  return (
    <section className="fl-stages-card" data-testid="flows-stage-outcomes-panel">
      <div className="fl-stages-head">
        <div>
          <h2>{t("flows.stages.heading")}</h2>
          <p className="fl-field-hint">{t("flows.stages.lead")}</p>
        </div>
      </div>

      {error && <p className="ad-error" role="alert">{error}</p>}
      {loading ? (
        <LoadingBar label={t("flows.stages.loading")}/>
      ) : (
        <>
          {/* Separated 6-class Stage-Time Stacked Bar (Y.2) */}
          {stageSummary?.suppressed ? (
            <p className="ad-message" data-testid="flows-stage-suppressed">
              {t("flows.stages.suppressed", { count: stageSummary.minimumGroupSize ?? 5 })}
            </p>
          ) : !stageSummary || stageSummary.totalStages === 0 ? (
            <p className="ad-message">{t("flows.stages.empty")}</p>
          ) : (
            <div className="fl-stages-section" data-testid="flows-stage-breakdown">
              <div
                className="fl-stage-bar"
                role="img"
                aria-label={t("flows.stages.barLabel")}
                data-testid="flows-stage-stacked-bar"
              >
                {STAGE_TIME_CLASSES.map((cls: StageTimeClass) => {
                  const durationMs = stageByClass.get(cls) ?? 0;
                  const pct = totalMs > 0 ? (durationMs / totalMs) * 100 : 0;
                  if (pct <= 0) return null;
                  return (
                    <span
                      key={cls}
                      className={`fl-stage-seg fl-stage-${cls}`}
                      style={{ width: `${Math.max(pct, 2)}%` }}
                      title={`${t(`flows.stages.class.${cls}`)}: ${formatDurationMs(durationMs)}`}
                    />
                  );
                })}
              </div>

              <div className="fl-stage-legend">
                {STAGE_TIME_CLASSES.map((cls: StageTimeClass) => {
                  const durationMs = stageByClass.get(cls) ?? 0;
                  return (
                    <span key={cls} className="fl-stage-legend-item" data-stage-class={cls}>
                      <i className={`fl-stage-dot fl-stage-${cls}`} aria-hidden />
                      <span>{t(`flows.stages.class.${cls}`)}</span>
                      <strong>{formatDurationMs(durationMs)}</strong>
                    </span>
                  );
                })}
              </div>

              <div className="fl-stage-pills">
                <span className="fl-badge" data-testid="flows-llmops-error-rate">
                  {t("flows.stages.llmopsRate", {
                    percent: Math.round(stageSummary.llmOpsQuality.aiErrorRate * 100),
                    count: stageSummary.llmOpsQuality.aiAttributableFailures,
                  })}
                </span>
                <span className="fl-badge" data-testid="flows-aiops-outside-errors">
                  {t("flows.stages.aiopsErrors", {
                    count: stageSummary.aiOpsRouting.outsideErrorCount,
                  })}
                </span>
                <span className="fl-badge">
                  {t("flows.stages.humanWait", {
                    duration: formatDurationMs(stageSummary.humanWaiting.totalHumanWaitingMs),
                  })}
                </span>
              </div>

              {stageSummary.failedStages > 0 && (
                <div className="fl-failure-row">
                  <span className="fl-field-hint">{t("flows.stages.failureTitle")}</span>
                  <div className="fl-stage-pills">
                    {FAILURE_CLASSES.map((fc: FailureClass) => {
                      const count = failureByClass.get(fc) ?? 0;
                      if (count === 0) return null;
                      return (
                        <span key={fc} className="fl-badge failed" data-failure-class={fc}>
                          {t(`flows.stages.failure.${fc}`)}: {count}
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Graded Outside Outcomes with strictly isolated Unknown pill (Y.3) */}
          <div className="fl-stages-section" data-testid="flows-graded-outcomes">
            <h3>{t("flows.stages.outcomesHeading")}</h3>
            {!outcomeSummary || outcomeSummary.totalOutcomes === 0 ? (
              <p className="ad-message">{t("flows.stages.outcomesEmpty")}</p>
            ) : (
              <>
                <div className="fl-stage-pills">
                  <span className="fl-badge done" data-testid="flows-outcomes-succeeded">
                    {t("flows.stages.outcomesSucceeded", { count: outcomeSummary.succeededCount })}
                  </span>
                  <span className="fl-badge failed" data-testid="flows-outcomes-failed">
                    {t("flows.stages.outcomesFailed", { count: outcomeSummary.failedCount })}
                  </span>
                  <span className="fl-badge fl-badge-unknown" data-testid="flows-outcomes-unknown-pill">
                    {t("flows.stages.outcomesUnknown", {
                      count: outcomeSummary.unknownCount,
                      percent: Math.round(outcomeSummary.unknownRate * 100),
                    })}
                  </span>
                </div>
                <p className="fl-field-hint">{t("flows.stages.outcomesUnknownHint")}</p>
                <div className="fl-stage-pills">
                  {GRADED_OUTCOME_STATES.map((g: GradedOutcomeState) => {
                    const count = outcomeSummary.byGrade[g] ?? 0;
                    return (
                      <span
                        key={g}
                        className={`fl-badge ${g === "unknown" ? "fl-badge-unknown" : g === "completed_in_business_terms" ? "done" : ""}`}
                        data-grade={g}
                      >
                        {t(`flows.stages.graded.${g}`)}: {count}
                      </span>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        </>
      )}
    </section>
  );
}
