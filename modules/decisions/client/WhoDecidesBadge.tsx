import { useEffect, useState } from "react";
import { useFeatureSuite } from "@open-workspace/client-core/account";
import { attentionCardHost } from "@open-workspace/client-core/attention";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { Check, RotateCw, X } from "@open-workspace/client-core/ui/icons";
import { MaterialButton } from "@open-workspace/client-core/ui/MaterialButton";
import type { DecisionRecord } from "@open-workspace/core/decisions";
import { FEATURE_SUITES } from "@open-workspace/core/feature-suites";
import { decisionsApi, type ResolvedDecisionRightsView } from "./api";

/*
 * Live "Who decides this?" chip + delegated agent decision review/reopen cards (BP74; Z.3, Z.3a, ADR 0086).
 * Mounted cleanly inside `Decisions.tsx` detail view.
 */

interface PendingAgentDecisionView {
  pendingChangeId: string;
  status: "pending" | "confirmed" | "declined";
  optionId: string;
  optionTitle?: string;
  optionVersion?: number | null;
  agentId: string;
  delegationId: string;
  delegatingUserId: string;
  effectiveRightsSummary?: string;
  briefSummary?: string;
  rationale?: string;
  proposedAt?: string;
}

export function WhoDecidesBadge({
  decision,
  onUpdated,
}: {
  decision: DecisionRecord;
  onUpdated: (next: DecisionRecord) => void;
}) {
  const t = useT();
  const governanceEnabled = useFeatureSuite(FEATURE_SUITES.decisionsGovernance);
  const [rights, setRights] = useState<ResolvedDecisionRightsView | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const amount = typeof decision.fields?.amount === "number" ? decision.fields.amount : undefined;
  const currency = typeof decision.fields?.currency === "string" ? decision.fields.currency : undefined;

  useEffect(() => {
    let active = true;
    void decisionsApi
      .whoDecides({
        decisionTypeId: decision.typeId ?? "default",
        ...(decision.departmentId ? { departmentId: decision.departmentId } : {}),
        ...(amount !== undefined ? { amount } : {}),
        ...(currency ? { currency } : {}),
        ...(decision.sensitivityLabelId ? { sensitivityLabelId: decision.sensitivityLabelId } : {}),
        reversibility: decision.reversibility,
        ...(decision.fields ? { fields: decision.fields } : {}),
      })
      .then((res) => {
        if (active) setRights(res.matchedRuleIds.length > 0 || decision.typeId ? res : undefined);
      })
      .catch(() => {
        if (active) setRights(undefined);
      });
    return () => {
      active = false;
    };
  }, [
    decision.id,
    decision.typeId,
    decision.departmentId,
    decision.sensitivityLabelId,
    decision.reversibility,
    decision.version,
    amount,
    currency,
    decision.fields,
  ]);

  const pendingAgent = (decision.fields?.pendingAgentDecision ?? undefined) as PendingAgentDecisionView | undefined;
  const hasPendingReview =
    pendingAgent?.status === "pending" &&
    (decision.state === "open" || decision.state === "preparing" || decision.state === "ready");
  const isWithoutReviewDecided =
    governanceEnabled &&
    decision.state === "decided" &&
    decision.choice?.decidedByKind === "agent" &&
    decision.choice?.agentDecision?.mode === "without_review";
  const isWithReviewDecided =
    decision.state === "decided" &&
    decision.choice?.decidedByKind === "agent" &&
    decision.choice?.agentDecision?.mode === "with_review";

  if (!rights && !hasPendingReview && !isWithoutReviewDecided && !isWithReviewDecided) {
    return null;
  }

  async function handleReview(action: "confirm" | "decline") {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const updated = await decisionsApi.reviewAgentDecision({
        decisionId: decision.id,
        action,
      });
      setNotice(
        action === "confirm"
          ? t("decisions.agent.confirmedNotice")
          : t("decisions.agent.declinedNotice"),
      );
      onUpdated(updated);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function handleReopen() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const updated = await decisionsApi.reopenAgentDecision({
        decisionId: decision.id,
      });
      setNotice(t("decisions.agent.reopenedNotice"));
      onUpdated(updated);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  const deciderNames = rights?.deciders
    .map((d) =>
      d.delegatedFromUserId
        ? t("decisions.rights.oooPerson", { name: d.name ?? d.userId })
        : d.name ?? d.userId,
    )
    .join(", ");

  return (
    <div className="dc-rights-stack" data-testid="who-decides-section">
      {notice && (
        <p className="dc-status" role="status" data-testid="agent-decision-notice">
          {notice}
        </p>
      )}
      {error && (
        <p className="dc-error" role="alert" data-testid="agent-decision-error">
          {error}
        </p>
      )}

      {rights && (
        <div className="dc-rights-bar" data-testid="who-decides-badge">
          <span
            className={`dc-pill ${rights.callerMayDecide ? "dc-rights-self" : "dc-rights-other"}`}
            data-testid="who-decides-chip"
          >
            {rights.callerMayDecide
              ? t("decisions.rights.youMayDecide")
              : deciderNames
                ? t("decisions.rights.needsDecider", { deciders: deciderNames })
                : t("decisions.rights.noRule")}
          </span>
          {(governanceEnabled || rights.agentDecision !== "without_review") && (
            <span className="dc-pill" data-testid="who-decides-agent-mode">
              {t(`decisions.rights.agentMode.${rights.agentDecision}`)}
            </span>
          )}
          <span className="dc-muted" data-testid="who-decides-explanation">
            {rights.explanation}
          </span>
        </div>
      )}

      {(hasPendingReview || isWithoutReviewDecided) && <div className="dc-agent-attention" ref={attentionCardHost} />}

      {hasPendingReview && pendingAgent && (
        <section className="dc-agent-card dc-agent-pending" data-testid="agent-pending-review-card">
          <div className="dc-card-top">
            <strong>{t("decisions.agent.pendingTitle")}</strong>
            <span className="dc-pill dc-state-ready">{t("decisions.agent.withReviewBadge")}</span>
          </div>
          <p className="dc-muted">
            {t("decisions.agent.pendingMeta", {
              agent: pendingAgent.agentId,
              option: pendingAgent.optionTitle ?? pendingAgent.optionId,
              delegation: pendingAgent.delegationId,
            })}
          </p>
          {pendingAgent.rationale && <p>{pendingAgent.rationale}</p>}
          <div className="dc-card-actions">
            <MaterialButton
              variant="filled"
              icon={Check}
              disabled={busy}
              data-testid="agent-review-confirm-btn"
              onClick={() => void handleReview("confirm")}
            >
              {t("decisions.agent.confirm")}
            </MaterialButton>
            <MaterialButton
              variant="outlined"
              icon={X}
              disabled={busy}
              data-testid="agent-review-decline-btn"
              onClick={() => void handleReview("decline")}
            >
              {t("decisions.agent.decline")}
            </MaterialButton>
          </div>
        </section>
      )}

      {isWithoutReviewDecided && decision.choice?.agentDecision && (
        <section className="dc-agent-card dc-agent-without-review" data-testid="agent-without-review-banner">
          <div className="dc-card-top">
            <span className="dc-pill dc-agent-pill-warn" data-testid="agent-without-review-pill">
              {t("decisions.agent.withoutReviewBadge")}
            </span>
            <MaterialButton
              variant="outlined"
              icon={RotateCw}
              disabled={busy}
              data-testid="agent-reopen-btn"
              onClick={() => void handleReopen()}
            >
              {t("decisions.agent.reopen")}
            </MaterialButton>
          </div>
          <p className="dc-muted">
            {t("decisions.agent.withoutReviewMeta", {
              agent: decision.choice.agentDecision.agentId,
              delegation: decision.choice.agentDecision.delegationId,
            })}
          </p>
        </section>
      )}

      {isWithReviewDecided && decision.choice?.agentDecision && (
        <div className="dc-rights-bar" data-testid="agent-reviewed-banner">
          <span className="dc-pill dc-rights-self" data-testid="agent-reviewed-pill">
            {t("decisions.agent.reviewedBadge")}
          </span>
          <span className="dc-muted">
            {t("decisions.agent.reviewedMeta", {
              agent: decision.choice.agentDecision.agentId,
              reviewer: decision.choice.agentDecision.reviewerId ?? "",
            })}
          </span>
        </div>
      )}
    </div>
  );
}
