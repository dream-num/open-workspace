import { displayDateTime } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useFeatureSuite } from "@open-workspace/client-core/account";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import {
  Check,
  Info,
  Link as LinkIcon,
  Plus,
  RotateCw,
  X,
} from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { FEATURE_SUITES } from "@open-workspace/core/feature-suites";
import {
  GRADED_OUTCOME_STATES,
  STAGE_TIME_CLASSES,
  type DecisionOutcomeLadderResult,
  type DecisionOutcomeStepView,
  type GradedOutcomeState,
  type GradedOutcomeSummary,
  type ProcessStageSummary,
  type StageTimeClass,
} from "@open-workspace/core/outcomes-stages";
import { decisionsApi } from "./api";

const STANDARD_STEP_KEYS = new Set([
  "approved",
  "quote_sent",
  "accepted_by_customer",
  "contract_signed",
  "paid",
]);

const KNOWN_ANCHOR_KINDS = new Set([
  "decision",
  "outsideRecord",
  "message",
  "mailPart",
  "paragraph",
  "cell",
  "file",
]);

interface HistorySnapshot {
  recordedAt: string;
  stepKey: string;
  label: string;
  status: string;
}

function extractSnapshots(history: DecisionOutcomeStepView[]): HistorySnapshot[] {
  const seen = new Set<string>();
  const list: HistorySnapshot[] = [];
  for (const row of history) {
    if (!row.recordedAt || seen.has(row.recordedAt)) continue;
    seen.add(row.recordedAt);
    list.push({
      recordedAt: row.recordedAt,
      stepKey: row.stepKey,
      label: row.label,
      status: row.status,
    });
  }
  return list;
}

function formatTimestamp(iso: string | undefined, locale: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return displayDateTime(ms, locale);
}

function formatDurationMs(ms: number): string {
  if (ms >= 3_600_000) return `${(ms / 3_600_000).toFixed(1)}h`;
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)}m`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

export interface OutcomeLadderPanelProps {
  decisionId: string;
  locale: string;
  canEdit?: boolean;
  onUpdated?: () => Promise<void>;
}

export function OutcomeLadderPanel({ decisionId, locale, canEdit = true, onUpdated }: OutcomeLadderPanelProps) {
  const t = useT();
  const governanceEnabled = useFeatureSuite(FEATURE_SUITES.decisionsGovernance);
  const [ladder, setLadder] = useState<DecisionOutcomeLadderResult>();
  const [liveSnapshots, setLiveSnapshots] = useState<HistorySnapshot[]>([]);
  const [stageSummary, setStageSummary] = useState<ProcessStageSummary>();
  const [outcomeSummary, setOutcomeSummary] = useState<GradedOutcomeSummary>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  // Bitemporal time-travel inspector state (Z.17 E.6 / DEC-AT-107).
  const [knownAtInput, setKnownAtInput] = useState("");
  const [asOfInput, setAsOfInput] = useState("");
  const [appliedKnownAt, setAppliedKnownAt] = useState<string | undefined>(undefined);
  const [appliedAsOf, setAppliedAsOf] = useState<string | undefined>(undefined);

  // Manual "Record step" form state (works with zero model, P.3).
  const [showRecordForm, setShowRecordForm] = useState(false);
  const [recordStepKey, setRecordStepKey] = useState("approved");
  const [customStepKey, setCustomStepKey] = useState("");
  const [customStepLabel, setCustomStepLabel] = useState("");
  const [recordGraded, setRecordGraded] = useState<GradedOutcomeState>("accepted");
  const [recordSystemName, setRecordSystemName] = useState("");
  const [recordExternalLabel, setRecordExternalLabel] = useState("");
  const [recordValidFrom, setRecordValidFrom] = useState("");
  const [recordReason, setRecordReason] = useState("");

  // Manual "Withdraw step" inline state.
  const [withdrawingKey, setWithdrawingKey] = useState<string | undefined>(undefined);
  const [withdrawReason, setWithdrawReason] = useState("");
  const [withdrawValidFrom, setWithdrawValidFrom] = useState("");

  const loadAll = useCallback(async (opts?: { knownAt?: string; asOf?: string }) => {
    setLoading(true);
    setError("");
    try {
      const [ladderRes, stagesRes, outcomesRes] = await Promise.all([
        decisionsApi.listOutcomeSteps({
          decisionId,
          ...(opts?.asOf ? { asOf: opts.asOf } : {}),
          ...(opts?.knownAt ? { knownAt: opts.knownAt } : {}),
        }),
        decisionsApi.decisionStageSummary(decisionId).catch(() => undefined),
        decisionsApi.decisionOutcomeSummary(decisionId).catch(() => undefined),
      ]);
      setLadder(ladderRes);
      if (!opts?.knownAt && !opts?.asOf) {
        setLiveSnapshots(extractSnapshots(ladderRes.history));
      }
      setStageSummary(stagesRes);
      setOutcomeSummary(outcomesRes);
      const nextPending = ladderRes.steps.find((s) => s.status === "pending");
      if (nextPending) setRecordStepKey(nextPending.stepKey);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLoading(false);
    }
  }, [decisionId]);

  useEffect(() => {
    void loadAll({ knownAt: appliedKnownAt, asOf: appliedAsOf });
  }, [loadAll, appliedKnownAt, appliedAsOf]);

  const isHistoricalView = Boolean(appliedKnownAt || appliedAsOf);

  const stepLabel = useCallback((step: DecisionOutcomeStepView): string => {
    if (STANDARD_STEP_KEYS.has(step.stepKey)) {
      return t(`decisions.outcome.step.${step.stepKey}`);
    }
    return step.label;
  }, [t]);

  // Preserve full live snapshots while inspecting historical knownAt points so users can jump freely across history.
  const historySnapshots = useMemo(() => {
    if (liveSnapshots.length > 0) return liveSnapshots;
    return ladder ? extractSnapshots(ladder.history) : [];
  }, [liveSnapshots, ladder]);

  const formatSourceBadge = useCallback((step: DecisionOutcomeStepView): string | undefined => {
    if (step.externalRecord?.systemName) return step.externalRecord.systemName;
    if (step.externalRecord?.label) return step.externalRecord.label;
    if (step.sourceAnchor) {
      const kind = step.sourceAnchor.anchor.kind;
      return KNOWN_ANCHOR_KINDS.has(kind)
        ? t(`decisions.outcome.anchorKind.${kind}`)
        : t("decisions.outcome.anchorKind.other");
    }
    if (step.actorKind) {
      return t(`decisions.outcome.actorKind.${step.actorKind}`);
    }
    return undefined;
  }, [t]);

  const stageByClass = useMemo(() => {
    const map = new Map<StageTimeClass, number>();
    for (const item of stageSummary?.stageTimeBreakdown ?? []) {
      map.set(item.stageTimeClass, item.totalDurationMs);
    }
    return map;
  }, [stageSummary]);

  async function handleRecordStep(event: React.FormEvent) {
    event.preventDefault();
    const resolvedKey = recordStepKey === "__custom__" ? customStepKey.trim() : recordStepKey;
    if (!resolvedKey) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const extLabel = recordExternalLabel.trim();
      const extSystem = recordSystemName.trim();
      const externalRecord = extLabel || extSystem
        ? {
            label: extLabel || extSystem,
            ...(extSystem ? { systemName: extSystem } : {}),
            lastSeenStatus: recordGraded,
          }
        : undefined;
      await decisionsApi.recordOutcomeStep({
        decisionId,
        stepKey: resolvedKey,
        ...(recordStepKey === "__custom__" && customStepLabel.trim() ? { label: customStepLabel.trim() } : {}),
        gradedOutcome: recordGraded,
        ...(externalRecord ? { externalRecord } : {}),
        ...(recordValidFrom.trim() ? { validFrom: recordValidFrom.trim() } : {}),
        ...(recordReason.trim() ? { reason: recordReason.trim() } : {}),
      });
      setShowRecordForm(false);
      setCustomStepKey("");
      setCustomStepLabel("");
      setRecordSystemName("");
      setRecordExternalLabel("");
      setRecordValidFrom("");
      setRecordReason("");
      setAppliedKnownAt(undefined);
      setAppliedAsOf(undefined);
      setKnownAtInput("");
      setAsOfInput("");
      setNotice(t("decisions.outcome.recordedNotice"));
      await loadAll();
      if (onUpdated) await onUpdated();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function handleWithdrawStep(event: React.FormEvent, stepKey: string) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await decisionsApi.withdrawOutcomeStep({
        decisionId,
        stepKey,
        ...(withdrawReason.trim() ? { reason: withdrawReason.trim() } : {}),
        ...(withdrawValidFrom.trim() ? { validFrom: withdrawValidFrom.trim() } : {}),
      });
      setWithdrawingKey(undefined);
      setWithdrawReason("");
      setWithdrawValidFrom("");
      setAppliedKnownAt(undefined);
      setAppliedAsOf(undefined);
      setKnownAtInput("");
      setAsOfInput("");
      setNotice(t("decisions.outcome.withdrawnNotice"));
      await loadAll();
      if (onUpdated) await onUpdated();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  const stageTotalMs = stageSummary?.totalDurationMs ?? 0;
  const hasStages = (stageSummary?.totalStages ?? 0) > 0;
  const hasGradedOutcomes = (outcomeSummary?.totalOutcomes ?? 0) > 0;

  // Lightweight Decisions Core default: concise 1-line execution/outcome status summary (BP93).
  if (!governanceEnabled) {
    if (loading && !ladder) return null;
    const latestReached = [...(ladder?.steps ?? [])].reverse().find((step) => step.status === "reached");
    return (
      <section className="dc-section-box" data-testid="outcome-status-compact">
        <div className="dc-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
          <div className="dc-chip-row">
            <strong>{t("decisions.outcome.heading")}</strong>
            {ladder ? (
              <>
                <span className="dc-pill dc-state-decided">
                  {t("decisions.outcome.completionCount", {
                    reached: ladder.summary.reachedCount,
                    total: ladder.summary.knownStepsCount,
                  })}
                </span>
                {latestReached && (
                  <span className="dc-pill">
                    {stepLabel(latestReached)}
                  </span>
                )}
                {ladder.summary.withdrawnCount > 0 && (
                  <span className="dc-pill dc-state-withdrawn">
                    {t("decisions.outcome.withdrawnCount", { count: ladder.summary.withdrawnCount })}
                  </span>
                )}
              </>
            ) : (
              <span className="dc-muted">{t("decisions.outcome.lead")}</span>
            )}
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="dc-section-box" data-testid="outcome-ladder-panel">
      <div className="dc-row" style={{ justifyContent: "space-between" }}>
        <div>
          <h2 style={{ margin: 0 }}>{t("decisions.outcome.heading")}</h2>
          <p className="dc-muted" style={{ margin: "2px 0 0" }}>{t("decisions.outcome.lead")}</p>
        </div>
        {canEdit && (
          <button
            type="button"
            className="dc-secondary dc-btn-inline"
            data-testid="outcome-record-toggle"
            onClick={() => setShowRecordForm((prev) => !prev)}
          >
            <Plus size={16} aria-hidden />
            <span>{t("decisions.outcome.recordStep")}</span>
          </button>
        )}
      </div>

      {notice && <p className="dc-status" role="status">{notice}</p>}
      {error && <p className="dc-error" role="alert">{error}</p>}

      {/* Bitemporal "As known at" inspector (Z.17 E.6 / DEC-AT-107) */}
      <div className="dc-bitemporal-bar" data-testid="outcome-ladder-bitemporal">
        <form
          className="dc-bitemporal-form"
          onSubmit={(e) => {
            e.preventDefault();
            setAppliedKnownAt(knownAtInput.trim() || undefined);
            setAppliedAsOf(asOfInput.trim() || undefined);
          }}
        >
          <label className="dc-field" style={{ flex: "1 1 200px" }}>
            {t("decisions.outcome.knownAtLabel")}
            <input
              type="text"
              data-testid="outcome-known-at-input"
              placeholder={t("decisions.outcome.timestampPlaceholder")}
              value={knownAtInput}
              onChange={(e) => setKnownAtInput(e.target.value)}
            />
          </label>
          <label className="dc-field" style={{ flex: "1 1 200px" }}>
            {t("decisions.outcome.asOfLabel")}
            <input
              type="text"
              data-testid="outcome-as-of-input"
              placeholder={t("decisions.outcome.timestampPlaceholder")}
              value={asOfInput}
              onChange={(e) => setAsOfInput(e.target.value)}
            />
          </label>
          <div className="dc-row" style={{ alignSelf: "flex-end" }}>
            <button type="submit" className="dc-secondary" data-testid="outcome-known-at-apply" disabled={loading}>
              {t("decisions.outcome.inspectTime")}
            </button>
            {isHistoricalView && (
              <button
                type="button"
                className="dc-primary dc-btn-inline"
                data-testid="outcome-known-at-reset"
                onClick={() => {
                  setKnownAtInput("");
                  setAsOfInput("");
                  setAppliedKnownAt(undefined);
                  setAppliedAsOf(undefined);
                }}
              >
                <RotateCw size={14} aria-hidden />
                <span>{t("decisions.outcome.liveView")}</span>
              </button>
            )}
          </div>
        </form>

        {historySnapshots.length > 0 && (
          <div className="dc-chip-row" data-testid="outcome-history-chips">
            <span className="dc-muted">{t("decisions.outcome.snapshotsLabel")}</span>
            {historySnapshots.map((snap, idx) => (
              <button
                key={`${snap.recordedAt}-${idx}`}
                type="button"
                className={`dc-snapshot-chip ${appliedKnownAt === snap.recordedAt ? "active" : ""}`}
                data-testid={`outcome-snapshot-chip-${idx}`}
                onClick={() => {
                  setKnownAtInput(snap.recordedAt);
                  setAsOfInput(snap.recordedAt);
                  setAppliedKnownAt(snap.recordedAt);
                  setAppliedAsOf(snap.recordedAt);
                }}
              >
                {STANDARD_STEP_KEYS.has(snap.stepKey) ? t(`decisions.outcome.step.${snap.stepKey}`) : snap.label}
                {" · "}
                {t(`decisions.outcome.status.${snap.status}`)}
              </button>
            ))}
          </div>
        )}
      </div>

      {isHistoricalView && (
        <div className="dc-historical-banner" role="status" data-testid="outcome-historical-banner">
          <Info size={16} aria-hidden />
          <span>
            {t("decisions.outcome.historicalNotice", {
              knownAt: formatTimestamp(appliedKnownAt ?? ladder?.knownAt, locale),
              asOf: formatTimestamp(appliedAsOf ?? ladder?.asOf, locale),
            })}
          </span>
        </div>
      )}

      {/* Manual Record Step inline form */}
      {canEdit && showRecordForm && (
        <form className="dc-inline-form" data-testid="outcome-record-form" onSubmit={(e) => void handleRecordStep(e)}>
          <div className="dc-row">
            <label className="dc-field" style={{ flex: "1 1 200px" }}>
              {t("decisions.outcome.stepSelect")}
              <SelectControl
                data-testid="outcome-record-step-select"
                value={recordStepKey}
                onChange={(e) => setRecordStepKey(e.target.value)}
              >
                {(ladder?.steps ?? []).map((st) => (
                  <option key={st.stepKey} value={st.stepKey}>{stepLabel(st)}</option>
                ))}
                <option value="__custom__">{t("decisions.outcome.customStepOption")}</option>
              </SelectControl>
            </label>
            <label className="dc-field" style={{ flex: "1 1 200px" }}>
              {t("decisions.outcome.gradedLabel")}
              <SelectControl
                data-testid="outcome-record-graded-select"
                value={recordGraded}
                onChange={(e) => setRecordGraded(e.target.value as GradedOutcomeState)}
              >
                {GRADED_OUTCOME_STATES.map((g) => (
                  <option key={g} value={g}>{t(`decisions.outcome.graded.${g}`)}</option>
                ))}
              </SelectControl>
            </label>
          </div>
          {recordStepKey === "__custom__" && (
            <div className="dc-row">
              <label className="dc-field" style={{ flex: "1 1 180px" }}>
                {t("decisions.outcome.customStepKey")}
                <input
                  type="text"
                  required
                  value={customStepKey}
                  onChange={(e) => setCustomStepKey(e.target.value)}
                />
              </label>
              <label className="dc-field" style={{ flex: "1 1 180px" }}>
                {t("decisions.outcome.customStepLabel")}
                <input
                  type="text"
                  value={customStepLabel}
                  onChange={(e) => setCustomStepLabel(e.target.value)}
                />
              </label>
            </div>
          )}
          <div className="dc-row">
            <label className="dc-field" style={{ flex: "1 1 180px" }}>
              {t("decisions.outcome.sourceSystem")}
              <input
                type="text"
                data-testid="outcome-record-system"
                placeholder={t("decisions.outcome.sourceSystemPlaceholder")}
                value={recordSystemName}
                onChange={(e) => setRecordSystemName(e.target.value)}
              />
            </label>
            <label className="dc-field" style={{ flex: "1 1 180px" }}>
              {t("decisions.outcome.sourceRecord")}
              <input
                type="text"
                data-testid="outcome-record-external-label"
                placeholder={t("decisions.outcome.sourceRecordPlaceholder")}
                value={recordExternalLabel}
                onChange={(e) => setRecordExternalLabel(e.target.value)}
              />
            </label>
          </div>
          <div className="dc-row">
            <label className="dc-field" style={{ flex: "1 1 200px" }}>
              {t("decisions.outcome.validFromOptional")}
              <input
                type="text"
                data-testid="outcome-record-valid-from"
                placeholder={t("decisions.outcome.timestampPlaceholder")}
                value={recordValidFrom}
                onChange={(e) => setRecordValidFrom(e.target.value)}
              />
            </label>
            <label className="dc-field" style={{ flex: "1 1 220px" }}>
              {t("decisions.outcome.noteOptional")}
              <input
                type="text"
                data-testid="outcome-record-reason"
                value={recordReason}
                onChange={(e) => setRecordReason(e.target.value)}
              />
            </label>
          </div>
          <div className="dc-row">
            <button type="submit" className="dc-primary" data-testid="outcome-record-submit" disabled={busy}>
              {t("decisions.outcome.saveStep")}
            </button>
            <button type="button" className="dc-secondary" onClick={() => setShowRecordForm(false)}>
              {t("decisions.new.cancel")}
            </button>
          </div>
        </form>
      )}

      {/* Completion summary + separated Unknown pill (never lumped into completion rate) */}
      {ladder && (
        <div className="dc-chip-row" data-testid="outcome-ladder-summary">
          <span className="dc-pill dc-state-decided">
            {t("decisions.outcome.completionCount", {
              reached: ladder.summary.reachedCount,
              total: ladder.summary.knownStepsCount,
            })}
          </span>
          {ladder.summary.completionRate !== null && (
            <span className="dc-pill">
              {t("decisions.outcome.completionRate", {
                percent: Math.round(ladder.summary.completionRate * 100),
              })}
            </span>
          )}
          {ladder.summary.withdrawnCount > 0 && (
            <span className="dc-pill dc-state-withdrawn" data-testid="outcome-ladder-withdrawn-count">
              {t("decisions.outcome.withdrawnCount", { count: ladder.summary.withdrawnCount })}
            </span>
          )}
          {ladder.summary.unknownCount > 0 && (
            <span className="dc-pill dc-pill-unknown" data-testid="outcome-ladder-unknown-pill">
              {t("decisions.outcome.unknownCount", { count: ladder.summary.unknownCount })}
            </span>
          )}
        </div>
      )}

      {/* Material Design 3 Ordered Stepper */}
      {loading && !ladder ? (
        <p className="dc-muted" role="status">{t("decisions.outcome.loading")}</p>
      ) : ladder ? (
        <ol className="dc-stepper" data-testid="outcome-ladder-stepper">
          {ladder.steps.map((step, index) => {
            const sourceText = formatSourceBadge(step);
            return (
              <li
                key={step.stepKey}
                className={`dc-step dc-step-${step.status}`}
                data-testid={`outcome-step-${step.stepKey}`}
                data-status={step.status}
              >
                <div className="dc-step-marker" aria-hidden>
                  {step.status === "reached" ? (
                    <Check size={14} />
                  ) : step.status === "withdrawn" ? (
                    <X size={14} />
                  ) : (
                    <span>{index + 1}</span>
                  )}
                </div>
                <div className="dc-step-body">
                  <div className="dc-card-top">
                    <div className="dc-chip-row">
                      <strong>{stepLabel(step)}</strong>
                      <span
                        className={`dc-pill dc-outcome-status-${step.status}`}
                        data-testid={`outcome-step-status-${step.stepKey}`}
                      >
                        {t(`decisions.outcome.status.${step.status}`)}
                      </span>
                      {step.status !== "pending" && (
                        <span
                          className={`dc-pill ${step.gradedOutcome === "unknown" ? "dc-pill-unknown" : "dc-pill-graded"}`}
                          data-testid={`outcome-step-graded-${step.stepKey}`}
                        >
                          {t(`decisions.outcome.graded.${step.gradedOutcome}`)}
                        </span>
                      )}
                      {sourceText && (
                        <span className="dc-pill dc-source-badge">
                          <LinkIcon size={12} aria-hidden />
                          <span>{sourceText}</span>
                        </span>
                      )}
                    </div>
                    {canEdit && !isHistoricalView && step.status === "reached" && (
                      <button
                        type="button"
                        className="dc-secondary dc-btn-inline"
                        data-testid={`outcome-withdraw-btn-${step.stepKey}`}
                        onClick={() => {
                          setWithdrawingKey(withdrawingKey === step.stepKey ? undefined : step.stepKey);
                          setWithdrawReason("");
                          setWithdrawValidFrom("");
                        }}
                      >
                        <X size={14} aria-hidden />
                        <span>{t("decisions.outcome.withdrawStep")}</span>
                      </button>
                    )}
                  </div>

                  {step.validFrom && (
                    <div className="dc-card-meta">
                      <span>{t("decisions.outcome.validFromMeta", { when: formatTimestamp(step.validFrom, locale) })}</span>
                      {step.validTo && (
                        <span>{t("decisions.outcome.validToMeta", { when: formatTimestamp(step.validTo, locale) })}</span>
                      )}
                      {step.recordedAt && (
                        <span>{t("decisions.outcome.recordedAtMeta", { when: formatTimestamp(step.recordedAt, locale) })}</span>
                      )}
                    </div>
                  )}

                  {step.reason && (
                    <p className="dc-muted" style={{ margin: 0 }}>{step.reason}</p>
                  )}

                  {canEdit && withdrawingKey === step.stepKey && !isHistoricalView && (
                    <form
                      className="dc-inline-form"
                      data-testid={`outcome-withdraw-form-${step.stepKey}`}
                      onSubmit={(e) => void handleWithdrawStep(e, step.stepKey)}
                    >
                      <label className="dc-field">
                        {t("decisions.outcome.withdrawReasonLabel")}
                        <input
                          type="text"
                          required
                          data-testid="outcome-withdraw-reason"
                          placeholder={t("decisions.outcome.withdrawReasonPlaceholder")}
                          value={withdrawReason}
                          onChange={(e) => setWithdrawReason(e.target.value)}
                        />
                      </label>
                      <label className="dc-field">
                        {t("decisions.outcome.withdrawValidFromLabel")}
                        <input
                          type="text"
                          data-testid="outcome-withdraw-valid-from"
                          placeholder={t("decisions.outcome.timestampPlaceholder")}
                          value={withdrawValidFrom}
                          onChange={(e) => setWithdrawValidFrom(e.target.value)}
                        />
                      </label>
                      <div className="dc-row">
                        <button type="submit" className="dc-danger" data-testid="outcome-withdraw-submit" disabled={busy}>
                          {t("decisions.outcome.confirmWithdraw")}
                        </button>
                        <button type="button" className="dc-secondary" onClick={() => setWithdrawingKey(undefined)}>
                          {t("decisions.new.cancel")}
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      ) : null}

      {/* Review view withdrawals callout (DEC-AT-107) */}
      {ladder && ladder.withdrawals.length > 0 && (
        <div className="dc-withdrawals-box" data-testid="outcome-ladder-withdrawals">
          <h3>{t("decisions.outcome.withdrawalsHeading")}</h3>
          <ul className="dc-withdrawals-list">
            {ladder.withdrawals.map((w, idx) => (
              <li key={w.id ?? `${w.stepKey}-${idx}`}>
                <strong>{STANDARD_STEP_KEYS.has(w.stepKey) ? t(`decisions.outcome.step.${w.stepKey}`) : w.label}</strong>
                {" — "}
                <span>{w.reason ?? t("decisions.outcome.status.withdrawn")}</span>
                {w.validFrom && (
                  <>
                    {" · "}
                    <span className="dc-muted">{formatTimestamp(w.validFrom, locale)}</span>
                  </>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Decision-scoped separated 6-class Stage Times & isolated Unknown Graded Outcomes */}
      {(hasStages || hasGradedOutcomes) && (
        <div className="dc-stages-subsection" data-testid="decision-stage-breakdown">
          <h3>{t("decisions.outcome.stagesHeading")}</h3>
          {hasStages && stageSummary && (
            <>
              <div
                className="dc-stage-bar"
                role="img"
                aria-label={t("decisions.outcome.stagesBarLabel")}
                data-testid="decision-stage-stacked-bar"
              >
                {STAGE_TIME_CLASSES.map((cls: StageTimeClass) => {
                  const durationMs = stageByClass.get(cls) ?? 0;
                  const pct = stageTotalMs > 0 ? (durationMs / stageTotalMs) * 100 : 0;
                  if (pct <= 0) return null;
                  return (
                    <span
                      key={cls}
                      className={`dc-stage-seg dc-stage-${cls}`}
                      style={{ width: `${Math.max(pct, 2)}%` }}
                      title={`${t(`decisions.outcome.stage.${cls}`)}: ${formatDurationMs(durationMs)}`}
                    />
                  );
                })}
              </div>
              <div className="dc-stage-legend">
                {STAGE_TIME_CLASSES.map((cls: StageTimeClass) => {
                  const durationMs = stageByClass.get(cls) ?? 0;
                  return (
                    <span key={cls} className="dc-stage-legend-item" data-stage-class={cls}>
                      <i className={`dc-stage-dot dc-stage-${cls}`} aria-hidden />
                      <span>{t(`decisions.outcome.stage.${cls}`)}</span>
                      <strong>{formatDurationMs(durationMs)}</strong>
                    </span>
                  );
                })}
              </div>
              <div className="dc-chip-row">
                <span className="dc-pill" data-testid="decision-llmops-error-rate">
                  {t("decisions.outcome.llmopsErrorRate", {
                    percent: Math.round(stageSummary.llmOpsQuality.aiErrorRate * 100),
                    count: stageSummary.llmOpsQuality.aiAttributableFailures,
                  })}
                </span>
                <span className="dc-pill">
                  {t("decisions.outcome.aiopsOutsideErrors", {
                    count: stageSummary.aiOpsRouting.outsideErrorCount,
                  })}
                </span>
                <span className="dc-pill">
                  {t("decisions.outcome.humanWaitingTotal", {
                    duration: formatDurationMs(stageSummary.humanWaiting.totalHumanWaitingMs),
                  })}
                </span>
              </div>
            </>
          )}
          {hasGradedOutcomes && outcomeSummary && (
            <div className="dc-chip-row" data-testid="decision-graded-outcomes-row">
              <span className="dc-pill dc-state-decided">
                {t("decisions.outcome.outsideSucceeded", { count: outcomeSummary.succeededCount })}
              </span>
              <span className="dc-pill dc-state-withdrawn">
                {t("decisions.outcome.outsideFailed", { count: outcomeSummary.failedCount })}
              </span>
              <span className="dc-pill dc-pill-unknown" data-testid="decision-outcome-unknown-pill">
                {t("decisions.outcome.outsideUnknown", { count: outcomeSummary.unknownCount })}
              </span>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
