import { useCallback, useEffect, useState } from "react";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { useModelsConfigured } from "@open-workspace/client-core/account";
import { AiFeedbackControls } from "@open-workspace/client-core/AiFeedbackControls";
import { useT } from "@open-workspace/client-core/i18n";
import { displayDate } from "@open-workspace/client-core/model";
import { errorText } from "@open-workspace/client-core/shell";
import {
  Clock3,
  FileText,
  Info,
  Lock,
  Plus,
  Send,
  ShieldCheck,
  TriangleAlert,
} from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { DECISION_SCOPES, type DecisionRecord, type DecisionScope } from "@open-workspace/core/decisions";
import {
  decisionBriefApi,
  type DecisionBriefView,
  type DecisionConditionView,
  type ShareBriefResult,
} from "./brief-api";

export interface DecisionBriefPanelProps {
  decision: DecisionRecord;
  locale: string;
  canEdit: boolean;
  onUpdated?: () => void;
}

function formatIso(iso: string | undefined, locale: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return displayDate(ms, locale, { dateStyle: "medium", timeStyle: "short" });
}

export function DecisionBriefPanel({ decision, locale, canEdit, onUpdated }: DecisionBriefPanelProps) {
  const t = useT();
  const modelsConfigured = useModelsConfigured();

  const [briefs, setBriefs] = useState<DecisionBriefView[]>([]);
  const [selectedBriefId, setSelectedBriefId] = useState<string>("");
  const [conditions, setConditions] = useState<DecisionConditionView[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  // Share form
  const [shareOpen, setShareOpen] = useState(false);
  const [recipientUserId, setRecipientUserId] = useState("");
  const [shareNote, setShareNote] = useState("");
  const [shareResult, setShareResult] = useState<ShareBriefResult | undefined>();

  // Explicit condition form (100% model-free)
  const [condOpen, setCondOpen] = useState(false);
  const [condText, setCondText] = useState("");
  const [condScope, setCondScope] = useState<DecisionScope>(decision.scope);
  const [condPolicyId, setCondPolicyId] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [briefRes, condRes] = await Promise.all([
        decisionBriefApi.listBriefs({ decisionId: decision.id, limit: 20 }),
        decisionBriefApi.listConditions({ decisionId: decision.id }),
      ]);
      setBriefs(briefRes.briefs);
      setConditions(condRes.conditions);
      if (briefRes.briefs.length > 0) {
        setSelectedBriefId((prev) =>
          prev && briefRes.briefs.some((b) => b.id === prev) ? prev : briefRes.briefs[0]!.id,
        );
      } else {
        setSelectedBriefId("");
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLoading(false);
    }
  }, [decision.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const activeBrief = briefs.find((b) => b.id === selectedBriefId) ?? briefs[0];

  async function handleGenerate() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const generated = await decisionBriefApi.generateBrief({
        decisionId: decision.id,
        ...(decision.typeId ? { templateKey: decision.typeId } : {}),
      });
      setBriefs((prev) => [generated, ...prev.filter((b) => b.id !== generated.id)]);
      setSelectedBriefId(generated.id);
      setNotice(t("decisions.brief.generatedNotice"));
      onUpdated?.();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function handleShare(e: React.FormEvent) {
    e.preventDefault();
    if (!activeBrief || !recipientUserId.trim()) return;
    setBusy(true);
    setError("");
    setNotice("");
    setShareResult(undefined);
    try {
      const shared = await decisionBriefApi.shareBrief({
        decisionId: decision.id,
        briefId: activeBrief.id,
        recipientUserId: recipientUserId.trim(),
        ...(shareNote.trim() ? { note: shareNote.trim() } : {}),
      });
      setShareResult(shared);
      setNotice(
        t("decisions.brief.sharedNotice", {
          user: shared.recipientUserId,
        }),
      );
      setRecipientUserId("");
      setShareNote("");
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function handleAddCondition(e: React.FormEvent) {
    e.preventDefault();
    if (!condText.trim()) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const added = await decisionBriefApi.addCondition({
        decisionId: decision.id,
        conditionText: condText.trim(),
        scope: condScope,
        ...(condPolicyId.trim() ? { policyId: condPolicyId.trim() } : {}),
      });
      setConditions((prev) => [...prev, added]);
      setCondText("");
      setCondPolicyId("");
      setCondOpen(false);
      setNotice(t("decisions.conditions.addedNotice"));
      onUpdated?.();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="dc-stack" data-testid="decision-brief-panel">
      <section className="dc-section-box">
        <div className="dc-row" style={{ justifyContent: "space-between" }}>
          <div className="dc-row">
            <FileText size={18} aria-hidden />
            <h2 style={{ margin: 0 }}>{t("decisions.brief.heading")}</h2>
          </div>
          <div className="dc-row">
            {briefs.length > 1 && (
              <SelectControl
                aria-label={t("decisions.brief.versionSelect")}
                value={activeBrief?.id ?? ""}
                onChange={(e) => setSelectedBriefId(e.target.value)}
              >
                {briefs.map((b) => (
                  <option key={b.id} value={b.id}>
                    {t("decisions.brief.versionOption", {
                      version: b.version,
                      when: formatIso(b.createdAt, locale),
                    })}
                  </option>
                ))}
              </SelectControl>
            )}
            {activeBrief && (
              <button
                type="button"
                className="dc-secondary dc-btn-inline"
                data-testid="decision-brief-share-toggle"
                onClick={() => setShareOpen((prev) => !prev)}
                disabled={busy}
              >
                <Send size={15} aria-hidden />
                <span>{t("decisions.brief.shareButton")}</span>
              </button>
            )}
            {modelsConfigured && (
              <button
                type="button"
                className="dc-primary dc-btn-inline"
                data-testid="decision-brief-generate"
                onClick={() => void handleGenerate()}
                disabled={busy}
              >
                <AgentEntryMark size={15}/>
                <span>
                  {activeBrief ? t("decisions.brief.regenerateButton") : t("decisions.brief.generateButton")}
                </span>
              </button>
            )}
          </div>
        </div>

        {notice && <p className="dc-status" role="status">{notice}</p>}
        {error && <p className="dc-error" role="alert">{error}</p>}

        {loading ? (
          <p className="dc-muted" role="status">{t("decisions.brief.loading")}</p>
        ) : !activeBrief ? (
          modelsConfigured ? (
            <p className="dc-muted" data-testid="decision-brief-empty">{t("decisions.brief.emptyReady")}</p>
          ) : (
            <div className="dc-no-model-notice" role="status" data-testid="decision-brief-no-model">
              <Info size={18} aria-hidden />
              <p>{t("decisions.brief.noModelInfo")}</p>
            </div>
          )
        ) : (
          <div className="dc-stack" data-testid="decision-brief-content">
            {/* W AI disclosure + X quiet feedback bar */}
            <div className="dc-brief-meta-bar">
              <div className="dc-chip-row">
                {activeBrief.aiLabeled && (
                  <span className="dc-pill dc-ai-mark" data-testid="decision-brief-ai-badge">
                    <AgentEntryMark size={13}/>
                    <span>{t("decisions.brief.aiGeneratedBadge")}</span>
                  </span>
                )}
                <span className="dc-pill">
                  {t(`decisions.brief.generator.${activeBrief.generatedByKind}`)}
                </span>
                {activeBrief.modelId && <span className="dc-pill">{activeBrief.modelId}</span>}
                <span className="dc-muted">
                  {t("decisions.brief.knownAtLabel", { when: formatIso(activeBrief.knownAt, locale) })}
                </span>
              </div>
              {activeBrief.aiLabeled && (
                <div data-testid="decision-brief-feedback">
                  <AiFeedbackControls outputId={activeBrief.outputId} outputKind="auto_summary" />
                </div>
              )}
            </div>

            {/* Share form (regenerates under recipient live rights) */}
            {shareOpen && (
              <form className="dc-inline-form" data-testid="decision-brief-share-form" onSubmit={(e) => void handleShare(e)}>
                <p className="dc-muted" style={{ margin: 0 }}>{t("decisions.brief.shareRightsNote")}</p>
                <label className="dc-field">
                  {t("decisions.brief.shareRecipientLabel")}
                  <input
                    type="text"
                    required
                    data-testid="decision-brief-share-recipient"
                    value={recipientUserId}
                    placeholder={t("decisions.brief.shareRecipientPlaceholder")}
                    onChange={(e) => setRecipientUserId(e.target.value)}
                  />
                </label>
                <label className="dc-field">
                  {t("decisions.brief.shareNoteLabel")}
                  <input
                    type="text"
                    data-testid="decision-brief-share-note-input"
                    value={shareNote}
                    placeholder={t("decisions.brief.shareNotePlaceholder")}
                    onChange={(e) => setShareNote(e.target.value)}
                  />
                </label>
                <div className="dc-row">
                  <button
                    type="submit"
                    className="dc-primary"
                    data-testid="decision-brief-share-submit"
                    disabled={busy || !recipientUserId.trim()}
                  >
                    {t("decisions.brief.shareSubmit")}
                  </button>
                  <button type="button" className="dc-secondary" onClick={() => setShareOpen(false)}>
                    {t("decisions.new.cancel")}
                  </button>
                </div>
                {shareResult && (
                  <p className="dc-muted" data-testid="decision-brief-share-summary">
                    {t("decisions.brief.shareResultSummary", {
                      user: shareResult.recipientUserId,
                    })}
                  </p>
                )}
              </form>
            )}

            {/* Shared note from sender (visible only to recipient on their regenerated brief) */}
            {activeBrief.brief.shareNote && (
              <div className="dc-subcard" data-testid="decision-brief-share-note">
                <strong>{t("decisions.brief.sharedNoteLabel")}</strong>
                <p style={{ margin: "4px 0 0" }}>{activeBrief.brief.shareNote}</p>
              </div>
            )}

            {/* Context completeness / partial outside-workspace banner */}
            {(activeBrief.brief.partialOutsideWorkspace || activeBrief.brief.redactedMaterialCount > 0) && (
              <div className="dc-brief-warning-banner" role="status" data-testid="decision-brief-partial-banner">
                <TriangleAlert size={18} aria-hidden />
                <div className="dc-stack" style={{ gap: 4 }}>
                  {activeBrief.brief.partialOutsideWorkspace && (
                    <strong>{t("decisions.brief.partialContextBanner")}</strong>
                  )}
                  {activeBrief.brief.redactedMaterialCount > 0 && (
                    <span data-testid="decision-brief-redacted-count">
                      {t("decisions.brief.redactedCount", { count: activeBrief.brief.redactedMaterialCount })}
                    </span>
                  )}
                </div>
              </div>
            )}

            {/* Question & deadline */}
            <div className="dc-subcard">
              <div className="dc-card-top">
                <strong>{activeBrief.brief.question}</strong>
                {activeBrief.brief.deadlineAt && (
                  <span className="dc-pill">
                    <Clock3 size={13} aria-hidden />
                    <span>{t("decisions.list.deadline", { when: formatIso(activeBrief.brief.deadlineAt, locale) })}</span>
                  </span>
                )}
              </div>
            </div>

            {/* Recommendation card */}
            {activeBrief.brief.recommendation && (
              <div className="dc-subcard chosen" data-testid="decision-brief-recommendation">
                <div className="dc-card-top">
                  <h3 style={{ margin: 0 }}>{t("decisions.brief.recommendationHeading")}</h3>
                  <span className="dc-pill">
                    {t("decisions.detail.confidenceValue", {
                      percent: Math.round(activeBrief.brief.recommendation.confidence * 100),
                    })}
                  </span>
                </div>
                <p style={{ margin: 0 }}>
                  <strong>
                    {activeBrief.brief.recommendation.optionTitle ?? activeBrief.brief.recommendation.optionId}
                  </strong>{" "}
                  ({t("decisions.detail.chosenVersion", { version: activeBrief.brief.recommendation.optionVersion })})
                </p>
                <p style={{ margin: 0 }}>{activeBrief.brief.recommendation.summary}</p>
                <dl className="dc-dl">
                  <div>
                    <dt>{t("decisions.brief.strongestAgainst")}</dt>
                    <dd data-testid="decision-brief-counter-argument">
                      {activeBrief.brief.recommendation.strongestArgumentAgainst}
                    </dd>
                  </div>
                  <div>
                    <dt>{t("decisions.brief.whatWouldChange")}</dt>
                    <dd data-testid="decision-brief-what-changes">
                      {activeBrief.brief.recommendation.whatWouldChangeIt}
                    </dd>
                  </div>
                </dl>
              </div>
            )}

            {/* Options & side-by-side trade-offs table */}
            <div className="dc-stack" data-testid="decision-brief-tradeoffs">
              <h3 style={{ margin: 0 }}>{t("decisions.brief.tradeoffsHeading")}</h3>
              {activeBrief.brief.optionsAndTradeoffs.length === 0 ? (
                <p className="dc-muted">{t("decisions.detail.optionsEmpty")}</p>
              ) : (
                <div className="dc-table-wrap">
                  <table className="dc-table">
                    <thead>
                      <tr>
                        <th>{t("decisions.brief.colOption")}</th>
                        <th>{t("decisions.brief.colPros")}</th>
                        <th>{t("decisions.brief.colCons")}</th>
                        <th>{t("decisions.brief.colCost")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activeBrief.brief.optionsAndTradeoffs.map((row) => (
                        <tr key={`${row.optionId}-${row.optionVersion}`}>
                          <td>
                            <strong>{row.title}</strong>{" "}
                            <span className="dc-pill">
                              {t("decisions.detail.chosenVersion", { version: row.optionVersion })}
                            </span>
                            <div className="dc-muted">{row.summary}</div>
                          </td>
                          <td>
                            <ul className="dc-compact-list">
                              {row.pros.map((p, idx) => (
                                <li key={idx}>{p}</li>
                              ))}
                            </ul>
                          </td>
                          <td>
                            <ul className="dc-compact-list">
                              {row.cons.map((c, idx) => (
                                <li key={idx}>{c}</li>
                              ))}
                            </ul>
                          </td>
                          <td>{row.cost ?? t("decisions.detail.none")}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* Cited Precedents with One-Off warning chip */}
            <div className="dc-stack" data-testid="decision-brief-precedents">
              <h3 style={{ margin: 0 }}>{t("decisions.brief.precedentsHeading")}</h3>
              {activeBrief.brief.citedPrecedents.length === 0 ? (
                <p className="dc-muted">{t("decisions.brief.precedentsEmpty")}</p>
              ) : (
                activeBrief.brief.citedPrecedents.map((prec) => (
                  <div key={prec.decisionId} className="dc-subcard">
                    <div className="dc-card-top">
                      <a className="dc-card-title" href={`#/decisions/${encodeURIComponent(prec.decisionId)}`}>
                        {prec.question}
                      </a>
                      <div className="dc-chip-row">
                        <span className={`dc-pill dc-state-${prec.state}`}>{t(`decisions.state.${prec.state}`)}</span>
                        {prec.scope === "this_case_only" ? (
                          <span className="dc-pill dc-one-off-chip" data-testid="brief-precedent-one-off-chip">
                            <TriangleAlert size={13} aria-hidden />
                            <span>{t("decisions.evidence.scopeOneOff")}</span>
                          </span>
                        ) : (
                          <span className="dc-pill">{t(`decisions.scope.${prec.scope}`)}</span>
                        )}
                      </div>
                    </div>
                    {prec.chosenOptionTitle && (
                      <div className="dc-muted">
                        {t("decisions.precedents.outcomeLabel", { option: prec.chosenOptionTitle })}
                      </div>
                    )}
                    {prec.cautionNote && (
                      <div className="dc-muted">{t("decisions.precedents.oneOffCaution")}</div>
                    )}
                    {prec.conditions.length > 0 && (
                      <div className="dc-chip-row">
                        {prec.conditions.map((c) => (
                          <span key={c.id} className="dc-pill">{c.conditionText}</span>
                        ))}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>

            {/* Applicable Policies in Force */}
            <div className="dc-stack" data-testid="decision-brief-policies">
              <h3 style={{ margin: 0 }}>{t("decisions.brief.policiesHeading")}</h3>
              {activeBrief.brief.applicablePoliciesInForce.length === 0 ? (
                <p className="dc-muted">{t("decisions.brief.policiesEmpty")}</p>
              ) : (
                <div className="dc-chip-row">
                  {activeBrief.brief.applicablePoliciesInForce.map((pol) => (
                    <span key={`${pol.policyId}-${pol.version}`} className="dc-pill">
                      <ShieldCheck size={13} aria-hidden />
                      <span>
                        {pol.title} ({pol.version})
                      </span>
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* Sources with knownAt and Part U Conflicts */}
            <div className="dc-stack" data-testid="decision-brief-sources">
              <h3 style={{ margin: 0 }}>{t("decisions.brief.sourcesHeading")}</h3>
              {activeBrief.brief.sourcesWithKnownAtAndConflicts.length === 0 ? (
                <p className="dc-muted">{t("decisions.brief.sourcesEmpty")}</p>
              ) : (
                activeBrief.brief.sourcesWithKnownAtAndConflicts.map((src, idx) => (
                  <div key={src.id ?? idx} className="dc-subcard">
                    <div className="dc-card-top">
                      <strong>{src.title}</strong>
                      <div className="dc-chip-row">
                        {src.knownAt && (
                          <span className="dc-pill">
                            {t("decisions.brief.knownAtLabel", { when: formatIso(src.knownAt, locale) })}
                          </span>
                        )}
                        {src.stale && (
                          <span className="dc-pill dc-state-carrying_out">{t("decisions.detail.materialStale")}</span>
                        )}
                        {src.inConflict && (
                          <span className="dc-pill dc-state-withdrawn" data-testid="decision-brief-conflict-badge">
                            <TriangleAlert size={13} aria-hidden />
                            <span>{t("decisions.brief.conflictBadge")}</span>
                          </span>
                        )}
                      </div>
                    </div>
                    {src.conflictSummary && <p className="dc-muted" style={{ margin: 0 }}>{src.conflictSummary}</p>}
                  </div>
                ))
              )}
              {activeBrief.brief.knowledgeConflicts.length > 0 && (
                <div className="dc-subcard" data-testid="decision-brief-knowledge-conflicts">
                  <strong>{t("decisions.brief.knowledgeConflictsHeading")}</strong>
                  <ul className="dc-compact-list">
                    {activeBrief.brief.knowledgeConflicts.map((c) => (
                      <li key={c.conflictId}>{c.summary}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            {/* Unknowns & Context Gaps */}
            <div className="dc-stack" data-testid="decision-brief-unknowns">
              <h3 style={{ margin: 0 }}>{t("decisions.brief.unknownsHeading")}</h3>
              {activeBrief.brief.unknowns.length === 0 && activeBrief.brief.contextCompletenessGaps.length === 0 ? (
                <p className="dc-muted">{t("decisions.brief.unknownsEmpty")}</p>
              ) : (
                <ul className="dc-compact-list">
                  {activeBrief.brief.unknowns.map((u, idx) => (
                    <li key={`u-${idx}`}>{u}</li>
                  ))}
                  {activeBrief.brief.contextCompletenessGaps.map((g, idx) => (
                    <li key={`g-${idx}`}>
                      <Lock size={12} aria-hidden /> {t(`decisions.detail.gap.${g.kind}`)}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Z.17 E.5 Explicit Structured Conditions (100% model-free) */}
      <section className="dc-section-box" data-testid="decision-conditions-section">
        <div className="dc-row" style={{ justifyContent: "space-between" }}>
          <h3 style={{ margin: 0 }}>{t("decisions.conditions.heading")}</h3>
          {canEdit && (
            <button
              type="button"
              className="dc-secondary dc-btn-inline"
              data-testid="decision-condition-add-toggle"
              onClick={() => setCondOpen((prev) => !prev)}
            >
              <Plus size={15} aria-hidden />
              <span>{t("decisions.conditions.addToggle")}</span>
            </button>
          )}
        </div>

        {condOpen && canEdit && (
          <form className="dc-inline-form" data-testid="decision-condition-add-form" onSubmit={(e) => void handleAddCondition(e)}>
            <label className="dc-field">
              {t("decisions.conditions.textLabel")}
              <input
                type="text"
                required
                data-testid="decision-condition-text"
                value={condText}
                placeholder={t("decisions.conditions.textPlaceholder")}
                onChange={(e) => setCondText(e.target.value)}
              />
            </label>
            <div className="dc-row">
              <label className="dc-field" style={{ flex: 1 }}>
                {t("decisions.detail.scope")}
                <SelectControl value={condScope} onChange={(e) => setCondScope(e.target.value as DecisionScope)}>
                  {DECISION_SCOPES.map((sc) => (
                    <option key={sc} value={sc}>{t(`decisions.scope.${sc}`)}</option>
                  ))}
                </SelectControl>
              </label>
              <label className="dc-field" style={{ flex: 1 }}>
                {t("decisions.conditions.policyIdLabel")}
                <input
                  type="text"
                  value={condPolicyId}
                  placeholder={t("decisions.conditions.policyIdPlaceholder")}
                  onChange={(e) => setCondPolicyId(e.target.value)}
                />
              </label>
            </div>
            <div className="dc-row">
              <button
                type="submit"
                className="dc-primary"
                data-testid="decision-condition-submit"
                disabled={busy || !condText.trim()}
              >
                {t("decisions.conditions.addSubmit")}
              </button>
            </div>
          </form>
        )}

        {conditions.length === 0 ? (
          <p className="dc-muted">{t("decisions.conditions.empty")}</p>
        ) : (
          <div className="dc-list">
            {conditions.map((cond) => (
              <div key={cond.id} className="dc-subcard" data-testid={`decision-condition-row-${cond.id}`}>
                <div className="dc-card-top">
                  <strong>{cond.conditionText}</strong>
                  <div className="dc-chip-row">
                    {cond.scope === "this_case_only" ? (
                      <span className="dc-pill dc-one-off-chip">{t("decisions.evidence.scopeOneOff")}</span>
                    ) : (
                      <span className="dc-pill">{t(`decisions.scope.${cond.scope}`)}</span>
                    )}
                    {cond.watchable && (
                      <span className="dc-pill dc-source-structured" data-testid="decision-condition-watchable">
                        {t("decisions.conditions.watchableBadge")}
                      </span>
                    )}
                    {cond.policyId && <span className="dc-pill">{cond.policyId}</span>}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
