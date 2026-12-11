import { useCallback, useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import { createPortal } from "react-dom";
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
import { errorText, Popover } from "@open-workspace/client-core/shell";
import { EllipsisVertical } from "@open-workspace/client-core/ui/icons";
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
 *   - Ordinary comments show nothing of decisions. `"Use as evidence…"` and `"Propose for decision…"` wait in the
 *     comment's own More menu, as they do on a chat message: most comments are only people working together.
 */
export function OfficeCommentStanceOverlay({
  fileId,
  fileName,
  getRevision,
  activeComment,
  canPropose,
  initialTargets,
  menu,
}: {
  fileId: string;
  fileName?: string;
  getRevision?: () => string | undefined;
  activeComment: ActiveOfficeComment | null;
  canPropose: boolean;
  initialTargets?: ReadonlyMap<string, DecisionStanceProposalTarget>;
  /** Where the entries go: a place in the SDK's open menu, or beside Resolve for a comment the SDK gives no menu. */
  menu?: { own: Element; sdk: Element };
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

  const effectiveCanPropose = canPropose && governanceEnabled;
  const hasEntries = evidencePickerReady || effectiveCanPropose;
  // Resolve keeps its place when a comment is opened: the stylesheet leaves room for More on every comment.
  useEffect(() => {
    if (!hasEntries) return;
    document.documentElement.dataset.officeCommentEntries = "1";
    return () => { delete document.documentElement.dataset.officeCommentEntries; };
  }, [hasEntries]);

  if (!activeComment) return null;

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

  const entries = <>
    {evidencePickerReady && (
      <button type="button" data-testid="office-comment-use-as-evidence" onClick={openCommentAsEvidence}>
        {t("office.comment.useAsEvidence")}
      </button>
    )}
    {effectiveCanPropose && !linkedTarget && (
      <button type="button" data-testid="office-comment-propose-btn" onClick={() => void openPicker()}>
        {t("office.comment.proposeForDecision")}
      </button>
    )}
  </>;

  return <>
    {menu && hasEntries && createPortal(entries, menu.sdk)}
    {menu && hasEntries && createPortal(
      <Popover className="ow-office-comment-menu" label={t("office.comments.more")} icon={<EllipsisVertical size={20}/>}>{entries}</Popover>,
      menu.own,
    )}
    {(linkedTarget || pickerOpen) && (
      <div className="ow-office-comment-stances" data-testid="office-comment-stance-overlay">
        {linkedTarget ? <DecisionStanceSlot target={linkedTarget}/> : (
          <form onSubmit={(e) => void submitProposal(e)} data-testid="office-comment-propose-form">
            <div className="ow-office-comment-propose">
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
              <div className="ow-office-comment-buttons">
                <button type="button" disabled={busy} onClick={() => setPickerOpen(false)}>
                  {t("office.comment.proposeCancel")}
                </button>
                <button type="submit" disabled={busy || loadingDecisions || !selectedDecision || !selectedOption}>
                  {t("office.comment.proposeSubmit")}
                </button>
              </div>
            </div>
          </form>
        )}
      </div>
    )}
  </>;
}

/**
 * Watches the active Univer comment thread and keeps `<OfficeCommentStanceOverlay>` in that thread's own card, in the
 * side panel or beside its cell: stances at its foot, the entries in its More menu. The SDK draws and removes the card
 * and its menu as it likes and gives a menu only to who may edit the comment, so the nodes are put back as that
 * changes. React leaves a child it did not make alone, and the stylesheet gives each its place.
 */
export function watchCommentStances(
  session: EditorSession,
  fileId: string,
  canPropose: boolean,
  fileName?: string,
  getRevision?: () => string | undefined,
): () => void {
  if (!session.commands.watchActiveComment) return () => {};
  const mountNode = document.createElement("div");
  mountNode.dataset.officeCommentStances = "1";
  const menu = { own: document.createElement("div"), sdk: document.createElement("li") };
  menu.own.dataset.officeCommentMore = "1";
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
        menu={menu}
      />,
    );
  };
  render();

  const put = (node: Element, parent: Element | null | undefined) => {
    if (!parent) node.remove();
    else if (node.parentElement !== parent) parent.appendChild(node);
  };
  let waiting = 0;
  const place = () => {
    waiting = 0;
    const thread = activeComment && `${activeComment.unitId}-${activeComment.subUnitId}-${activeComment.commentId}`;
    const card = thread ? document.getElementById(`PANEL-${thread}`) ?? document.getElementById(`CELL-${thread}`) : null;
    const more = card?.querySelector(".univer-max-h-80 > :first-child button[aria-haspopup]");
    const list = more?.getAttribute("data-state") === "open"
      ? document.querySelector('[data-slot="popover-content"][data-state="open"] ul.univer-list-none') : null;
    put(mountNode, card);
    put(menu.own, more ? null : card);
    put(menu.sdk, list);
  };
  const placeSoon = () => { waiting ||= requestAnimationFrame(place); };
  // A card beside a cell is drawn outside the editor's own element, so the page is watched.
  const cards = new MutationObserver(placeSoon);
  cards.observe(document.body, { childList: true, subtree: true });

  const stopWatch = session.commands.watchActiveComment((info) => {
    activeComment = info;
    render();
    placeSoon();
  });

  return () => {
    stopWatch();
    cards.disconnect();
    cancelAnimationFrame(waiting);
    const currentRoot = root;
    root = undefined;
    queueMicrotask(() => {
      currentRoot?.unmount();
      for (const node of [mountNode, menu.own, menu.sdk]) node.remove();
    });
  };
}
