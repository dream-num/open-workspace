import { displayDate } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useState } from "react";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  postureCategories, postureSeverities, securityPostureCapability,
  type PostureCategory, type PostureSeverity, type SecurityPostureCheck, type SecurityPostureReport,
} from "@open-workspace/core/security-posture";
import "./posture.css";

/*
 * Security › Security posture (BP31): evaluates live organization and deployment security controls,
 * displaying an overall weighted score gauge, risk breakdown, and prioritized remediation links.
 */

const GAUGE_RADIUS = 44;
const GAUGE_CIRCUMFERENCE = 2 * Math.PI * GAUGE_RADIUS;

export default function SecurityPosture() {
  const t = useT();
  const locale = useLocale();
  const [report, setReport] = useState<SecurityPostureReport>();
  const [category, setCategory] = useState<"" | PostureCategory>("");
  const [severity, setSeverity] = useState<"" | PostureSeverity>("");
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setFailure("");
    try {
      const answer = await capability<SecurityPostureReport>(securityPostureCapability.id, {
        ...(category ? { category } : {}),
        ...(severity ? { severity } : {}),
      });
      setReport(answer);
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setLoading(false);
    }
  }, [category, severity]);

  useEffect(() => { void load(); }, [load]);

  const formatTime = (ms: number) =>
    displayDate(ms, locale, { dateStyle: "medium", timeStyle: "short" });

  const dashOffset = report ? GAUGE_CIRCUMFERENCE * (1 - report.score / 100) : GAUGE_CIRCUMFERENCE;

  return <>
    <h1>{t("admin.posture.title")}</h1>
    <p className="ad-lead">{t("admin.posture.lead")}</p>

    {failure && <p className="ad-error" role="alert">{t(failure)}</p>}
    {!report && !failure && <LoadingBar label={t("admin.loading")}/>}

    {report && <>
      <section className="sp-hero" aria-label={t("admin.posture.scoreLabel")}>
        <div className="sp-gauge" role="img" aria-label={t("admin.posture.scoreAria", { score: report.score })}>
          <svg viewBox="0 0 108 108" width="108" height="108" aria-hidden="true">
            <circle className="sp-gauge-track" cx="54" cy="54" r={GAUGE_RADIUS}/>
            <circle
              className={`sp-gauge-fill ${report.grade}`}
              cx="54"
              cy="54"
              r={GAUGE_RADIUS}
              strokeDasharray={GAUGE_CIRCUMFERENCE}
              strokeDashoffset={dashOffset}
            />
          </svg>
          <span className="sp-gauge-value">{report.score}</span>
        </div>

        <div className="sp-hero-body">
          <div className="sp-hero-top">
            <span className={`sp-grade ${report.grade}`}>{t(`admin.posture.grade.${report.grade}`)}</span>
            <span className="sp-evaluated">{t("admin.posture.evaluatedAt", { time: formatTime(report.evaluatedAt) })}</span>
          </div>
          <div className="sp-metrics">
            <div className="sp-metric">
              <strong>{report.summary.passed}</strong>
              <span>{t("admin.posture.metricPassed")}</span>
            </div>
            <div className="sp-metric">
              <strong>{report.summary.actionNeeded}</strong>
              <span>{t("admin.posture.metricActionNeeded")}</span>
            </div>
            <div className="sp-metric high">
              <strong>{report.summary.highRiskOpen}</strong>
              <span>{t("admin.posture.metricHighRisk")}</span>
            </div>
            <div className="sp-metric medium">
              <strong>{report.summary.mediumRiskOpen}</strong>
              <span>{t("admin.posture.metricMediumRisk")}</span>
            </div>
          </div>
        </div>

        <div className="sp-hero-actions">
          <button type="button" className="ad-button primary" disabled={loading} onClick={() => void load()}>
            {t("admin.posture.refresh")}
          </button>
        </div>
      </section>

      <div className="sp-toolbar">
        <label className="ad-field">
          <span>{t("admin.posture.filterCategory")}</span>
          <SelectControl className="ad-input" value={category} onChange={(event) => setCategory(event.target.value as "" | PostureCategory)}>
            <option value="">{t("admin.posture.all")}</option>
            {postureCategories.map((entry) => <option key={entry} value={entry}>{t(`admin.posture.category.${entry}`)}</option>)}
          </SelectControl>
        </label>
        <label className="ad-field">
          <span>{t("admin.posture.filterSeverity")}</span>
          <SelectControl className="ad-input" value={severity} onChange={(event) => setSeverity(event.target.value as "" | PostureSeverity)}>
            <option value="">{t("admin.posture.all")}</option>
            {postureSeverities.map((entry) => <option key={entry} value={entry}>{t(`admin.posture.severity.${entry}`)}</option>)}
          </SelectControl>
        </label>
      </div>

      <section className="sp-list" aria-label={t("admin.posture.checksHeading")}>
        {report.checks.length === 0
          ? <p className="ad-message">{t("admin.posture.noMatches")}</p>
          : report.checks.map((check) => <PostureRow key={check.id} check={check}/>)}
      </section>
    </>}
  </>;
}

function PostureRow({ check }: { check: SecurityPostureCheck }) {
  const t = useT();
  return <article className={`sp-card ${check.status}`}>
    <div className="sp-card-main">
      <div className="sp-badges">
        <span className={`sp-status ${check.status}`}>{t(`admin.posture.status.${check.status}`)}</span>
        <span className={`sp-severity ${check.severity}`}>{t(`admin.posture.severity.${check.severity}`)}</span>
        <span className="sp-category">{t(`admin.posture.category.${check.category}`)}</span>
      </div>
      <h2>{check.title}</h2>
      <p className="sp-summary">{check.summary}</p>
      {check.status === "action_needed" && <p className="sp-rec">{check.recommendation}</p>}
      <p className="sp-current">
        <span>{t("admin.posture.currentLabel")}</span> <code>{check.currentValue}</code>
      </p>
    </div>
    <div className="sp-card-actions">
      <a href={check.remediationHref} className={`ad-button${check.status === "action_needed" ? " primary" : ""}`}>
        {t(check.status === "action_needed" ? "admin.posture.fixAction" : "admin.posture.reviewAction")}
      </a>
    </div>
  </article>;
}
