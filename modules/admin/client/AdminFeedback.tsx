import { displayDateTime } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useState } from "react";
import {
  PRODUCT_FEEDBACK_CAPABILITIES,
  validateFeedbackScreenshotDataUrl,
  type ProductFeedbackIssue,
} from "@open-workspace/core/product-feedback";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { RefreshCw } from "@open-workspace/client-core/ui/icons";
import "./feedback.css";

/*
 * Admin › Reporting › Product feedback (`#/admin/p/console.feedback`, BP82; RD.3):
 * Read-only list and detail viewer for workspace product feedback issues with edited screenshots.
 */

export default function AdminFeedback(_props: AdminPageProps) {
  const t = useT();
  const [issues, setIssues] = useState<ProductFeedbackIssue[]>([]);
  const [selected, setSelected] = useState<ProductFeedbackIssue | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [error, setError] = useState("");

  const loadList = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await callCapability<{ issues: ProductFeedbackIssue[] }>(
        PRODUCT_FEEDBACK_CAPABILITIES.list,
        { limit: 100, includeScreenshotData: false },
      );
      setIssues(res.issues ?? []);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  async function inspectIssue(id: string) {
    setLoadingDetail(true);
    setError("");
    try {
      const detail = await callCapability<ProductFeedbackIssue>(PRODUCT_FEEDBACK_CAPABILITIES.get, { id });
      setSelected(detail);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLoadingDetail(false);
    }
  }

  const safeScreenshot = selected?.screenshotDataUrl
    ? validateFeedbackScreenshotDataUrl(selected.screenshotDataUrl)
    : undefined;

  return (
    <div className="ad-fb-page" data-testid="admin-product-feedback-page">
      <header style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "12px" }}>
        <div>
          <h1>{t("admin.feedback.title")}</h1>
          <p className="ad-lead">{t("admin.feedback.lead")}</p>
        </div>
        <button type="button" className="ad-button" onClick={() => void loadList()} disabled={loading}>
          <RefreshCw size={16}/>
          <span>{t("admin.feedback.refresh")}</span>
        </button>
      </header>

      {error && <p className="ad-error" role="alert">{error}</p>}

      {loading ? (
        <p role="status">{t("admin.feedback.loading")}</p>
      ) : issues.length === 0 ? (
        <p className="ad-lead" data-testid="admin-feedback-empty">{t("admin.feedback.empty")}</p>
      ) : (
        <div className="ad-fb-grid">
          <div className="ad-fb-list" role="list">
            {issues.map((issue) => (
              <button
                key={issue.id}
                type="button"
                className={`ad-fb-item ${selected?.id === issue.id ? "selected" : ""}`}
                onClick={() => void inspectIssue(issue.id)}
                data-testid={`admin-feedback-item-${issue.id}`}
              >
                <div className="ad-fb-item-head">
                  <strong>{issue.summary}</strong>
                  <span className="ad-fb-meta">{displayDateTime(issue.createdAt)}</span>
                </div>
                <div className="ad-fb-badges">
                  {issue.labels.map((label) => (
                    <span key={label} className="ad-fb-badge">{label}</span>
                  ))}
                  {issue.hasScreenshot && (
                    <span className="ad-fb-badge">
                      {issue.screenshotEdited ? t("admin.feedback.screenshotEdited") : t("admin.feedback.screenshotAttached")}
                    </span>
                  )}
                </div>
                <div className="ad-fb-meta">
                  <code>{issue.pagePath}</code>
                  <span>
                    {issue.reporterIncluded && issue.reporterName
                      ? t("admin.feedback.reporterNamed", { name: issue.reporterName })
                      : t("admin.feedback.reporterAnonymous")}
                  </span>
                </div>
              </button>
            ))}
          </div>

          <section className="ad-fb-detail" aria-live="polite">
            {loadingDetail ? (
              <p role="status">{t("admin.feedback.loading")}</p>
            ) : !selected ? (
              <p className="ad-lead">{t("admin.feedback.selectPrompt")}</p>
            ) : (
              <>
                <h2>{selected.summary}</h2>
                <div className="ad-fb-badges">
                  <span className="ad-fb-badge">{selected.id}</span>
                  {selected.labels.map((label) => (
                    <span key={label} className="ad-fb-badge">{label}</span>
                  ))}
                </div>
                <div className="ad-fb-meta">
                  <span>{t("admin.feedback.routeLabel")}: <code>{selected.pagePath}</code></span>
                  <span>
                    {selected.reporterIncluded && selected.reporterName
                      ? t("admin.feedback.reporterNamed", { name: selected.reporterName })
                      : t("admin.feedback.reporterAnonymous")}
                  </span>
                </div>
                <p>{selected.description}</p>
                {safeScreenshot?.ok && (
                  <img
                    className="ad-fb-screenshot"
                    src={safeScreenshot.normalizedDataUrl}
                    alt={t("admin.feedback.screenshotAlt")}
                    data-testid="admin-feedback-screenshot"
                  />
                )}
              </>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
