import { useCallback, useEffect, useRef, useState } from "react";
import { useFeatureSuite } from "@open-workspace/client-core/account";
import { useT } from "@open-workspace/client-core/i18n";
import { displayDate } from "@open-workspace/client-core/model";
import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  GitBranch,
  Link as LinkIcon,
  Lock,
  Plus,
  ShieldCheck,
  Trash2,
  X,
} from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { passageAnchorHref, type PinnedAnchor } from "@open-workspace/core/anchors";
import { FEATURE_SUITES } from "@open-workspace/core/feature-suites";
import {
  DECISION_SCOPES,
  EVIDENCE_KINDS,
  STANCE_KINDS,
  type DecisionRecord,
  type DecisionScope,
  type EvidenceExplanation,
  type EvidenceItem,
  type EvidenceKind,
  type StanceKind,
} from "@open-workspace/core/project-records";
import {
  recordsApi,
  type EvidenceListResult,
  type EvidenceOriginGroup,
  type RecommendationLabelView,
} from "./api";
import { decisionAnchorHref } from "./knowledge-navigation";

/*
 * GM3 Decision Evidence Panel (BP89; Z.17 E.1–E.4, E.11, E.14, E.16):
 *   - Groups evidence by independent root origin with collapsible "Same source" restatements
 *     and deduplicated independent confirmation count badges.
 *   - Clearly badges Stated, Inferred (confidence %), Confirmed, Rejected, and Restricted source stubs.
 *   - One-click Confirm / Reject for the author on inferred items about their own position.
 *   - Manual "Add evidence" workflow operating with zero models configured.
 *   - Clickable anchor links and "Explain lineage" PROV-O provenance drawer.
 */

const DECISION_RESOURCE_TYPE = ["projects", "decision"].join(".");

interface DecisionEvidencePanelProps {
  decision: DecisionRecord;
  workspaceId: string;
  currentUserId?: string;
  locale: string;
  focusedEvidenceId?: string;
  refreshKey?: number;
  onRecommendationLabelsLoaded?: (labels: RecommendationLabelView[]) => void;
  onDecisionRefresh?: () => Promise<void>;
}

function formatWhen(iso: string | undefined, locale: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return displayDate(ms, locale, { dateStyle: "medium", timeStyle: "short" });
}

function anchorTargetHref(pinned: PinnedAnchor, evidenceId?: string): string | undefined {
  if (pinned.resource.id === "restricted") return undefined;
  if (pinned.anchor.kind === "decision") {
    return decisionAnchorHref(pinned.anchor, {
      ...(pinned.revision ? { revision: pinned.revision } : {}),
      ...(evidenceId ? { evidenceId } : {}),
    });
  }
  return passageAnchorHref(pinned.resource, pinned.anchor, {
    ...(pinned.revision ? { revision: pinned.revision } : {}),
  });
}

export function DecisionEvidencePanel({
  decision,
  workspaceId,
  currentUserId,
  locale,
  focusedEvidenceId,
  refreshKey = 0,
  onRecommendationLabelsLoaded,
  onDecisionRefresh,
}: DecisionEvidencePanelProps) {
  const t = useT();
  const governanceEnabled = useFeatureSuite(FEATURE_SUITES.projectsGovernance);
  const [data, setData] = useState<EvidenceListResult>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  // Add evidence form (works with zero model configured)
  const [showAdd, setShowAdd] = useState(false);
  const [kind, setKind] = useState<EvidenceKind>("position");
  const [stance, setStance] = useState<StanceKind>("agree_with_conditions");
  const [optionChoice, setOptionChoice] = useState("");
  const [quoteText, setQuoteText] = useState("");
  const [summaryText, setSummaryText] = useState("");
  const [conditionsText, setConditionsText] = useState("");
  const [scope, setScope] = useState<DecisionScope>("this_case_only");
  const [derivedFromId, setDerivedFromId] = useState("");

  // Collapsible "Same source" restatements per root origin
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});

  // Explain lineage dialog
  const [explanation, setExplanation] = useState<EvidenceExplanation>();
  const [explainLoading, setExplainLoading] = useState(false);
  const explainDialogRef = useRef<HTMLDialogElement>(null);

  const optionTitleById = new Map(decision.options.map((o) => [o.id, o.title]));
  const isClosed = decision.state === "withdrawn";
  const isGovernance = Boolean(
    currentUserId && (decision.ownerId === currentUserId || decision.deciderIds.includes(currentUserId)),
  );

  const loadEvidence = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await recordsApi.listEvidence({ decisionId: decision.id });
      setData(res);
      onRecommendationLabelsLoaded?.(res.recommendationLabels);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLoading(false);
    }
  }, [decision.id, onRecommendationLabelsLoaded]);

  useEffect(() => {
    void loadEvidence();
  }, [loadEvidence, refreshKey]);

  useEffect(() => {
    if (decision.options.length > 0 && !optionChoice) {
      const first = decision.options[0];
      setOptionChoice(`${first.id}::${first.currentVersion}`);
    }
  }, [decision.options, optionChoice]);

  useEffect(() => {
    if (!focusedEvidenceId || !data) return;
    // Auto-expand any restatement group containing the focused evidence ID.
    for (const grp of data.groups) {
      if (grp.restatements.some((r) => r.id === focusedEvidenceId)) {
        setExpandedGroups((prev) => ({ ...prev, [grp.rootOriginId]: true }));
      }
    }
    const targetEl = document.querySelector(`[data-testid="evidence-item-${CSS.escape(focusedEvidenceId)}"]`);
    if (targetEl && "scrollIntoView" in targetEl) {
      (targetEl as HTMLElement).scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [focusedEvidenceId, data]);

  useEffect(() => {
    const dialog = explainDialogRef.current;
    if (explanation && dialog && !dialog.open) {
      dialog.showModal();
    }
  }, [explanation]);

  async function handleAddSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      let optionId: string | undefined;
      let optionVersion: number | undefined;
      if (optionChoice.includes("::")) {
        const [optId, rawVer] = optionChoice.split("::");
        optionId = optId || undefined;
        const parsedVer = Number(rawVer);
        optionVersion = Number.isInteger(parsedVer) && parsedVer >= 1 ? parsedVer : undefined;
      }

      const conditions = conditionsText
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);

      const anchor: PinnedAnchor = {
        resource: { workspace: workspaceId, type: DECISION_RESOURCE_TYPE, id: decision.id },
        anchor: {
          kind: "decision",
          decisionId: decision.id,
          ...(optionId ? { optionId } : {}),
          ...(optionVersion !== undefined ? { version: optionVersion } : {}),
        },
        revision: String(decision.version),
      };

      await recordsApi.addEvidence({
        decisionId: decision.id,
        kind,
        ...(kind === "position" ? { stance } : {}),
        ...(optionId ? { optionId } : {}),
        ...(optionVersion !== undefined ? { optionVersion } : {}),
        anchor,
        ...(quoteText.trim() ? { quote: { exact: quoteText.trim() } } : {}),
        ...(summaryText.trim() ? { summary: summaryText.trim() } : {}),
        ...(conditions.length ? { conditions } : {}),
        scope,
        ...(derivedFromId ? { derivedFrom: [derivedFromId] } : {}),
      });

      setQuoteText("");
      setSummaryText("");
      setConditionsText("");
      setDerivedFromId("");
      setShowAdd(false);
      setNotice(t("projects.evidence.statusAdded"));
      await loadEvidence();
      await onDecisionRefresh?.();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirm(evidenceId: string, decisionChoice: "confirmed" | "rejected") {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await recordsApi.confirmEvidence({ evidenceId, decision: decisionChoice });
      setNotice(
        decisionChoice === "confirmed"
          ? t("projects.evidence.statusConfirmed")
          : t("projects.evidence.statusRejected"),
      );
      await loadEvidence();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function handleWithdraw(evidenceId: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await recordsApi.withdrawEvidence({ evidenceId });
      setNotice(t("projects.evidence.statusWithdrawn"));
      await loadEvidence();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function handleExplain(evidenceId: string) {
    setExplainLoading(true);
    setError("");
    try {
      const exp = await recordsApi.explainEvidence(evidenceId);
      setExplanation(exp);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setExplainLoading(false);
    }
  }

  function closeExplain() {
    explainDialogRef.current?.close();
    setExplanation(undefined);
  }

  function renderAssertionBadge(item: EvidenceItem) {
    if (item.assertion === "inferred") {
      const pct = item.provenance.confidence !== undefined
        ? Math.round(item.provenance.confidence * 100)
        : undefined;
      return (
        <span className="dc-pill dc-assertion-inferred" data-testid={`evidence-assertion-${item.id}`}>
          {pct !== undefined
            ? t("projects.evidence.assertion.inferredConfidence", { percent: pct })
            : t("projects.evidence.assertion.inferred")}
        </span>
      );
    }
    return (
      <span className={`dc-pill dc-assertion-${item.assertion}`} data-testid={`evidence-assertion-${item.id}`}>
        {t(`projects.evidence.assertion.${item.assertion}`)}
      </span>
    );
  }

  function canReviewInferred(item: EvidenceItem, redacted: boolean): boolean {
    if (redacted || item.assertion !== "inferred" || !currentUserId) return false;
    if (item.kind === "position") return item.authorId === currentUserId;
    return item.authorId === currentUserId || isGovernance;
  }

  function canWithdrawItem(item: EvidenceItem, redacted: boolean): boolean {
    if (redacted || item.assertion === "rejected" || !currentUserId) return false;
    if (item.kind === "position") return item.authorId === currentUserId;
    return item.authorId === currentUserId || isGovernance;
  }

  function renderEvidenceCard(item: EvidenceItem, redacted: boolean, isRestatement = false) {
    const focused = focusedEvidenceId === item.id;
    const href = redacted ? undefined : anchorTargetHref(item.anchor, item.id);
    const optTitle = item.optionId ? (optionTitleById.get(item.optionId) ?? item.optionId) : undefined;
    const reviewable = canReviewInferred(item, redacted);
    const withdrawable = canWithdrawItem(item, redacted);

    if (redacted) {
      return (
        <article
          key={item.id}
          className={`dc-subcard restricted ${focused ? "dc-anchor-focused" : ""}`}
          data-testid={`evidence-item-${item.id}`}
          data-redacted="true"
          data-anchor-focused={focused ? "true" : undefined}
        >
          <div className="dc-card-top">
            <div className="dc-chip-row">
              <Lock size={16} aria-hidden />
              <strong>{t("projects.evidence.restrictedTitle")}</strong>
              <span className="dc-pill">{t(`projects.evidence.kind.${item.kind}`)}</span>
              <span className="dc-pill">{t("projects.evidence.restrictedSourceBadge")}</span>
            </div>
            {governanceEnabled && (
              <button
                type="button"
                className="dc-btn-inline"
                data-testid={`evidence-explain-${item.id}`}
                disabled={explainLoading}
                onClick={() => void handleExplain(item.id)}
              >
                <GitBranch size={16} aria-hidden />
                <span>{t("projects.evidence.explain")}</span>
              </button>
            )}
          </div>
          <p className="dc-muted" style={{ margin: 0 }}>
            {t("projects.evidence.restrictedNotice", { kind: item.anchor.anchor.kind })}
          </p>
        </article>
      );
    }

    return (
      <article
        key={item.id}
        className={`dc-subcard ${isRestatement ? "dc-restatement-card" : ""} ${focused ? "dc-anchor-focused" : ""}`}
        data-testid={`evidence-item-${item.id}`}
        data-assertion={item.assertion}
        data-anchor-focused={focused ? "true" : undefined}
      >
        <div className="dc-card-top">
          <div className="dc-chip-row">
            <span className="dc-pill">{t(`projects.evidence.kind.${item.kind}`)}</span>
            {item.stance && (
              <span className={`dc-pill dc-stance-${item.stance}`}>
                {t(`projects.evidence.stance.${item.stance}`)}
              </span>
            )}
            {renderAssertionBadge(item)}
            {optTitle && (
              <span className="dc-pill">
                {optTitle}
                {item.optionVersion !== undefined ? ` · v${item.optionVersion}` : ""}
              </span>
            )}
            {item.scope && (
              <span className="dc-pill">
                {item.scope === "this_case_only"
                  ? t("projects.evidence.scopeOneOff")
                  : t(`projects.scope.${item.scope}`)}
              </span>
            )}
            {item.outcomeStepKey && (
              <span className="dc-pill">
                {["approved", "quote_sent", "accepted_by_customer", "contract_signed", "paid"].includes(item.outcomeStepKey) ? t(`projects.outcome.step.${item.outcomeStepKey}`) : item.outcomeStepKey}
                {item.gradedOutcome ? ` · ${t(`projects.outcome.graded.${item.gradedOutcome}`)}` : ""}
              </span>
            )}
          </div>
          <div className="dc-row">
            {href && (
              <a
                className="dc-anchor-link dc-btn-inline"
                href={href}
                data-testid={`evidence-anchor-link-${item.id}`}
              >
                <ExternalLink size={16} aria-hidden />
                <span>{t("projects.evidence.openAnchor")}</span>
              </a>
            )}
            {governanceEnabled && (
              <button
                type="button"
                className="dc-btn-inline"
                data-testid={`evidence-explain-${item.id}`}
                disabled={explainLoading}
                onClick={() => void handleExplain(item.id)}
              >
                <GitBranch size={16} aria-hidden />
                <span>{t("projects.evidence.explain")}</span>
              </button>
            )}
          </div>
        </div>

        {item.quote?.exact && (
          <blockquote className="dc-evidence-quote" dir="auto">
            “{item.quote.exact}”
          </blockquote>
        )}
        {item.summary && <p style={{ margin: 0 }}>{item.summary}</p>}
        {item.conditions && item.conditions.length > 0 && (
          <ul className="dc-evidence-conditions">
            {item.conditions.map((cond, idx) => (
              <li key={idx}>{cond}</li>
            ))}
          </ul>
        )}
        {item.assertion === "inferred" && item.basis && item.basis.length > 0 && (
          <p className="dc-muted" style={{ margin: 0 }}>
            <strong>{t("projects.evidence.basisLabel")}:</strong> {item.basis.join(" · ")}
          </p>
        )}

        <div className="dc-card-meta">
          {item.authorKind === "person" && item.authorId && item.authorId !== "restricted" ? (
            <PersonChip id={item.authorId} size={18} />
          ) : (
            <span>{t("projects.evidence.attributedTo", { author: item.authorId })}</span>
          )}
          <span>{formatWhen(item.recordedAt, locale)}</span>
          {item.confirmedBy && (
            <span>{t("projects.evidence.confirmedBy", { user: item.confirmedBy })}</span>
          )}
          {item.rejectedBy && (
            <span>{t("projects.evidence.rejectedBy", { user: item.rejectedBy })}</span>
          )}
        </div>

        {(reviewable || withdrawable) && (
          <div className="dc-card-actions">
            {reviewable && (
              <>
                <button
                  type="button"
                  className="dc-primary dc-btn-inline"
                  data-testid={`evidence-confirm-${item.id}`}
                  disabled={busy}
                  onClick={() => void handleConfirm(item.id, "confirmed")}
                >
                  <Check size={16} aria-hidden />
                  <span>{t("projects.evidence.confirm")}</span>
                </button>
                <button
                  type="button"
                  className="dc-secondary dc-btn-inline"
                  data-testid={`evidence-reject-${item.id}`}
                  disabled={busy}
                  onClick={() => void handleConfirm(item.id, "rejected")}
                >
                  <X size={16} aria-hidden />
                  <span>{t("projects.evidence.reject")}</span>
                </button>
              </>
            )}
            {withdrawable && (
              <button
                type="button"
                className="dc-btn-inline"
                data-testid={`evidence-withdraw-${item.id}`}
                disabled={busy}
                onClick={() => void handleWithdraw(item.id)}
              >
                <Trash2 size={16} aria-hidden />
                <span>{t("projects.evidence.withdraw")}</span>
              </button>
            )}
          </div>
        )}
      </article>
    );
  }

  function renderOriginGroup(group: EvidenceOriginGroup) {
    const isExpanded = Boolean(expandedGroups[group.rootOriginId]);
    return (
      <div
        key={group.sameSourceGroupId}
        className="dc-origin-group"
        data-testid={`evidence-group-${group.rootOriginId}`}
      >
        {renderEvidenceCard(group.primaryItem, group.redacted, false)}
        {governanceEnabled && group.sameSource && group.restatements.length > 0 && (
          <div className="dc-same-source-bar">
            <button
              type="button"
              className="dc-btn-inline"
              data-testid={`evidence-same-source-toggle-${group.rootOriginId}`}
              onClick={() =>
                setExpandedGroups((prev) => ({
                  ...prev,
                  [group.rootOriginId]: !prev[group.rootOriginId],
                }))
              }
            >
              {isExpanded ? <ChevronDown size={16} aria-hidden /> : <ChevronRight size={16} aria-hidden />}
              <span className="dc-pill dc-same-source-pill" data-testid="evidence-same-source-badge">
                {t("projects.evidence.sameSourceBadge")}
              </span>
              <span>
                {t("projects.evidence.sameSourceSummary", {
                  appearances: group.appearancesCount,
                  restatements: group.restatementCount,
                })}
              </span>
            </button>
            {isExpanded && (
              <div className="dc-restatement-list">
                {group.restatements.map((restate) =>
                  renderEvidenceCard(
                    restate,
                    Boolean(restate.metadata?.redacted),
                    true,
                  ),
                )}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  const allLinkableItems = (data?.items ?? []).filter((item) => !item.metadata?.redacted);

  return (
    <section className="dc-section-box" data-testid="decision-evidence-panel">
      <div className="dc-row" style={{ justifyContent: "space-between" }}>
        <div className="dc-chip-row">
          <h2 style={{ margin: 0 }}>{t("projects.evidence.heading")}</h2>
          {governanceEnabled && data && (
            <>
              <span
                className="dc-pill dc-independent-pill"
                data-testid="evidence-independent-count"
              >
                <ShieldCheck size={14} aria-hidden />
                <span>
                  {t("projects.evidence.independentConfirmations", {
                    count: data.summary.independentConfirmations,
                  })}
                </span>
              </span>
              <span className="dc-pill" data-testid="evidence-appearances-count">
                {t("projects.evidence.originsAndAppearances", {
                  origins: data.summary.independentCount,
                  appearances: data.summary.totalAppearances,
                })}
              </span>
            </>
          )}
        </div>
        {!isClosed && (
          <button
            type="button"
            className="dc-secondary dc-btn-inline"
            data-testid="evidence-add-toggle"
            onClick={() => setShowAdd(!showAdd)}
          >
            <Plus size={16} aria-hidden />
            <span>{t("projects.evidence.addToggle")}</span>
          </button>
        )}
      </div>

      {notice && <p className="dc-status" role="status">{notice}</p>}
      {error && <p className="dc-error" role="alert">{error}</p>}

      {showAdd && !isClosed && (
        <form
          className="dc-inline-form"
          data-testid="evidence-add-form"
          onSubmit={(e) => void handleAddSubmit(e)}
        >
          <div className="dc-row">
            <label className="dc-field" style={{ flex: "1 1 160px" }}>
              {t("projects.evidence.kindLabel")}
              <SelectControl
                data-testid="evidence-add-kind"
                value={kind}
                onChange={(e) => setKind(e.target.value as EvidenceKind)}
              >
                {EVIDENCE_KINDS.map((k) => (
                  <option key={k} value={k}>{t(`projects.evidence.kind.${k}`)}</option>
                ))}
              </SelectControl>
            </label>
            {kind === "position" && (
              <label className="dc-field" style={{ flex: "1 1 180px" }}>
                {t("projects.evidence.stanceLabel")}
                <SelectControl
                  data-testid="evidence-add-stance"
                  value={stance}
                  onChange={(e) => setStance(e.target.value as StanceKind)}
                >
                  {STANCE_KINDS.map((s) => (
                    <option key={s} value={s}>{t(`projects.evidence.stance.${s}`)}</option>
                  ))}
                </SelectControl>
              </label>
            )}
            <label className="dc-field" style={{ flex: "1 1 160px" }}>
              {t("projects.detail.scope")}
              <SelectControl
                data-testid="evidence-add-scope"
                value={scope}
                onChange={(e) => setScope(e.target.value as DecisionScope)}
              >
                {DECISION_SCOPES.map((sc) => (
                  <option key={sc} value={sc}>{t(`projects.scope.${sc}`)}</option>
                ))}
              </SelectControl>
            </label>
          </div>

          {decision.options.length > 0 && (
            <label className="dc-field">
              {t("projects.evidence.targetOptionLabel")}
              <SelectControl
                data-testid="evidence-add-option"
                value={optionChoice}
                onChange={(e) => setOptionChoice(e.target.value)}
              >
                <option value="">{t("projects.evidence.targetWholeDecision")}</option>
                {decision.options.flatMap((opt) =>
                  opt.versions.map((ver) => (
                    <option key={`${opt.id}::${ver.version}`} value={`${opt.id}::${ver.version}`}>
                      {opt.title} (v{ver.version})
                    </option>
                  )),
                )}
              </SelectControl>
            </label>
          )}

          <label className="dc-field">
            {t("projects.evidence.quoteLabel")}
            <textarea
              data-testid="evidence-add-quote"
              value={quoteText}
              placeholder={t("projects.evidence.quotePlaceholder")}
              onChange={(e) => setQuoteText(e.target.value)}
            />
          </label>

          <label className="dc-field">
            {t("projects.evidence.summaryLabel")}
            <input
              type="text"
              data-testid="evidence-add-summary"
              value={summaryText}
              placeholder={t("projects.evidence.summaryPlaceholder")}
              onChange={(e) => setSummaryText(e.target.value)}
            />
          </label>

          <label className="dc-field">
            {t("projects.evidence.conditionsLabel")}
            <textarea
              data-testid="evidence-add-conditions"
              value={conditionsText}
              placeholder={t("projects.evidence.conditionsPlaceholder")}
              onChange={(e) => setConditionsText(e.target.value)}
            />
          </label>

          {governanceEnabled && allLinkableItems.length > 0 && (
            <label className="dc-field">
              {t("projects.evidence.derivedFromLabel")}
              <SelectControl
                data-testid="evidence-add-derived-from"
                value={derivedFromId}
                onChange={(e) => setDerivedFromId(e.target.value)}
              >
                <option value="">{t("projects.evidence.independentOriginOption")}</option>
                {allLinkableItems.map((it) => (
                  <option key={it.id} value={it.id}>
                    {t(`projects.evidence.kind.${it.kind}`)} · {it.quote?.exact?.slice(0, 60) || it.summary?.slice(0, 60) || it.id}
                  </option>
                ))}
              </SelectControl>
            </label>
          )}

          <div className="dc-row">
            <button
              type="submit"
              className="dc-primary"
              data-testid="evidence-add-submit"
              disabled={busy}
            >
              {t("projects.evidence.addSubmit")}
            </button>
            <button type="button" className="dc-secondary" onClick={() => setShowAdd(false)}>
              {t("projects.new.cancel")}
            </button>
          </div>
        </form>
      )}

      {loading && !data ? (
        <LoadingBar label={t("projects.evidence.loading")}/>
      ) : !data || data.groups.length === 0 ? (
        <p className="dc-muted">{t("projects.evidence.empty")}</p>
      ) : (
        <div className="dc-stack">
          {data.groups.map(renderOriginGroup)}
        </div>
      )}

      {explanation && (
        <dialog
          ref={explainDialogRef}
          className="dc-modal"
          data-testid="evidence-explain-dialog"
          onCancel={(e) => {
            e.preventDefault();
            closeExplain();
          }}
        >
          <div className="dc-panel-head">
            <h2>{t("projects.evidence.explainTitle")}</h2>
            <button
              type="button"
              className="dc-icon-btn"
              aria-label={t("projects.new.close")}
              onClick={closeExplain}
            >
              <X size={20} aria-hidden />
            </button>
          </div>

          <div className="dc-stack">
            <dl className="dc-dl">
              <div>
                <dt>{t("projects.evidence.explainRootOrigin")}</dt>
                <dd data-testid="explain-root-origin">{explanation.rootOriginId}</dd>
              </div>
              <div>
                <dt>{t("projects.evidence.explainIndependentCount")}</dt>
                <dd data-testid="explain-independent-count">{explanation.independentCount}</dd>
              </div>
              <div>
                <dt>{t("projects.evidence.explainAttributedTo")}</dt>
                <dd>{explanation.item.provenance.wasAttributedTo}</dd>
              </div>
              <div>
                <dt>{t("projects.evidence.explainActivity")}</dt>
                <dd>{explanation.item.provenance.wasGeneratedBy.kind}</dd>
              </div>
              <div>
                <dt>{t("projects.evidence.explainRecordedAt")}</dt>
                <dd>{formatWhen(explanation.item.provenance.generatedAtTime, locale)}</dd>
              </div>
            </dl>

            <div>
              <h3>{t("projects.evidence.explainLineageChain")}</h3>
              <ol className="dc-lineage-list" data-testid="explain-lineage-chain">
                {explanation.lineageChain.map((step) => (
                  <li key={step.id}>
                    <LinkIcon size={16} aria-hidden />
                    <span>
                      <strong>{t(`projects.evidence.kind.${step.kind}`)}</strong> ({step.assertion}) —{" "}
                      {step.quote?.exact || step.summary || step.id}
                    </span>
                  </li>
                ))}
              </ol>
            </div>

            {explanation.restatements.length > 0 && (
              <div>
                <h3>{t("projects.evidence.explainRestatements", { count: explanation.restatements.length })}</h3>
                <ul className="dc-lineage-list" data-testid="explain-restatements">
                  {explanation.restatements.map((r) => (
                    <li key={r.id}>
                      <span>{t(`projects.evidence.kind.${r.kind}`)} · {r.quote?.exact || r.summary || r.id}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {explanation.basis.length > 0 && (
              <div>
                <h3>{t("projects.evidence.basisLabel")}</h3>
                <ul className="dc-lineage-list">
                  {explanation.basis.map((b, idx) => (
                    <li key={idx}>{b}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          <div className="dc-modal-footer">
            <button type="button" className="dc-primary" onClick={closeExplain}>
              {t("projects.evidence.explainClose")}
            </button>
          </div>
        </dialog>
      )}
    </section>
  );
}
