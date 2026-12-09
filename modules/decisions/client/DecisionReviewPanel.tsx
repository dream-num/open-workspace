import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useFeatureSuite } from "@open-workspace/client-core/account";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import type { DecisionState } from "@open-workspace/core/decisions";
import { FEATURE_SUITES } from "@open-workspace/core/feature-suites";
import {
  completeDecisionReview,
  listDecisionReviews,
  scheduleDecisionReview,
  triggerDueDecisionReview,
  type DecisionReviewVerdict,
  type DecisionReviewView,
} from "./governance-api";

/*
 * Z.7 Post-Decision Review Panel (DEC-BP-041, DEC-BP-AT-06).
 *
 * Displays scheduled, due, and completed post-decision reviews for one decision, shows
 * expected vs. actual outcomes (with unknown outcomes isolated separately and material drift
 * surfaced), and lets the decision owner complete a due review (`kept` / `adjusted` / `reversed`
 * + lessons learned). Works 100% without any AI model configured.
 */

export interface DecisionReviewPanelProps {
  decisionId: string;
  decisionState: DecisionState;
  canReview: boolean;
  onReviewed?: () => void;
}

function formatDate(iso: string | undefined, locale: string): string {
  if (!iso) return "—";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(parsed);
}

export function DecisionReviewPanel({
  decisionId,
  decisionState,
  canReview,
  onReviewed,
}: DecisionReviewPanelProps) {
  const t = useT();
  const locale = useLocale();
  const governanceEnabled = useFeatureSuite(FEATURE_SUITES.decisionsGovernance);
  const [reviews, setReviews] = useState<DecisionReviewView[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [verdict, setVerdict] = useState<DecisionReviewVerdict>("kept");
  const [lessonsLearned, setLessonsLearned] = useState("");

  const isDecidedOrLater =
    decisionState === "decided"
    || decisionState === "carrying_out"
    || decisionState === "done"
    || decisionState === "reviewed";

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const list = await listDecisionReviews(decisionId);
      setReviews(list);
      setError("");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [decisionId]);

  useEffect(() => {
    void load();
  }, [load]);

  const activeReview = reviews.find((r) => r.status === "due" || r.status === "scheduled") ?? reviews[0];

  async function handleScheduleNow() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await scheduleDecisionReview({ decisionId, reviewPeriodDays: 30 });
      setNotice(t("decisions.review.scheduledNotice"));
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleBringForward() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await triggerDueDecisionReview({
        decisionId,
        broughtForwardReason: t("decisions.review.manualBringForwardReason"),
      });
      setNotice(t("decisions.review.triggeredNotice"));
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleComplete(event: FormEvent) {
    event.preventDefault();
    if (!activeReview || !lessonsLearned.trim()) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await completeDecisionReview({
        reviewId: activeReview.id,
        verdict,
        lessonsLearned: lessonsLearned.trim(),
      });
      setLessonsLearned("");
      setNotice(t("decisions.review.completedNotice"));
      await load();
      onReviewed?.();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  // Lightweight Decisions Core default: show review reminder/verdict card only when a review exists or is due (BP93).
  if (!governanceEnabled && reviews.length === 0) {
    return null;
  }
  if (!isDecidedOrLater && reviews.length === 0) {
    return null;
  }

  return (
    <section className="dc-section-box" data-testid="decision-review-panel">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <h3 style={{ margin: 0 }}>{t("decisions.review.title")}</h3>
        {activeReview && (
          <span
            data-testid="review-status-badge"
            style={{
              padding: "2px 8px",
              borderRadius: 999,
              fontSize: 12,
              fontWeight: 600,
              background:
                activeReview.status === "completed"
                  ? "var(--ow-color-success-container)"
                  : activeReview.status === "due"
                    ? "var(--ow-color-warning-container)"
                    : "var(--ow-color-primary-container)",
              color:
                activeReview.status === "completed"
                  ? "var(--ow-color-on-success-container)"
                  : activeReview.status === "due"
                    ? "var(--ow-color-on-warning-container)"
                    : "var(--ow-color-on-primary-container)",
            }}
          >
            {t(`decisions.review.status.${activeReview.status}`)}
          </span>
        )}
      </div>

      {error && <p role="alert" style={{ fontSize: 13, color: "var(--ow-color-error)", margin: "8px 0 0" }}>{error}</p>}
      {notice && <p role="status" style={{ fontSize: 13, color: "var(--ow-color-on-success-container)", margin: "8px 0 0" }}>{notice}</p>}

      {loading ? (
        <p style={{ fontSize: 13, marginTop: 8 }}>{t("decisions.review.loading")}</p>
      ) : !activeReview ? (
        <div style={{ marginTop: 8 }}>
          <p style={{ fontSize: 13, margin: "0 0 8px" }}>{t("decisions.review.noneScheduled")}</p>
          {canReview && isDecidedOrLater && (
            <button
              type="button"
              className="dc-secondary"
              data-testid="schedule-review-btn"
              disabled={busy}
              onClick={() => void handleScheduleNow()}
            >
              {t("decisions.review.scheduleAction")}
            </button>
          )}
        </div>
      ) : (
        <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 10, fontSize: 13 }}>
          <div>
            <strong>{t("decisions.review.dueDate")}:</strong> {formatDate(activeReview.dueAt, locale)}
            {activeReview.broughtForwardReason && (
              <div style={{ fontSize: 12, color: "var(--ow-color-on-warning-container)", marginTop: 2 }}>
                {t("decisions.review.broughtForward", { reason: activeReview.broughtForwardReason })}
              </div>
            )}
          </div>

          {activeReview.expectedSummary && (
            <div data-testid="review-expected-summary">
              <strong>{t("decisions.review.expectedLabel")}:</strong> {activeReview.expectedSummary}
            </div>
          )}

          {activeReview.actualSummary && (
            <div data-testid="review-actual-summary">
              <strong>{t("decisions.review.actualLabel")}:</strong> {activeReview.actualSummary}
            </div>
          )}

          {activeReview.outcomeSnapshot && activeReview.outcomeSnapshot.unknownSteps.length > 0 && (
            <div style={{ fontSize: 12, color: "var(--ow-color-on-surface-variant)" }}>
              {t("decisions.review.unknownIsolated", { count: activeReview.outcomeSnapshot.unknownSteps.length })}
            </div>
          )}

          {activeReview.materialChanges.length > 0 && (
            <div style={{ fontSize: 12, color: "var(--ow-color-on-warning-container)" }}>
              {t("decisions.review.materialChanges", { count: activeReview.materialChanges.length })}
            </div>
          )}

          {activeReview.status === "scheduled" && canReview && (
            <div>
              <button
                type="button"
                className="dc-secondary"
                data-testid="bring-forward-review-btn"
                disabled={busy}
                onClick={() => void handleBringForward()}
              >
                {t("decisions.review.bringForwardAction")}
              </button>
            </div>
          )}

          {(activeReview.status === "due" || activeReview.status === "scheduled") && canReview && (
            <form
              data-testid="complete-review-form"
              onSubmit={(e) => void handleComplete(e)}
              style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 4 }}
            >
              <label className="dc-field">
                {t("decisions.review.verdictLabel")}
                <select
                  data-testid="review-verdict-select"
                  value={verdict}
                  onChange={(e) => setVerdict(e.target.value as DecisionReviewVerdict)}
                >
                  <option value="kept">{t("decisions.review.verdict.kept")}</option>
                  <option value="adjusted">{t("decisions.review.verdict.adjusted")}</option>
                  <option value="reversed">{t("decisions.review.verdict.reversed")}</option>
                </select>
              </label>
              <label className="dc-field">
                {t("decisions.review.lessonsLabel")}
                <textarea
                  required
                  data-testid="review-lessons-input"
                  placeholder={t("decisions.review.lessonsPlaceholder")}
                  value={lessonsLearned}
                  onChange={(e) => setLessonsLearned(e.target.value)}
                />
              </label>
              <button
                type="submit"
                className="dc-primary"
                data-testid="complete-review-submit"
                disabled={busy || !lessonsLearned.trim()}
              >
                {t("decisions.review.completeSubmit")}
              </button>
            </form>
          )}

          {activeReview.status === "completed" && (
            <div
              data-testid="completed-review-summary"
              style={{
                padding: "10px 12px",
                borderRadius: 10,
                background: "var(--ow-color-success-container)",
                border: "1px solid var(--ow-color-on-success-container)",
                color: "var(--ow-color-on-success-container)",
              }}
            >
              <div>
                <strong>{t("decisions.review.verdictLabel")}:</strong>{" "}
                {activeReview.verdict ? t(`decisions.review.verdict.${activeReview.verdict}`) : "—"}
              </div>
              {activeReview.lessonsLearned && (
                <div style={{ marginTop: 4 }}>
                  <strong>{t("decisions.review.lessonsLabel")}:</strong> {activeReview.lessonsLearned}
                </div>
              )}
              {activeReview.reviewedAt && (
                <div style={{ marginTop: 4, fontSize: 12 }}>
                  {t("decisions.review.reviewedAt", { date: formatDate(activeReview.reviewedAt, locale) })}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
