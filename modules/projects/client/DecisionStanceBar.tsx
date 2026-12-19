import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability } from "@open-workspace/client-core/capabilities";
import type { DecisionStanceProposalTarget } from "@open-workspace/client-core/decision-stance-slot";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { errorText } from "@open-workspace/client-core/shell";
import { QUICK_STANCE_KINDS, type QuickStanceKind } from "@open-workspace/core/project-records";
import type { EventEnvelope } from "@open-workspace/core/event";
import "./decision-stance-bar.css";

interface StanceItemView {
  id: string;
  decisionId: string;
  proposalId?: string;
  optionId: string;
  optionVersion: number;
  userId: string;
  userName?: string;
  stance: QuickStanceKind;
  conditionText?: string;
  questionText?: string;
  assertion: "stated";
  setByAgentId?: string;
  onBehalfOfUserId?: string;
  sourcePlatform?: string;
  validFrom: string;
  validTo?: string;
  recordedAt: string;
  supersededAt?: string;
}

interface DeciderInfo {
  userId: string;
  name: string;
}

interface StanceListResponse {
  decisionId?: string;
  decisionState?: string;
  proposals: Array<{
    id: string;
    decisionId: string;
    decisionQuestion?: string;
    optionId: string;
    optionTitle?: string;
    optionVersion: number;
  }>;
  stances: StanceItemView[];
  history?: StanceItemView[];
  deciders: DeciderInfo[];
  deciderNotice: string;
}

const STANCE_EVENT_PREFIX = ["projects", "stance", ""].join(".");
const STANCE_LIVE_EVENTS = ["proposed", "set", "withdrawn"].map((name) => STANCE_EVENT_PREFIX + name);

/** Existing requests live on their record, even if their source was a chat, comment or meeting. */
export function RecordStances({ decisionId }: { decisionId: string }) {
  const [targets, setTargets] = useState<DecisionStanceProposalTarget[]>([]);
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion(value => value + 1), []);
  useLiveEvents([STANCE_LIVE_EVENTS[0], "authorization.access.changed"], refresh, refresh);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setTargets([]);
    type Proposal = Pick<DecisionStanceProposalTarget, "decisionId" | "anchor" | "optionId" | "optionVersion"> & {
      id: string; sourceKind: string;
    };
    void callCapability<{ proposals: Proposal[] }>("projects.stance.list", { decisionId }, { signal }).then(({ proposals }) => {
      if (signal.aborted) return;
      const seen = new Set<string>();
      const visible: DecisionStanceProposalTarget[] = [];
      for (const proposal of proposals) {
        const key = JSON.stringify([proposal.optionId, proposal.optionVersion]);
        if (proposal.decisionId !== decisionId || seen.has(key) || !proposal.anchor) continue;
        seen.add(key);
        visible.push({
          decisionId, anchor: proposal.anchor, proposalEvidenceId: proposal.id,
          optionId: proposal.optionId, optionVersion: proposal.optionVersion,
          sourceKind: proposal.sourceKind === "office_comment" ? "comment" : proposal.sourceKind === "minutes_item" ? "minutes" : "chat",
        });
      }
      setTargets(visible);
    }).catch(() => { if (!signal.aborted) setTargets([]); });
    return () => controller.abort();
  }, [decisionId, version]);
  return <>{targets.map(target => <DecisionStanceBar key={target.proposalEvidenceId} target={target}/>)}</>;
}

export default function DecisionStanceBar({ target }: { target: DecisionStanceProposalTarget }) {
  const t = useT();
  const session = useSession();
  const me = session?.principal?.user?.id ?? "";

  const [data, setData] = useState<StanceListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pendingInputMode, setPendingInputMode] = useState<"agree_with_conditions" | "question" | null>(null);
  const [inlineText, setInlineText] = useState("");
  const [showHistory, setShowHistory] = useState(false);

  const load = useCallback(
    async (includeHistory = showHistory) => {
      try {
        const res = await callCapability<StanceListResponse>("projects.stance.list", {
          decisionId: target.decisionId,
          optionId: target.optionId,
          optionVersion: target.optionVersion,
          includeHistory,
        });
        setData(res);
        setError("");
      } catch (failure) {
        setError(errorText(failure));
      } finally {
        setLoading(false);
      }
    },
    [target.decisionId, target.optionId, target.optionVersion, showHistory],
  );

  useEffect(() => {
    setLoading(true);
    void load(showHistory);
  }, [load, showHistory]);

  useLiveEvents(
    STANCE_LIVE_EVENTS,
    useCallback(
      (event: EventEnvelope) => {
        if (event.type.startsWith(STANCE_EVENT_PREFIX)) {
          const d = event.data as { decisionId?: string } | undefined;
          if (!d?.decisionId || d.decisionId === target.decisionId) {
            void load(showHistory);
          }
        }
      },
      [load, showHistory, target.decisionId],
    ),
  );

  const myActiveStance = data?.stances.find((s) => s.userId === me);

  async function submitStance(stance: QuickStanceKind, text?: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await callCapability("projects.stance.set", {
        decisionId: target.decisionId,
        optionId: target.optionId,
        optionVersion: target.optionVersion,
        stance,
        ...(stance === "agree_with_conditions" ? { conditionText: text?.trim() } : {}),
        ...(stance === "question" ? { questionText: text?.trim() } : {}),
        anchor: target.anchor,
        ...(target.proposalEvidenceId ? { proposalId: target.proposalEvidenceId } : {}),
        sourcePlatform: `ow:${target.sourceKind}`,
      });
      setPendingInputMode(null);
      setInlineText("");
      await load(showHistory);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function withdraw() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await callCapability("projects.stance.withdraw", {
        decisionId: target.decisionId,
        optionId: target.optionId,
        optionVersion: target.optionVersion,
      });
      setPendingInputMode(null);
      setInlineText("");
      await load(showHistory);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  function onChipClick(stance: QuickStanceKind) {
    if (stance === "agree_with_conditions" || stance === "question") {
      if (pendingInputMode === stance) {
        setPendingInputMode(null);
        setInlineText("");
        return;
      }
      setPendingInputMode(stance);
      setInlineText(
        stance === "agree_with_conditions"
          ? (myActiveStance?.conditionText ?? "")
          : (myActiveStance?.questionText ?? ""),
      );
      return;
    }
    void submitStance(stance);
  }

  function onInlineSubmit(event: FormEvent) {
    event.preventDefault();
    if (!pendingInputMode || !inlineText.trim()) return;
    void submitStance(pendingInputMode, inlineText.trim());
  }

  const proposalMeta = data?.proposals.find((p) => p.id === target.proposalEvidenceId) ?? data?.proposals[0];
  const deciderNames = data?.deciders?.length
    ? data.deciders.map((d) => d.name || d.userId).join(", ")
    : t("projects.stance.designatedDecider");
  const deciderNoticeText = t("projects.stance.deciderNotice", { decider: deciderNames });
  const priorHistory = (data?.history ?? []).filter((row) => Boolean(row.validTo || row.supersededAt));

  return (
    <section
      className="ds-bar"
      data-testid="decision-stance-bar"
      data-decision-id={target.decisionId}
      data-option-id={target.optionId}
      data-option-version={String(target.optionVersion)}
      aria-label={t("projects.stance.regionLabel")}
    >
      <div className="ds-header">
        <span className="ds-proposal-meta">
          <a href={`#/projects/${encodeURIComponent(target.decisionId)}`}>
            {proposalMeta?.decisionQuestion ?? t("projects.stance.openDecision")}
          </a>
          {proposalMeta?.optionTitle && (
            <span>
              · {proposalMeta.optionTitle} (v{target.optionVersion})
            </span>
          )}
        </span>
        <p className="ds-notice" data-testid="stance-decider-notice">
          {deciderNoticeText}
        </p>
      </div>

      <div className="ds-chips" role="group" aria-label={t("projects.stance.actionsLabel")}>
        {QUICK_STANCE_KINDS.map((kind) => {
          const active = myActiveStance?.stance === kind;
          return (
            <button
              key={kind}
              type="button"
              className={`ds-chip${active ? " active" : ""}`}
              data-testid={`stance-btn-${kind}`}
              aria-pressed={active}
              disabled={busy || loading}
              onClick={() => onChipClick(kind)}
            >
              {t(`projects.stance.kind.${kind}`)}
            </button>
          );
        })}
        {myActiveStance && (
          <button
            type="button"
            className="ds-chip ds-withdraw"
            data-testid="stance-btn-withdraw"
            disabled={busy || loading}
            onClick={() => void withdraw()}
          >
            {t("projects.stance.withdraw")}
          </button>
        )}
      </div>

      {pendingInputMode && (
        <form className="ds-inline-form" onSubmit={onInlineSubmit} data-testid="stance-inline-form">
          <input
            type="text"
            value={inlineText}
            disabled={busy}
            autoFocus
            data-testid={
              pendingInputMode === "agree_with_conditions" ? "stance-condition-input" : "stance-question-input"
            }
            aria-label={
              pendingInputMode === "agree_with_conditions"
                ? t("projects.stance.conditionPlaceholder")
                : t("projects.stance.questionPlaceholder")
            }
            placeholder={
              pendingInputMode === "agree_with_conditions"
                ? t("projects.stance.conditionPlaceholder")
                : t("projects.stance.questionPlaceholder")
            }
            onChange={(e) => setInlineText(e.target.value)}
          />
          <button
            type="submit"
            className="ds-inline-submit"
            data-testid="stance-inline-submit"
            disabled={busy || !inlineText.trim()}
          >
            {t("projects.stance.save")}
          </button>
          <button
            type="button"
            className="ds-inline-cancel"
            disabled={busy}
            onClick={() => {
              setPendingInputMode(null);
              setInlineText("");
            }}
          >
            {t("projects.stance.cancel")}
          </button>
        </form>
      )}

      {error && (
        <p className="ds-error" role="alert">
          {error}
        </p>
      )}

      {data && data.stances.length > 0 && (
        <ul className="ds-list" data-testid="stance-list">
          {data.stances.map((item) => (
            <li key={item.id} className="ds-row" data-testid={`stance-row-${item.userId}`}>
              <span className="ds-person"><PersonChip id={item.userId} name={item.userName} size={22}/></span>
              <span className={`ds-pill ${item.stance}`}>{t(`projects.stance.kind.${item.stance}`)}</span>
              {item.conditionText && <span className="ds-detail">“{item.conditionText}”</span>}
              {item.questionText && <span className="ds-detail">“{item.questionText}”</span>}
              {item.setByAgentId && (
                <span className="ds-badge" data-testid="stance-agent-badge">
                  {t("projects.stance.setByAgent")}
                </span>
              )}
              {item.sourcePlatform && !item.sourcePlatform.startsWith("ow:") && (
                <span className="ds-badge">{item.sourcePlatform}</span>
              )}
            </li>
          ))}
        </ul>
      )}

      <button
        type="button"
        className="ds-history-toggle"
        data-testid="stance-history-toggle"
        onClick={() => setShowHistory((prev) => !prev)}
      >
        {showHistory ? t("projects.stance.hideHistory") : t("projects.stance.showHistory")}
      </button>

      {showHistory && (
        <ul className="ds-history-list" data-testid="stance-history-list">
          {priorHistory.length === 0 ? (
            <li>{t("projects.stance.noHistory")}</li>
          ) : (
            priorHistory.map((row) => (
              <li key={row.id} data-testid={`stance-history-row-${row.id}`}>
                <PersonChip id={row.userId} name={row.userName} size={22}/> · {t(`projects.stance.kind.${row.stance}`)}
                {row.conditionText ? ` — “${row.conditionText}”` : ""}
                {row.questionText ? ` — “${row.questionText}”` : ""} ({t("projects.stance.superseded")})
              </li>
            ))
          )}
        </ul>
      )}
    </section>
  );
}
