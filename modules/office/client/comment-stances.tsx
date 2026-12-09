import { useCallback, useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useFeatureSuite, useSession } from "@open-workspace/client-core/account";
import { callCapability } from "@open-workspace/client-core/capabilities";
import {
  hasDecisionEvidencePicker,
  openDecisionEvidencePicker,
  subscribeDecisionEvidencePicker,
} from "@open-workspace/client-core/decision-evidence-menu";
import { DecisionStanceSlot, type DecisionStanceProposalTarget } from "@open-workspace/client-core/decision-stance-slot";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { errorText } from "@open-workspace/client-core/shell";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import { API } from "@open-workspace/core/api";
import { FEATURE_SUITES } from "@open-workspace/core/feature-suites";
import type { DecisionRecord } from "@open-workspace/core/decisions";
import type { EventEnvelope } from "@open-workspace/core/event";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import { buildOfficeCommentEvidenceTarget } from "./evidence-anchor";
import type { EditorSession } from "./session";

const STANCE_PROPOSED_EVENT = [["decisions", "stance", "proposed"].join(".")];

export interface ActiveOfficeComment {
  unitId: string;
  subUnitId: string;
  threadId: string;
  commentId: string;
  text?: string;
}

/**
 * Pure React view for an active Office comment thread (Z.17 E.15, BP90):
 *   - Renders `<DecisionStanceSlot>` STRICTLY when the comment thread is a linked proposal.
 *   - Ordinary comments render NO stance bar; comment authors / decision owners can link a comment
 *     via `"Propose for decision…"`.
 */
export function OfficeCommentStanceOverlay({
  fileId,
  fileName,
  getRevision,
  activeComment,
  canPropose,
  initialTargets,
}: {
  fileId: string;
  fileName?: string;
  getRevision?: () => string | undefined;
  activeComment: ActiveOfficeComment | null;
  canPropose: boolean;
  initialTargets?: ReadonlyMap<string, DecisionStanceProposalTarget>;
}) {
  const t = useT();
  const session = useSession();
  const governanceEnabled = useFeatureSuite(FEATURE_SUITES.decisionsGovernance);
  const workspace = session?.principal?.workspace?.id ?? "default";
  const evidencePickerReady = useSyncExternalStore(
    subscribeDecisionEvidencePicker,
    hasDecisionEvidencePicker,
  );
  const [targets, setTargets] = useState<Map<string, DecisionStanceProposalTarget>>(
    () => new Map(initialTargets ?? []),
  );
  const [pickerOpen, setPickerOpen] = useState(false);
  const [loadingDecisions, setLoadingDecisions] = useState(false);
  const [decisions, setDecisions] = useState<DecisionRecord[]>([]);
  const [decisionId, setDecisionId] = useState("");
  const [optionId, setOptionId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const loadProposals = useCallback(async () => {
    if (!governanceEnabled) {
      setTargets(new Map());
      return;
    }
    try {
      const res = await fetch(
        `${API}/decisions/stance-proposals?sourceKind=office_comment&sourcePrefix=${encodeURIComponent(`${fileId}:`)}`,
        { credentials: "include", cache: "no-store" },
      );
      if (!res.ok) return;
      const body = (await res.json()) as {
        proposals?: Array<{
          id: string;
          decisionId: string;
          optionId: string;
          optionVersion: number;
          sourceId: string;
          anchor: PinnedAnchor;
        }>;
      };
      const next = new Map<string, DecisionStanceProposalTarget>();
      for (const prop of body.proposals ?? []) {
        if (!prop.sourceId || next.has(prop.sourceId)) continue;
        next.set(prop.sourceId, {
          decisionId: prop.decisionId,
          optionId: prop.optionId,
          optionVersion: prop.optionVersion,
          proposalEvidenceId: prop.id,
          anchor: prop.anchor,
          sourceKind: "comment",
        });
      }
      setTargets(next);
    } catch {
      // Decisions module unavailable; ordinary comments show nothing new.
    }
  }, [fileId, governanceEnabled]);

  useEffect(() => {
    if (!initialTargets) void loadProposals();
  }, [initialTargets, loadProposals]);

  useLiveEvents(
    STANCE_PROPOSED_EVENT,
    useCallback(
      (event: EventEnvelope) => {
        if (initialTargets) return;
        const data = event.data as { sourceKind?: string; sourceId?: string } | undefined;
        if (!data?.sourceKind || data.sourceKind === "office_comment") {
          if (!data?.sourceId || data.sourceId.startsWith(`${fileId}:`)) {
            void loadProposals();
          }
        }
      },
      [fileId, initialTargets, loadProposals],
    ),
  );

  useEffect(() => {
    setPickerOpen(false);
    setError("");
  }, [activeComment?.threadId]);

  if (!activeComment) return null;

  const effectiveCanPropose = canPropose && governanceEnabled;
  const sourceId = `${fileId}:${activeComment.subUnitId}:${activeComment.threadId}`;
  const linkedTarget = governanceEnabled
    ? (targets.get(sourceId) ?? targets.get(`${fileId}:${activeComment.threadId}`))
    : undefined;

  async function openPicker() {
    setPickerOpen(true);
    setLoadingDecisions(true);
    setError("");
    try {
      const res = await callCapability<{ decisions: DecisionRecord[] }>("decisions.decision.list", {
        states: ["open", "preparing", "ready"],
        limit: 50,
      });
      const withOptions = res.decisions.filter((d) => d.options.length > 0);
      setDecisions(withOptions);
      if (withOptions[0]) {
        setDecisionId(withOptions[0].id);
        setOptionId(withOptions[0].options[0]?.id ?? "");
      } else {
        setDecisionId("");
        setOptionId("");
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLoadingDecisions(false);
    }
  }

  const selectedDecision = decisions.find((d) => d.id === decisionId);
  const selectedOption = selectedDecision?.options.find((o) => o.id === optionId);

  async function submitProposal(event: FormEvent) {
    event.preventDefault();
    if (!activeComment || !selectedDecision || !selectedOption || busy) return;
    setBusy(true);
    setError("");
    try {
      const snippet = activeComment.text?.trim().slice(0, 240);
      const anchor: PinnedAnchor = {
        resource: { workspace, type: FILE_RESOURCE_TYPE, id: fileId },
        anchor: {
          kind: "comment",
          subUnitId: activeComment.subUnitId,
          threadId: activeComment.threadId,
          commentId: activeComment.commentId,
          ...(snippet ? { quote: { exact: snippet } } : {}),
        },
        revision: "current",
      };
      const result = await callCapability<{
        proposal: {
          id: string;
          decisionId: string;
          optionId: string;
          optionVersion: number;
          anchor: PinnedAnchor;
        };
      }>("decisions.stance.propose", {
        decisionId: selectedDecision.id,
        optionId: selectedOption.id,
        optionVersion: selectedOption.currentVersion,
        sourceKind: "office_comment",
        sourceId,
        anchor,
      });
      setTargets((prev) => {
        const next = new Map(prev);
        next.set(sourceId, {
          decisionId: result.proposal.decisionId,
          optionId: result.proposal.optionId,
          optionVersion: result.proposal.optionVersion,
          proposalEvidenceId: result.proposal.id,
          anchor: result.proposal.anchor,
          sourceKind: "comment",
        });
        return next;
      });
      setPickerOpen(false);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  if (!linkedTarget && !effectiveCanPropose && !evidencePickerReady) return null;

  function openCommentAsEvidence() {
    if (!activeComment) return;
    const revision = getRevision?.();
    openDecisionEvidencePicker(
      buildOfficeCommentEvidenceTarget({
        workspace,
        fileId,
        fileName,
        subUnitId: activeComment.subUnitId,
        threadId: activeComment.threadId,
        commentId: activeComment.commentId,
        text: activeComment.text,
        ...(revision ? { revision } : {}),
      }),
    );
  }

  return (
    <div
      className="ow-office-comment-stances"
      data-testid="office-comment-stance-overlay"
      style={{
        position: "absolute",
        insetInlineEnd: 16,
        bottom: 52,
        zIndex: 1100,
        maxWidth: 420,
        background: "var(--ow-color-surface, #ffffff)",
        border: "1px solid var(--ow-color-outline-variant, #dadce0)",
        borderRadius: "var(--ow-radius-12, 12px)",
        padding: linkedTarget ? 10 : 8,
        boxShadow: "var(--ow-elevation-control, 0 2px 8px rgba(0,0,0,0.12))",
      }}
    >
      {linkedTarget ? (
        <div style={{ display: "grid", gap: 6 }}>
          <DecisionStanceSlot target={linkedTarget} />
          {evidencePickerReady && (
            <button
              type="button"
              className="text-button"
              data-testid="office-comment-use-as-evidence"
              onClick={openCommentAsEvidence}
            >
              {t("office.comment.useAsEvidence")}
            </button>
          )}
        </div>
      ) : pickerOpen ? (
        <form onSubmit={(e) => void submitProposal(e)} data-testid="office-comment-propose-form">
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {loadingDecisions ? (
              <p role="status">{t("office.comment.proposeLoading")}</p>
            ) : decisions.length === 0 ? (
              <p data-testid="office-comment-propose-empty">{t("office.comment.proposeEmpty")}</p>
            ) : (
              <>
                <label>
                  <span>{t("office.comment.proposeDecision")}</span>
                  <select
                    value={decisionId}
                    disabled={busy}
                    onChange={(e) => {
                      setDecisionId(e.target.value);
                      const found = decisions.find((d) => d.id === e.target.value);
                      setOptionId(found?.options[0]?.id ?? "");
                    }}
                  >
                    {decisions.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.question}
                      </option>
                    ))}
                  </select>
                </label>
                {selectedDecision && (
                  <label>
                    <span>{t("office.comment.proposeOption")}</span>
                    <select value={optionId} disabled={busy} onChange={(e) => setOptionId(e.target.value)}>
                      {selectedDecision.options.map((opt) => (
                        <option key={opt.id} value={opt.id}>
                          {t("office.comment.proposeOptionVersion", { title: opt.title, version: opt.currentVersion })}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </>
            )}
            {error && <p role="alert">{error}</p>}
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
              <button type="button" disabled={busy} onClick={() => setPickerOpen(false)}>
                {t("office.comment.proposeCancel")}
              </button>
              <button type="submit" disabled={busy || loadingDecisions || !selectedDecision || !selectedOption}>
                {t("office.comment.proposeSubmit")}
              </button>
            </div>
          </div>
        </form>
      ) : (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
          {evidencePickerReady && (
            <button
              type="button"
              className="text-button"
              data-testid="office-comment-use-as-evidence"
              onClick={openCommentAsEvidence}
            >
              {t("office.comment.useAsEvidence")}
            </button>
          )}
          {effectiveCanPropose && (
            <button
              type="button"
              className="text-button"
              data-testid="office-comment-propose-btn"
              onClick={() => void openPicker()}
            >
              {t("office.comment.proposeForDecision")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Watches the active Univer comment thread inside `container` and mounts `<OfficeCommentStanceOverlay>`
 * so proposal-linked comments show `<DecisionStanceSlot>` while ordinary comments show no stance bar.
 */
export function watchCommentStances(
  container: HTMLElement,
  session: EditorSession,
  fileId: string,
  canPropose: boolean,
  fileName?: string,
  getRevision?: () => string | undefined,
): () => void {
  if (!session.commands.watchActiveComment) return () => {};
  const mountNode = document.createElement("div");
  mountNode.dataset.officeCommentStances = "1";
  container.appendChild(mountNode);
  let root: Root | undefined = createRoot(mountNode);
  let activeComment: ActiveOfficeComment | null = null;

  const render = () => {
    root?.render(
      <OfficeCommentStanceOverlay
        fileId={fileId}
        fileName={fileName}
        getRevision={getRevision}
        activeComment={activeComment}
        canPropose={canPropose}
      />,
    );
  };
  render();

  const stopWatch = session.commands.watchActiveComment((info) => {
    activeComment = info;
    render();
  });

  return () => {
    stopWatch();
    const currentRoot = root;
    root = undefined;
    queueMicrotask(() => {
      currentRoot?.unmount();
      mountNode.remove();
    });
  };
}
