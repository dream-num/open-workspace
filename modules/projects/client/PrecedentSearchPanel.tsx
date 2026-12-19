import { useCallback, useEffect, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { displayDate } from "@open-workspace/client-core/model";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { BookOpen, Clock3, Search, ShieldCheck, TriangleAlert } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { DECISION_SCOPES, type DecisionScope } from "@open-workspace/core/project-records";
import {
  decisionBriefApi,
  type DecisionPrecedentMatch,
  type ExceptionCountResult,
} from "./brief-api";

export interface PrecedentSearchPanelProps {
  locale: string;
  initialQuery?: string;
  excludeDecisionId?: string;
  typeId?: string;
  projectId?: string;
}

function formatIso(iso: string | undefined, locale: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return displayDate(ms, locale, { dateStyle: "medium", timeStyle: "short" });
}

export function PrecedentSearchPanel({
  locale,
  initialQuery = "",
  excludeDecisionId,
  typeId: defaultTypeId = "",
  projectId,
}: PrecedentSearchPanelProps) {
  const t = useT();
  const [query, setQuery] = useState(initialQuery);
  const [typeFilter, setTypeFilter] = useState(defaultTypeId);
  const [scopeFilter, setScopeFilter] = useState<"" | DecisionScope>("");
  const [knownAtDate, setKnownAtDate] = useState("");
  const [results, setResults] = useState<DecisionPrecedentMatch[]>([]);
  const [rankingMode, setRankingMode] = useState<"semantic" | "deterministic">("deterministic");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [exceptionSummary, setExceptionSummary] = useState<ExceptionCountResult | undefined>();

  const runSearch = useCallback(
    async (overrides?: { query?: string; typeId?: string; scope?: "" | DecisionScope; knownAt?: string }) => {
      setLoading(true);
      setError("");
      const q = overrides?.query ?? query;
      const typ = overrides?.typeId ?? typeFilter;
      const sc = overrides?.scope ?? scopeFilter;
      const ka = overrides?.knownAt ?? knownAtDate;
      try {
        const res = await decisionBriefApi.searchPrecedents({
          query: q.trim(),
          ...(typ.trim() ? { typeId: typ.trim() } : {}),
          ...(projectId ? { projectId } : {}),
          ...(sc ? { scope: sc } : {}),
          ...(ka ? { knownAt: ka.includes("T") ? ka : `${ka}T23:59:59.999Z` } : {}),
          ...(excludeDecisionId ? { excludeDecisionId } : {}),
          limit: 30,
        });
        setResults(res.precedents);
        setRankingMode(res.rankingMode);
      } catch (failure) {
        setError(errorText(failure));
      } finally {
        setLoading(false);
      }
    },
    [query, typeFilter, scopeFilter, knownAtDate, projectId, excludeDecisionId],
  );

  useEffect(() => {
    void runSearch();
    // Initial load when panel mounts or decision context changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [excludeDecisionId, projectId]);

  async function inspectPolicyExceptions(policyId: string) {
    setError("");
    try {
      const count = await decisionBriefApi.exceptionCount({ policyId });
      setExceptionSummary(count);
    } catch (failure) {
      setError(errorText(failure));
    }
  }

  return (
    <section className="dc-stack" data-testid="precedent-search-panel">
      <div className="dc-panel-head" style={{ marginBottom: 4 }}>
        <div className="dc-row">
          <BookOpen size={20} aria-hidden />
          <h2 style={{ margin: 0 }}>{t("projects.precedents.heading")}</h2>
        </div>
        <span className="dc-pill" data-testid="precedent-ranking-mode">
          {t(`projects.precedents.ranking.${rankingMode}`)}
        </span>
      </div>
      <p className="dc-muted" style={{ marginTop: 0 }}>{t("projects.precedents.subtitle")}</p>

      <form
        className="dc-filters"
        onSubmit={(e) => {
          e.preventDefault();
          void runSearch();
        }}
      >
        <label style={{ flex: "1 1 220px" }}>
          {t("projects.precedents.queryLabel")}
          <input
            type="search"
            data-testid="precedent-search-query"
            value={query}
            placeholder={t("projects.precedents.queryPlaceholder")}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <label>
          {t("projects.filter.type")}
          <input
            type="text"
            value={typeFilter}
            placeholder={t("projects.filter.typePlaceholder")}
            onChange={(e) => setTypeFilter(e.target.value)}
          />
        </label>
        <label>
          {t("projects.detail.scope")}
          <SelectControl
            data-testid="precedent-search-scope"
            value={scopeFilter}
            onChange={(e) => setScopeFilter(e.target.value as "" | DecisionScope)}
          >
            <option value="">{t("projects.precedents.allScopes")}</option>
            {DECISION_SCOPES.map((sc) => (
              <option key={sc} value={sc}>{t(`projects.scope.${sc}`)}</option>
            ))}
          </SelectControl>
        </label>
        <label>
          {t("projects.precedents.knownAtLabel")}
          <input
            type="date"
            data-testid="precedent-search-known-at"
            value={knownAtDate}
            onChange={(e) => setKnownAtDate(e.target.value)}
          />
        </label>
        <button type="submit" className="dc-primary dc-btn-inline" data-testid="precedent-search-submit" disabled={loading}>
          <Search size={16} aria-hidden />
          <span>{t("projects.precedents.searchButton")}</span>
        </button>
      </form>

      {error && <p className="dc-error" role="alert">{error}</p>}

      {exceptionSummary && (
        <div
          className={exceptionSummary.reviewRecommended ? "dc-brief-warning-banner" : "dc-no-model-notice"}
          role="status"
          data-testid="precedent-exception-summary"
        >
          <ShieldCheck size={18} aria-hidden />
          <div className="dc-stack" style={{ gap: 2 }}>
            <strong>
              {t("projects.precedents.exceptionSummary", {
                policyId: exceptionSummary.policyId,
                count: exceptionSummary.oneOffCount,
                days: exceptionSummary.windowDays,
                threshold: exceptionSummary.threshold,
              })}
            </strong>
            {exceptionSummary.reviewRecommended && (
              <span>{t("projects.precedents.exceptionReviewRecommended")}</span>
            )}
          </div>
        </div>
      )}

      {loading ? (
        <LoadingBar label={t("projects.precedents.loading")}/>
      ) : results.length === 0 ? (
        <p className="dc-empty" data-testid="precedent-search-empty">{t("projects.precedents.empty")}</p>
      ) : (
        <div className="dc-list" data-testid="precedent-search-results">
          {results.map((prec) => (
            <article key={prec.decisionId} className="dc-card" data-testid={`precedent-card-${prec.decisionId}`}>
              <div className="dc-card-top">
                <a className="dc-card-title" href={`#/projects/${encodeURIComponent(prec.decisionId)}`}>
                  {prec.question}
                </a>
                <div className="dc-chip-row">
                  <span className={`dc-pill dc-state-${prec.state}`}>{t(`projects.state.${prec.state}`)}</span>
                  {prec.scope === "this_case_only" ? (
                    <span className="dc-pill dc-one-off-chip" data-testid="precedent-one-off-chip">
                      <TriangleAlert size={14} aria-hidden />
                      <span>{t("projects.evidence.scopeOneOff")}</span>
                    </span>
                  ) : (
                    <span className="dc-pill">{t(`projects.scope.${prec.scope}`)}</span>
                  )}
                  <span className="dc-pill">
                    {t("projects.precedents.similarityScore", {
                      percent: Math.round(prec.similarityScore * 100),
                    })}
                  </span>
                </div>
              </div>

              {prec.scope === "this_case_only" && (
                <p className="dc-one-off-caution" data-testid="precedent-one-off-caution">
                  {t("projects.precedents.oneOffCaution")}
                </p>
              )}

              <div className="dc-card-meta">
                {prec.chosenOptionTitle && (
                  <span>{t("projects.precedents.outcomeLabel", { option: prec.chosenOptionTitle })}</span>
                )}
                {prec.decidedAt && (
                  <span>
                    <Clock3 size={16} aria-hidden />{" "}
                    {t("projects.precedents.decidedOn", { when: formatIso(prec.decidedAt, locale) })}
                  </span>
                )}
                {prec.inForceAtKnownAt && (
                  <span className="dc-pill dc-state-decided">{t("projects.precedents.inForceBadge")}</span>
                )}
                {prec.typeId && <span>{prec.typeId}</span>}
              </div>

              {prec.rationale && <p className="dc-muted" style={{ margin: 0 }}>{prec.rationale}</p>}

              {prec.conditions.length > 0 && (
                <div className="dc-chip-row" data-testid={`precedent-conditions-${prec.decisionId}`}>
                  {prec.conditions.map((cond) => (
                    <span key={cond.id} className="dc-pill" data-testid="precedent-condition-chip">
                      {cond.conditionText}
                      {cond.watchable ? ` · ${t("projects.conditions.watchableBadge")}` : ""}
                    </span>
                  ))}
                </div>
              )}

              {prec.policyIds && prec.policyIds.length > 0 && (
                <div className="dc-row">
                  {prec.policyIds.map((pid) => (
                    <button
                      key={pid}
                      type="button"
                      className="dc-secondary"
                      data-testid={`precedent-check-exceptions-${pid}`}
                      onClick={() => void inspectPolicyExceptions(pid)}
                    >
                      {t("projects.precedents.checkExceptions", { policyId: pid })}
                    </button>
                  ))}
                </div>
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
