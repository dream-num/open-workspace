import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useSession } from "@open-workspace/client-core/account";
import type { DecisionEvidenceMenuTarget } from "@open-workspace/client-core/decision-evidence-menu";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { Check, ExternalLink, Search, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  DECISION_SCOPES,
  EVIDENCE_KINDS,
  STANCE_KINDS,
  type DecisionRecord,
  type DecisionScope,
  type EvidenceItem,
  type EvidenceKind,
  type StanceKind,
} from "@open-workspace/core/project-records";
import { recordsApi } from "./api";
import { AddCommunication } from "./AddCommunication";
import {
  buildUseAsEvidencePayload,
  canContributeToDecision,
  defaultOptionChoiceForDecision,
  describeEvidenceTarget,
  filterPickerDecisions,
  pickDefaultDecision,
  sortPickerDecisions,
  UseAsEvidenceValidationError,
} from "./use-as-evidence-helpers";
import "./use-as-evidence-dialog.css";

/*
 * GM3 "Use as evidence" Picker Dialog & Portal Host (BP91; Z.17 E.16, DEC-BP-116, DEC-AT-109).
 *
 * Mounted lazily on demand at document.body level when any app (Chat, Office, Mail, Meet/Minutes)
 * invokes `openDecisionEvidencePicker(target)`. Operates 100% with ZERO AI models configured,
 * attaching user-authored stated evidence directly via `recordsApi.addEvidence`.
 */

interface EvidenceToast {
  id: number;
  decisionId: string;
  decisionQuestion: string;
  evidenceId: string;
}

interface HostState {
  openSeq: number;
  target: DecisionEvidenceMenuTarget | null;
  toast: EvidenceToast | null;
}

let hostState: HostState = { openSeq: 0, target: null, toast: null };
let toastSeq = 0;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
const hostListeners = new Set<() => void>();
let portalRoot: Root | undefined;
let portalContainer: HTMLDivElement | undefined;

function emitHostState(next: HostState) {
  hostState = next;
  for (const listener of hostListeners) listener();
}

function subscribeHost(listener: () => void): () => void {
  hostListeners.add(listener);
  return () => {
    hostListeners.delete(listener);
  };
}

function getHostState(): HostState {
  return hostState;
}

function dismissToast() {
  if (toastTimer !== undefined) {
    clearTimeout(toastTimer);
    toastTimer = undefined;
  }
  if (hostState.toast) {
    emitHostState({ ...hostState, toast: null });
  }
}

function showSuccessToast(decisionId: string, decisionQuestion: string, evidenceId: string) {
  if (toastTimer !== undefined) clearTimeout(toastTimer);
  const id = ++toastSeq;
  emitHostState({
    ...hostState,
    target: null,
    toast: { id, decisionId, decisionQuestion, evidenceId },
  });
  toastTimer = setTimeout(() => {
    if (hostState.toast?.id === id) {
      emitHostState({ ...hostState, toast: null });
    }
    toastTimer = undefined;
  }, 8000);
}

function closePickerDialog() {
  if (hostState.target) {
    emitHostState({ ...hostState, target: null });
  }
}

function ensurePortalMounted() {
  if (typeof document === "undefined") return;
  if (!portalContainer || !portalContainer.isConnected) {
    if (portalRoot) {
      const staleRoot = portalRoot;
      portalRoot = undefined;
      staleRoot.unmount();
    }
    portalContainer = document.createElement("div");
    portalContainer.dataset.owUseAsEvidenceHost = "1";
    document.body.appendChild(portalContainer);
    portalRoot = createRoot(portalContainer);
    portalRoot.render(<UseAsEvidenceHost />);
  }
}

/** Lazily mounts the portal host and opens the GM3 "Use as evidence" picker for `target`. */
export function openUseAsEvidenceDialog(target: DecisionEvidenceMenuTarget): void {
  ensurePortalMounted();
  emitHostState({ ...hostState, openSeq: hostState.openSeq + 1, target });
}

export interface UseAsEvidenceDialogProps {
  target: DecisionEvidenceMenuTarget;
  onClose: () => void;
  onRecorded: (item: EvidenceItem, decision: DecisionRecord) => void;
}

const KNOWN_ANCHOR_KINDS = new Set([
  "message",
  "comment",
  "cell",
  "paragraph",
  "baseRecord",
  "mailPart",
  "transcriptSegment",
  "minutes",
]);

export function UseAsEvidenceDialog({ target, onClose, onRecorded }: UseAsEvidenceDialogProps) {
  const t = useT();
  const session = useSession();
  const currentUserId = session?.principal?.user?.id;
  const dialogRef = useRef<HTMLDialogElement>(null);
  const mountedRef = useRef(true);
  const submitSeqRef = useRef(0);

  const [decisions, setDecisions] = useState<DecisionRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [selectedDecisionId, setSelectedDecisionId] = useState(target.suggestedDecisionId ?? "");
  const [kind, setKind] = useState<EvidenceKind>(target.suggestedKind ?? "fact");
  const [stance, setStance] = useState<StanceKind>("agree");
  const [optionChoice, setOptionChoice] = useState("");
  const [scope, setScope] = useState<DecisionScope | "">("");
  const [conditionsText, setConditionsText] = useState("");
  const [summary, setSummary] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const preview = useMemo(() => describeEvidenceTarget(target), [target]);
  const anchorKindKey = KNOWN_ANCHOR_KINDS.has(preview.anchorKind)
    ? `projects.useAsEvidence.anchorKind.${preview.anchorKind}`
    : "projects.useAsEvidence.anchorKind.other";

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) {
      dialog.showModal();
    }
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, []);

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError("");
    void recordsApi
      .list({ limit: 100 })
      .then((res) => {
        if (!live || !mountedRef.current) return;
        const sorted = sortPickerDecisions(res.decisions, currentUserId);
        setDecisions(sorted);
        const preferred = pickDefaultDecision(sorted, target.suggestedDecisionId, currentUserId);
        if (preferred) {
          setSelectedDecisionId(preferred.id);
          setOptionChoice(defaultOptionChoiceForDecision(preferred));
        } else {
          setSelectedDecisionId("");
          setOptionChoice("");
        }
      })
      .catch((failure) => {
        if (live && mountedRef.current) setError(errorText(failure));
      })
      .finally(() => {
        if (live && mountedRef.current) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [target, currentUserId]);

  const filteredDecisions = useMemo(
    () => filterPickerDecisions(decisions, search),
    [decisions, search],
  );

  // Resolve the active decision strictly from the currently visible (filtered) list.
  const selectedDecision = useMemo(
    () => filteredDecisions.find((d) => d.id === selectedDecisionId),
    [filteredDecisions, selectedDecisionId],
  );

  useEffect(() => {
    if (loading) return;
    if (filteredDecisions.length === 0) {
      if (selectedDecisionId !== "") setSelectedDecisionId("");
      if (optionChoice !== "") setOptionChoice("");
      return;
    }
    if (!filteredDecisions.some((d) => d.id === selectedDecisionId)) {
      const next = filteredDecisions[0];
      setSelectedDecisionId(next.id);
      setOptionChoice(defaultOptionChoiceForDecision(next));
    }
  }, [filteredDecisions, loading, optionChoice, selectedDecisionId]);

  function selectDecision(decision: DecisionRecord) {
    setSelectedDecisionId(decision.id);
    setOptionChoice(defaultOptionChoiceForDecision(decision));
    setError("");
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!selectedDecision || busy) return;
    const seq = ++submitSeqRef.current;
    setBusy(true);
    setError("");
    try {
      const payload = buildUseAsEvidencePayload(target, {
        decisionId: selectedDecision.id,
        kind,
        stance: kind === "position" ? stance : undefined,
        optionChoice,
        scope,
        conditionsText,
        summary,
      });
      const created = await recordsApi.addEvidence(payload);
      if (!mountedRef.current || submitSeqRef.current !== seq) return;
      onRecorded(created, selectedDecision);
    } catch (failure) {
      if (!mountedRef.current || submitSeqRef.current !== seq) return;
      if (failure instanceof UseAsEvidenceValidationError) {
        setError(t(failure.messageKey));
      } else {
        setError(errorText(failure));
      }
    } finally {
      if (mountedRef.current && submitSeqRef.current === seq) {
        setBusy(false);
      }
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="ue-modal"
      data-testid="use-as-evidence-dialog"
      aria-labelledby="ue-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current && !busy) onClose();
      }}
    >
      <div className="ue-surface" data-testid="use-as-evidence-surface">
        <div className="ue-head">
          <div className="ue-head-copy">
            <h2 id="ue-dialog-title">{t("projects.useAsEvidence.title")}</h2>
            <p className="ue-subtitle">{t("projects.useAsEvidence.subtitle")}</p>
          </div>
          <button
            type="button"
            className="ue-close"
            aria-label={t("projects.useAsEvidence.close")}
            disabled={busy}
            onClick={onClose}
          >
            <X size={20} aria-hidden />
          </button>
        </div>

        <form className="ue-form" onSubmit={(e) => void handleSubmit(e)}>
          <section className="ue-preview" data-testid="use-as-evidence-preview" aria-label={t("projects.useAsEvidence.sourceHeading")}>
            <div className="ue-preview-head">
              <span className="ue-badge" data-testid="use-as-evidence-anchor-kind">
                {t(anchorKindKey)}
              </span>
              {preview.sourceLabel && (
                <span className="ue-source-label" data-testid="use-as-evidence-source-label">
                  {preview.sourceLabel}
                </span>
              )}
            </div>
            {preview.quoteExact && (
              <blockquote className="ue-quote" data-testid="use-as-evidence-quote" dir="auto">
                “{preview.quoteExact}”
              </blockquote>
            )}
          </section>

          <div className="ue-field">
            <span>{t("projects.useAsEvidence.decisionLabel")}</span>
            <div className="ue-search-wrap">
              <Search size={16} className="ue-search-icon" aria-hidden />
              <input
                type="search"
                value={search}
                disabled={busy || loading}
                data-testid="use-as-evidence-search"
                aria-label={t("projects.useAsEvidence.searchLabel")}
                placeholder={t("projects.useAsEvidence.searchPlaceholder")}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>

            {loading ? (
              <div className="ue-empty" role="status">
                <p>{t("projects.useAsEvidence.loading")}</p>
              </div>
            ) : decisions.length === 0 ? (
              <div className="ue-empty" data-testid="use-as-evidence-empty">
                <p>{t("projects.useAsEvidence.empty")}</p>
                <a href="#/projects" onClick={onClose}>
                  {t("projects.useAsEvidence.openProjects")}
                </a>
              </div>
            ) : filteredDecisions.length === 0 ? (
              <div className="ue-empty" data-testid="use-as-evidence-no-matches">
                <p>{t("projects.useAsEvidence.noMatches")}</p>
              </div>
            ) : (
              <div
                className="ue-decision-list"
                role="listbox"
                aria-label={t("projects.useAsEvidence.decisionLabel")}
                data-testid="use-as-evidence-decision-list"
              >
                {filteredDecisions.map((dec) => {
                  const selected = dec.id === selectedDecision?.id;
                  const readOnly = !canContributeToDecision(dec, currentUserId);
                  return (
                    <button
                      key={dec.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={`ue-decision-item${selected ? " selected" : ""}`}
                      data-testid={`use-as-evidence-decision-${dec.id}`}
                      data-readonly={readOnly ? "true" : undefined}
                      disabled={busy}
                      onClick={() => selectDecision(dec)}
                    >
                      <span className="ue-decision-main">
                        <span className="ue-decision-question">{dec.question}</span>
                        <span className="ue-decision-meta">
                          {t(`projects.state.${dec.state}`)}
                          {dec.options.length > 0
                            ? ` · ${t("projects.list.optionsCount", { count: dec.options.length })}`
                            : ""}
                          {readOnly && (
                            <span className="ue-decision-readonly">
                              {t("projects.useAsEvidence.readOnlyBadge")}
                            </span>
                          )}
                        </span>
                      </span>
                      {selected && <Check size={16} aria-hidden />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="ue-grid">
            <label className="ue-field">
              <span>{t("projects.useAsEvidence.kindLabel")}</span>
              <SelectControl
                value={kind}
                disabled={busy}
                data-testid="use-as-evidence-kind"
                onChange={(e) => setKind(e.target.value as EvidenceKind)}
              >
                {EVIDENCE_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {t(`projects.evidence.kind.${k}`)}
                  </option>
                ))}
              </SelectControl>
            </label>

            {kind === "position" && (
              <label className="ue-field">
                <span>{t("projects.useAsEvidence.stanceLabel")}</span>
                <SelectControl
                  value={stance}
                  disabled={busy}
                  required
                  data-testid="use-as-evidence-stance"
                  onChange={(e) => setStance(e.target.value as StanceKind)}
                >
                  {STANCE_KINDS.map((s) => (
                    <option key={s} value={s}>
                      {t(`projects.evidence.stance.${s}`)}
                    </option>
                  ))}
                </SelectControl>
              </label>
            )}

            <label className="ue-field">
              <span>{t("projects.useAsEvidence.scopeLabel")}</span>
              <SelectControl
                value={scope}
                disabled={busy}
                data-testid="use-as-evidence-scope"
                onChange={(e) => setScope(e.target.value as DecisionScope | "")}
              >
                <option value="">{t("projects.useAsEvidence.scopeUnspecified")}</option>
                {DECISION_SCOPES.map((sc) => (
                  <option key={sc} value={sc}>
                    {t(`projects.scope.${sc}`)}
                  </option>
                ))}
              </SelectControl>
            </label>
          </div>

          {selectedDecision && selectedDecision.options.length > 0 && (
            <label className="ue-field">
              <span>{t("projects.useAsEvidence.optionLabel")}</span>
              <SelectControl
                value={optionChoice}
                disabled={busy}
                data-testid="use-as-evidence-option"
                onChange={(e) => setOptionChoice(e.target.value)}
              >
                <option value="">{t("projects.evidence.targetWholeDecision")}</option>
                {selectedDecision.options.flatMap((opt) =>
                  opt.versions.map((ver) => (
                    <option key={`${opt.id}::${ver.version}`} value={`${opt.id}::${ver.version}`}>
                      {t("projects.useAsEvidence.optionVersionLabel", {
                        title: opt.title,
                        version: ver.version,
                      })}
                    </option>
                  )),
                )}
              </SelectControl>
            </label>
          )}

          <label className="ue-field">
            <span>{t("projects.useAsEvidence.conditionsLabel")}</span>
            <textarea
              value={conditionsText}
              disabled={busy}
              data-testid="use-as-evidence-conditions"
              placeholder={t("projects.useAsEvidence.conditionsPlaceholder")}
              onChange={(e) => setConditionsText(e.target.value)}
            />
          </label>

          <label className="ue-field">
            <span>{t("projects.useAsEvidence.summaryLabel")}</span>
            <input
              type="text"
              value={summary}
              disabled={busy}
              data-testid="use-as-evidence-summary"
              placeholder={t("projects.useAsEvidence.summaryPlaceholder")}
              onChange={(e) => setSummary(e.target.value)}
            />
          </label>

          {error && (
            <p className="ue-error" role="alert" data-testid="use-as-evidence-error">
              {error}
            </p>
          )}

          <div className="ue-footer">
            <button
              type="button"
              className="ue-btn ue-btn-text"
              disabled={busy}
              data-testid="use-as-evidence-cancel"
              onClick={onClose}
            >
              {t("projects.useAsEvidence.cancel")}
            </button>
            <button
              type="submit"
              className="ue-btn ue-btn-primary"
              disabled={busy || loading || !selectedDecision}
              data-testid="use-as-evidence-submit"
            >
              {busy ? t("projects.useAsEvidence.submitting") : t("projects.useAsEvidence.submit")}
            </button>
          </div>
        </form>
      </div>
    </dialog>
  );
}

function UseAsEvidenceHost() {
  const t = useT();
  const state = useSyncExternalStore(subscribeHost, getHostState);
  const kind = state.target?.anchor.anchor.kind;
  if (state.target && !state.target.suggestedDecisionId && (kind === "message" || kind === "mailPart" || kind === "comment")) {
    return <AddCommunication key={state.openSeq} target={state.target} close={closePickerDialog}/>;
  }

  return (
    <>
      {state.target && (
        <UseAsEvidenceDialog
          key={state.openSeq}
          target={state.target}
          onClose={closePickerDialog}
          onRecorded={(item, decision) => {
            showSuccessToast(decision.id, decision.question, item.id);
          }}
        />
      )}
      {state.toast && (
        <div
          className="ue-toast"
          role="status"
          aria-live="polite"
          data-testid="use-as-evidence-toast"
        >
          <span>{t("projects.useAsEvidence.toastRecorded", { question: state.toast.decisionQuestion })}</span>
          <a
            className="ue-toast-link"
            href={`#/projects/${encodeURIComponent(state.toast.decisionId)}?evidence=${encodeURIComponent(state.toast.evidenceId)}`}
            data-testid="use-as-evidence-toast-link"
            onClick={dismissToast}
          >
            <span>{t("projects.useAsEvidence.toastViewDecision")}</span>
            <ExternalLink size={14} aria-hidden />
          </a>
          <button
            type="button"
            className="ue-toast-dismiss"
            aria-label={t("projects.useAsEvidence.close")}
            onClick={dismissToast}
          >
            <X size={16} aria-hidden />
          </button>
        </div>
      )}
    </>
  );
}

export default UseAsEvidenceDialog;
