import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { FileText, Lock, ShieldCheck } from "@open-workspace/client-core/ui/icons";
import { policiesApi, type PolicyAnswerResult, type PolicyView } from "./policy-api";

/*
 * BP84-Lite — "My policies" View (DEC-BP-080 to 082, DEC-BP-AT-26 to 28).
 *
 * Shows active approved locked policies applicable to the signed-in user's organization
 * and departments, highlights "Updated" since last opened, lets the user open the policy
 * details + locked Drive file, and provides a "Check policy as of date" date picker & Q&A
 * that resolves exact versions in force (e.g. 20 March -> v1 vs 20 April -> v2) with zero AI model required.
 */

export interface MyPoliciesViewProps {
  locale: string;
  initialPolicyId?: string;
}

function formatDateOnly(iso: string | undefined, locale: string): string {
  if (!iso) return "—";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(parsed);
}

export function MyPoliciesView({ locale, initialPolicyId }: MyPoliciesViewProps) {
  const t = useT();
  const [asOfDate, setAsOfDate] = useState("");
  const [policies, setPolicies] = useState<PolicyView[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(initialPolicyId ?? null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // Date-aware secretary question helper
  const [question, setQuestion] = useState("");
  const [answering, setAnswering] = useState(false);
  const [answerResult, setAnswerResult] = useState<PolicyAnswerResult | null>(null);

  const loadPolicies = useCallback(async (dateFilter?: string) => {
    setLoading(true);
    setError("");
    try {
      const effectiveDate = dateFilter !== undefined ? dateFilter : asOfDate;
      const res = await policiesApi.mine(effectiveDate ? { asOf: effectiveDate } : {});
      setPolicies(res.policies);
      setSelectedId((prev) => {
        if (initialPolicyId && res.policies.some((p) => p.id === initialPolicyId)) return initialPolicyId;
        if (prev && res.policies.some((p) => p.id === prev)) return prev;
        return res.policies[0]?.id ?? null;
      });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [asOfDate]);

  useEffect(() => {
    void loadPolicies();
  }, [loadPolicies]);

  async function handleSelectPolicy(policy: PolicyView) {
    setSelectedId(policy.id);
    if (policy.updatedSinceLastOpened) {
      try {
        const res = await policiesApi.markOpened(policy.id);
        setPolicies((prev) => prev.map((p) => (p.id === policy.id ? res.policy : p)));
      } catch {
        // Non-blocking: viewing still succeeds.
      }
    }
  }

  async function handleCheckDate(event: FormEvent) {
    event.preventDefault();
    await loadPolicies(asOfDate);
    if (question.trim()) {
      setAnswering(true);
      setError("");
      try {
        const res = await policiesApi.answerForDate({
          question: question.trim(),
          ...(asOfDate ? { asOf: asOfDate } : {}),
        });
        setAnswerResult(res);
      } catch (err) {
        setError(errorText(err));
      } finally {
        setAnswering(false);
      }
    }
  }

  const selected = policies.find((p) => p.id === selectedId) ?? policies[0] ?? null;

  return (
    <section aria-labelledby="dc-policies-heading" data-testid="decisions-my-policies-section">
      <div className="dc-panel-head">
        <h1 id="dc-policies-heading">{t("projects.policies.heading")}</h1>
      </div>
      <p className="dc-muted">{t("projects.policies.subtitle")}</p>

      <form className="dc-policy-date-bar" onSubmit={(e) => void handleCheckDate(e)} data-testid="policy-as-of-form">
        <label className="dc-field dc-policy-date-field">
          <span>{t("projects.policies.checkAsOfLabel")}</span>
          <input
            type="date"
            data-testid="policy-as-of-date-input"
            value={asOfDate}
            onChange={(e) => {
              const nextDate = e.target.value;
              setAsOfDate(nextDate);
              void loadPolicies(nextDate);
            }}
          />
        </label>
        <label className="dc-field dc-policy-question-field">
          <span>{t("projects.policies.askLabel")}</span>
          <input
            type="text"
            data-testid="policy-question-input"
            value={question}
            placeholder={t("projects.policies.askPlaceholder")}
            onChange={(e) => setQuestion(e.target.value)}
          />
        </label>
        <div className="dc-policy-date-actions">
          <button
            type="submit"
            className="dc-primary"
            data-testid="policy-check-submit"
            disabled={answering || loading}
          >
            {t("projects.policies.checkButton")}
          </button>
          {asOfDate && (
            <button
              type="button"
              className="dc-secondary"
              data-testid="policy-clear-date"
              onClick={() => {
                setAsOfDate("");
                setAnswerResult(null);
                void loadPolicies("");
              }}
            >
              {t("projects.policies.resetDate")}
            </button>
          )}
        </div>
      </form>

      {error && <p className="dc-error" role="alert">{error}</p>}

      {answerResult && (
        <div className="dc-policy-answer-card" role="status" data-testid="policy-date-answer">
          <div className="dc-policy-answer-head">
            <ShieldCheck size={16} aria-hidden />
            <strong>{t("projects.policies.answerHeading")}</strong>
            {answerResult.citations[0] && (
              <span className="dc-policy-version-chip" data-testid="policy-answer-version-chip">
                {t("projects.policies.versionEffectiveChip", {
                  title: answerResult.citations[0].title,
                  version: answerResult.citations[0].versionNumber,
                  date: formatDateOnly(answerResult.citations[0].effectiveFrom, locale),
                })}
              </span>
            )}
          </div>
          <p className="dc-policy-answer-text">{answerResult.answer}</p>
        </div>
      )}

      {loading ? (
        <LoadingBar label={t("projects.policies.loading")}/>
      ) : policies.length === 0 ? (
        <p className="dc-empty" data-testid="policies-empty-state">{t("projects.policies.empty")}</p>
      ) : (
        <div className="dc-policy-grid">
          <div className="dc-policy-list" role="list" data-testid="my-policies-list">
            {policies.map((policy) => (
              <button
                key={policy.id}
                type="button"
                role="listitem"
                data-testid={`policy-card-${policy.slug}`}
                className={selected?.id === policy.id ? "dc-policy-card dc-policy-card-active" : "dc-policy-card"}
                onClick={() => void handleSelectPolicy(policy)}
              >
                <div className="dc-policy-card-head">
                  <span className="dc-policy-card-title">{policy.title}</span>
                  <div className="dc-policy-card-badges">
                    <span className="dc-policy-version-chip" data-testid={`policy-version-${policy.slug}`}>
                      {t("projects.policies.versionBadge", { version: policy.versionNumber })}
                    </span>
                    {policy.updatedSinceLastOpened && (
                      <span className="dc-policy-updated-pill" data-testid={`policy-updated-${policy.slug}`}>
                        {t("projects.policies.updatedPill")}
                      </span>
                    )}
                  </div>
                </div>
                <p className="dc-policy-card-summary">{policy.summary}</p>
                <div className="dc-policy-card-meta">
                  <span>
                    <Lock size={14} aria-hidden />{" "}
                    {t("projects.policies.effectiveFromLabel", {
                      date: formatDateOnly(policy.effectiveFrom, locale),
                    })}
                  </span>
                  <span>
                    {policy.departmentIds.length === 0
                      ? t("projects.policies.scopeOrgWide")
                      : t("projects.policies.scopeDepartment")}
                  </span>
                </div>
              </button>
            ))}
          </div>

          {selected && (
            <article className="dc-policy-detail" data-testid="policy-detail-card">
              <header className="dc-policy-detail-head">
                <div>
                  <h2>{selected.title}</h2>
                  <p className="dc-muted">
                    {t("projects.policies.versionEffectiveChip", {
                      title: selected.category,
                      version: selected.versionNumber,
                      date: formatDateOnly(selected.effectiveFrom, locale),
                    })}
                  </p>
                </div>
                {selected.driveFileId && (
                  <a
                    className="dc-secondary"
                    href={`#/drive/file/${encodeURIComponent(selected.driveFileId)}`}
                    data-testid="policy-drive-file-link"
                  >
                    <FileText size={14} aria-hidden />{" "}
                    {t("projects.policies.openLockedFile")}
                    {selected.pinnedFileVersion ? ` (v${selected.pinnedFileVersion})` : ""}
                  </a>
                )}
              </header>

              <p className="dc-policy-detail-rules" data-testid="policy-detail-rules">{selected.rulesText}</p>

              {Object.keys(selected.policyLimits).length > 0 && (
                <div className="dc-policy-limits" data-testid="policy-detail-limits">
                  <h3>{t("projects.policies.limitsHeading")}</h3>
                  <dl className="dc-dl">
                    {Object.entries(selected.policyLimits).map(([key, value]) => (
                      <div key={key}>
                        <dt>{key.replace(/[_-]+/g, " ")}</dt>
                        <dd>{typeof value === "string" ? value : JSON.stringify(value)}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
              )}
            </article>
          )}
        </div>
      )}
    </section>
  );
}
