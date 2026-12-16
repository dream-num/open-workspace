import { useCallback, useEffect, useState } from "react";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { useFeatureSuite, useModelsConfigured } from "@open-workspace/client-core/account";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Lock,
  X,
} from "@open-workspace/client-core/ui/icons";
import type { DecisionRecord } from "@open-workspace/core/decisions";
import { FEATURE_SUITES } from "@open-workspace/core/feature-suites";
import { decisionsApi, type ExtractionInboxItemView } from "./api";

/*
 * GM3 Batched Evidence Extraction Proposals Banner (BP92; Z.17 E.3, E.7, E.16; DEC-AT-102):
 *   - Strictly hidden when `!useModelsConfigured()` (P.3 model-free invariant) OR when no inferred
 *     extraction proposals exist for this decision.
 *   - Collapses N extracted proposals into ONE Material Design 3 banner on the Decision detail view.
 *   - Expanding reveals each inferred item's basis, confidence %, explicit non-binding notice
 *     ("Inferred — does not count as anyone's position"), and one-click Confirm / Reject buttons
 *     for the attributed person (or decision owner/decider for non-position items).
 */

interface ExtractionProposalsBannerProps {
  decision: DecisionRecord;
  onEvidenceChanged?: () => void;
}

export function ExtractionProposalsBanner({
  decision,
  onEvidenceChanged,
}: ExtractionProposalsBannerProps) {
  const t = useT();
  const modelsConfigured = useModelsConfigured();
  const extractionSuiteEnabled = useFeatureSuite(FEATURE_SUITES.aiExtraction);
  const [items, setItems] = useState<ExtractionInboxItemView[]>([]);
  const [serverModelsConfigured, setServerModelsConfigured] = useState(true);
  const [resolvedMap, setResolvedMap] = useState<Record<string, "confirmed" | "rejected">>({});
  const [expanded, setExpanded] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState("");

  const loadInbox = useCallback(async () => {
    if (!modelsConfigured || !extractionSuiteEnabled) {
      setItems([]);
      setLoaded(true);
      return;
    }
    setError("");
    try {
      const res = await decisionsApi.extractionInbox({
        decisionId: decision.id,
        includeResolved: false,
        limit: 100,
      });
      setServerModelsConfigured(res.modelsConfigured);
      setItems(res.modelsConfigured ? res.items : []);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLoaded(true);
    }
  }, [decision.id, modelsConfigured, extractionSuiteEnabled]);

  useEffect(() => {
    setResolvedMap({});
    setExpanded(false);
    setLoaded(false);
    void loadInbox();
  }, [loadInbox]);

  // P.3 strict model-free rule & BP93 suite gate: NEVER render any extraction UI unless ai.extraction is active with a model.
  if (!modelsConfigured || !extractionSuiteEnabled || !serverModelsConfigured) return null;
  if (!loaded) return null;

  const pendingCount = items.filter((entry) => {
    const localState = resolvedMap[entry.item.id];
    return !localState && entry.item.assertion === "inferred";
  }).length;
  const hasAnyVisible = items.length > 0;
  if (!hasAnyVisible) return null;

  async function handleReview(evidenceId: string, choice: "confirmed" | "rejected") {
    if (busyId) return;
    setBusyId(evidenceId);
    setError("");
    try {
      await decisionsApi.confirmEvidence({ evidenceId, decision: choice });
      setResolvedMap((prev) => ({ ...prev, [evidenceId]: choice }));
      onEvidenceChanged?.();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section
      className="dc-extraction-banner"
      data-testid="extraction-proposals-banner"
      aria-label={t("decisions.extraction.bannerRegion")}
    >
      <div className="dc-extraction-banner-header">
        <button
          type="button"
          className="dc-extraction-toggle"
          data-testid="extraction-proposals-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? <ChevronDown size={16} aria-hidden /> : <ChevronRight size={16} aria-hidden />}
          <AgentEntryMark size={16}/>
          <span className="dc-extraction-title" data-testid="extraction-proposals-count">
            {pendingCount > 0
              ? t("decisions.extraction.bannerTitle", { count: pendingCount })
              : t("decisions.extraction.bannerAllReviewed")}
          </span>
        </button>
        <span className="dc-pill dc-assertion-inferred" data-testid="extraction-inferred-notice">
          {t("decisions.extraction.inferredNotice")}
        </span>
      </div>

      {error && (
        <p className="dc-error" role="alert" style={{ margin: 0 }}>
          {error}
        </p>
      )}

      {expanded && (
        <div className="dc-extraction-list" data-testid="extraction-proposals-list">
          {items.map((entry) => {
            const ev = entry.item;
            const localOutcome = resolvedMap[ev.id];
            const displayAssertion = localOutcome ?? ev.assertion;
            const confidencePct =
              entry.confidence !== undefined
                ? Math.round(entry.confidence * 100)
                : ev.provenance.confidence !== undefined
                  ? Math.round(ev.provenance.confidence * 100)
                  : undefined;

            return (
              <article
                key={ev.id}
                className={`dc-extraction-item ${
                  displayAssertion === "rejected"
                    ? "dc-extraction-item-rejected"
                    : displayAssertion === "confirmed"
                      ? "dc-extraction-item-confirmed"
                      : ""
                }`}
                data-testid={`extraction-proposal-${ev.id}`}
              >
                <div className="dc-extraction-item-top">
                  <div className="dc-chip-row">
                    <span
                      className={`dc-pill ${
                        displayAssertion === "rejected"
                          ? "dc-assertion-rejected"
                          : displayAssertion === "confirmed"
                            ? "dc-assertion-confirmed"
                            : "dc-assertion-inferred"
                      }`}
                      data-testid={`extraction-proposal-status-${ev.id}`}
                    >
                      {t(`decisions.evidence.assertion.${displayAssertion}`)}
                    </span>
                    <span className="dc-pill">
                      {t(`decisions.evidence.kind.${ev.kind}`)}
                    </span>
                    {confidencePct !== undefined && (
                      <span
                        className="dc-pill dc-source-badge"
                        data-testid={`extraction-proposal-confidence-${ev.id}`}
                      >
                        {t("decisions.extraction.confidenceBadge", { percent: confidencePct })}
                      </span>
                    )}
                    {entry.sourceKind && !entry.redacted && (
                      <span className="dc-pill dc-source-badge">
                        {t(`decisions.extraction.source.${entry.sourceKind}`)}
                      </span>
                    )}
                  </div>

                  {!localOutcome && ev.assertion === "inferred" && !entry.redacted && (entry.canConfirm || entry.canReject) && (
                    <div className="dc-chip-row">
                      {entry.canConfirm && (
                        <button
                          type="button"
                          className="dc-primary dc-btn-inline dc-btn-compact"
                          data-testid={`extraction-proposal-confirm-${ev.id}`}
                          disabled={busyId === ev.id}
                          onClick={() => void handleReview(ev.id, "confirmed")}
                        >
                          <Check size={16} aria-hidden />
                          <span>{t("decisions.evidence.confirm")}</span>
                        </button>
                      )}
                      {entry.canReject && (
                        <button
                          type="button"
                          className="dc-secondary dc-btn-inline dc-btn-compact"
                          data-testid={`extraction-proposal-reject-${ev.id}`}
                          disabled={busyId === ev.id}
                          onClick={() => void handleReview(ev.id, "rejected")}
                        >
                          <X size={16} aria-hidden />
                          <span>{t("decisions.evidence.reject")}</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {entry.redacted ? (
                  <p className="dc-muted dc-extraction-redacted">
                    <Lock size={14} aria-hidden />
                    <span>{entry.redactedReason ?? t("decisions.evidence.restrictedTitle")}</span>
                  </p>
                ) : (
                  <>
                    {ev.summary && (
                      <p className="dc-extraction-summary" data-testid={`extraction-proposal-summary-${ev.id}`}>
                        {ev.summary}
                      </p>
                    )}
                    {ev.quote?.exact && (
                      <blockquote className="dc-extraction-quote">
                        “{ev.quote.exact}”
                      </blockquote>
                    )}
                    {entry.basis.length > 0 && (
                      <div className="dc-extraction-basis" data-testid={`extraction-proposal-basis-${ev.id}`}>
                        <span className="dc-extraction-basis-label">{t("decisions.extraction.basisLabel")}</span>
                        <ul className="dc-extraction-basis-list">
                          {entry.basis.map((b, idx) => (
                            <li key={`${ev.id}-basis-${idx}`}>{b}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
