import { memo, useCallback, useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { session as account, useFeatureSuite, useSession } from "@open-workspace/client-core/account";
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
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import { API } from "@open-workspace/core/api";
import { FEATURE_SUITES } from "@open-workspace/core/feature-suites";
import type { DecisionRecord } from "@open-workspace/core/project-records";
import type { EventEnvelope } from "@open-workspace/core/event";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import { buildOfficeCommentEvidenceTarget } from "./evidence-anchor";
import { resolvePinnedFileRevision } from "./historical-snapshot";
import type { EditorSession } from "./session";

const STANCE_PROPOSED_EVENT = [["projects", "stance", "proposed"].join(".")];

export interface ActiveOfficeComment {
  unitId: string;
  subUnitId: string;
  threadId: string;
  commentId: string;
  text?: string;
}

/** What a comment's menu can do with it for a decision. */
type CommentAction = "evidence" | "propose";
/** A place for the entries: an element, and the card it stands in, without the card's own place. */
interface CommentPlace { node: HTMLElement; card: string }

/**
 * Where the entries go: into the SDK's open menu, or into one of the workspace's beside Resolve
 * in each card the SDK gives none. An entry is for the comment of the card its menu was opened on, whichever comment
 * is being read: a card shown by pointing at its cell, or a resolved one, never becomes the active one.
 */
interface CommentMenu {
  sdk: CommentPlace | null;
  own: readonly CommentPlace[];
  act(action: CommentAction, card: string, node: HTMLElement): void;
}

const CommentEntries = ({ place, evidence, propose, act }: { place: CommentPlace; evidence: boolean; propose: boolean; act: CommentMenu["act"] }) => {
  const t = useT();
  return <>
    {evidence && (
      <button type="button" data-testid="office-comment-use-as-evidence" onClick={() => act("evidence", place.card, place.node)}>
        {t("office.comment.useAsEvidence")}
      </button>
    )}
    {propose && (
      <button type="button" data-testid="office-comment-propose-btn" onClick={() => act("propose", place.card, place.node)}>
        {t("office.comment.proposeForDecision")}
      </button>
    )}
  </>;
};

/** One of many, one in each card, so it is drawn again only when it changes. */
const OwnMenu = memo(function OwnMenu(entries: Parameters<typeof CommentEntries>[0]) {
  const t = useT();
  return <Popover className="ow-office-comment-menu" label={t("office.comments.more")} icon={<EllipsisVertical size={20}/>}><CommentEntries {...entries}/></Popover>;
});

/**
 * Pure React view for the Office comment being read, or the one being proposed (Z.17 E.15, BP90):
 *   - Renders `<DecisionStanceSlot>` STRICTLY when the comment thread is a linked proposal.
 *   - Ordinary comments show nothing of decisions. `"Use as evidence…"` and `"Propose for decision…"` wait in the
 *     comment's own More menu, as they do on a chat message: most comments are only people working together.
 */
export function OfficeCommentStanceOverlay({
  fileId,
  activeComment,
  proposing = false,
  onProposed,
  canPropose,
  initialTargets,
  menu,
  getRevision,
}: {
  fileId: string;
  activeComment: ActiveOfficeComment | null;
  /** The form to propose the comment is open. */
  proposing?: boolean;
  onProposed?(): void;
  canPropose: boolean;
  initialTargets?: ReadonlyMap<string, DecisionStanceProposalTarget>;
  menu?: CommentMenu;
  getRevision?: () => string | undefined;
}) {
  const t = useT();
  const session = useSession();
  const governanceEnabled = useFeatureSuite(FEATURE_SUITES.projectsGovernance);
  const workspace = session?.principal?.workspace?.id ?? "default";
  const evidencePickerReady = useSyncExternalStore(
    subscribeDecisionEvidencePicker,
    hasDecisionEvidencePicker,
  );
  const [targets, setTargets] = useState<Map<string, DecisionStanceProposalTarget>>(
    () => new Map(initialTargets ?? []),
  );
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
        `${API}/projects/stance-proposals?sourceKind=office_comment&sourcePrefix=${encodeURIComponent(`${fileId}:`)}`,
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
    setError("");
    if (proposing) void loadDecisions();
  }, [proposing, activeComment?.threadId]);

  const effectiveCanPropose = canPropose && governanceEnabled;
  const hasEntries = evidencePickerReady || effectiveCanPropose;
  const sourceId = activeComment ? `${fileId}:${activeComment.subUnitId}:${activeComment.threadId}` : "";
  const linkedTarget = governanceEnabled && activeComment
    ? (targets.get(sourceId) ?? targets.get(`${fileId}:${activeComment.threadId}`))
    : undefined;

  async function loadDecisions() {
    setLoadingDecisions(true);
    try {
      const res = await callCapability<{ decisions: DecisionRecord[] }>("projects.decision.list", {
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
      const liveRevision = await resolvePinnedFileRevision(fileId, getRevision?.() ?? "current");
      const anchor: PinnedAnchor = {
        resource: { workspace, type: FILE_RESOURCE_TYPE, id: fileId },
        anchor: {
          kind: "comment",
          subUnitId: activeComment.subUnitId,
          threadId: activeComment.threadId,
          commentId: activeComment.commentId,
          ...(snippet ? { quote: { exact: snippet } } : {}),
        },
        revision: liveRevision,
      };
      const result = await callCapability<{
        proposal: {
          id: string;
          decisionId: string;
          optionId: string;
          optionVersion: number;
          anchor: PinnedAnchor;
        };
      }>("projects.stance.propose", {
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
      onProposed?.();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  // A card is named as a proposal's source is, with other separators; an old source names no sheet or slide.
  const followed = (card: string) => governanceEnabled && [...targets.keys()].some((source) => {
    const parts = source.split(":");
    return card === parts.join("-") || (parts.length === 2 && card.startsWith(`${parts[0]}-`) && card.endsWith(`-${parts[1]}`));
  });

  return <>
    {hasEntries && menu?.sdk && createPortal(
      <CommentEntries place={menu.sdk} evidence={evidencePickerReady} propose={effectiveCanPropose && !followed(menu.sdk.card)} act={menu.act}/>,
      menu.sdk.node,
    )}
    {hasEntries && menu?.own.map((place) => createPortal(
      <OwnMenu place={place} evidence={evidencePickerReady} propose={effectiveCanPropose && !followed(place.card)} act={menu.act}/>,
      place.node,
      place.node.id,
    ))}
    {activeComment && (linkedTarget || proposing) && (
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
                    <SelectControl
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
                    </SelectControl>
                  </label>
                  {selectedDecision && (
                    <label>
                      <span>{t("office.comment.proposeOption")}</span>
                      <SelectControl value={optionId} disabled={busy} onChange={(e) => setOptionId(e.target.value)}>
                        {selectedDecision.options.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {t("office.comment.proposeOptionVersion", { title: opt.title, version: opt.currentVersion })}
                          </option>
                        ))}
                      </SelectControl>
                    </label>
                  )}
                </>
              )}
              {error && <p role="alert">{error}</p>}
              <div className="ow-office-comment-buttons">
                <button type="button" disabled={busy} onClick={() => onProposed?.()}>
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
 * Watches the active Univer comment thread and keeps `<OfficeCommentStanceOverlay>` in the threads' own cards, in the
 * side panel and beside a cell: stances at the foot of the active one, the entries in each one's More menu. The SDK
 * draws and removes the cards and their menus as it likes and gives a menu only to who may edit the comment, so the
 * nodes are put back as that changes. React leaves a child it did not make alone, and the stylesheet gives each its
 * place.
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
  const sdkNode = document.createElement("li");
  const ownMenus = new Map<Element, CommentPlace>();
  let openMore: HTMLElement | null = null;
  let root: Root | undefined = createRoot(mountNode);
  let activeComment: ActiveOfficeComment | null = null;
  /** The comment being proposed and the card its form stands in, which Sheets may leave and come back to in one click. */
  let proposing: { comment: ActiveOfficeComment; card: string } | null = null;
  /** The comment last read or proposed. */
  let last = "";

  const act: CommentMenu["act"] = async (action, card, node) => {
    const id = node.closest('[id^="PANEL-"], [id^="CELL-"]')?.id ?? openMore?.closest('[id^="PANEL-"], [id^="CELL-"]')?.id;
    if (node === sdkNode) openMore?.click();
    const comment = await session.commands.commentOf?.(card);
    if (!comment || !root) return;
    if (action === "propose") {
      last = comment.commentId;
      proposing = { comment, card: id ?? `PANEL-${card}` };
      render();
      placeSoon();
      return;
    }
    const revision = getRevision?.();
    openDecisionEvidencePicker(buildOfficeCommentEvidenceTarget({
      workspace: (await account())?.principal?.workspace?.id ?? "default", fileId, fileName, subUnitId: comment.subUnitId, threadId: comment.threadId,
      commentId: comment.commentId, text: comment.text, ...(revision ? { revision } : {}),
    }));
  };
  let menu: CommentMenu = { own: [], sdk: null, act };

  const render = () => {
    root?.render(
      <OfficeCommentStanceOverlay
        fileId={fileId}
        activeComment={proposing?.comment ?? activeComment}
        proposing={proposing !== null}
        onProposed={() => {
          // What was proposed is shown where it was, though its card may never have been opened.
          activeComment = proposing?.comment ?? activeComment;
          proposing = null;
          render();
          placeSoon();
        }}
        canPropose={canPropose}
        menu={menu}
        getRevision={getRevision}
      />,
    );
  };
  render();

  const put = (node: Element, parent: Element | null | undefined) => {
    if (!parent) node.remove();
    else if (node.parentElement !== parent) parent.appendChild(node);
  };
  const here = `${CSS.escape(fileId)}-`;
  const everyCard = `[id^="PANEL-${here}"], [id^="CELL-${here}"]`;
  let menus = 0;
  let waiting = 0;
  const place = () => {
    waiting = 0;
    const cards = [...document.querySelectorAll(everyCard)];
    // The SDK already supplies tooltips for Resolve, Re-open and Delete in the thread header.
    for (const card of cards) {
      for (const button of card.querySelectorAll(":scope > .univer-mb-4 button:not(.ow-comment-header-action, [data-ow-custom-tooltip])")) {
        button.setAttribute("data-ow-custom-tooltip", "");
      }
    }
    const thread = activeComment && `${activeComment.unitId}-${activeComment.subUnitId}-${activeComment.commentId}`;
    put(mountNode, proposing ? document.getElementById(proposing.card)
      : document.getElementById(`PANEL-${thread}`) ?? document.getElementById(`CELL-${thread}`));

    const first = (card: Element) => card.querySelector(".univer-max-h-80 > :first-child");
    const sdkMore = (card: Element) => first(card)?.querySelector<HTMLElement>(":scope > .univer-h-6 > div > button[aria-haspopup]");
    const nameOf = (card: Element) => card.id.slice(card.id.indexOf("-") + 1);
    const opened = cards.find((card) => sdkMore(card)?.dataset.state === "open");
    openMore = opened ? sdkMore(opened) ?? null : null;
    const list = openMore?.getAttribute("aria-controls");
    put(sdkNode, list ? document.getElementById(list)?.querySelector("ul") : null);
    let changed = menu.sdk?.card !== (opened && nameOf(opened));

    const without = new Set(cards.filter((card) => first(card) && !sdkMore(card)));
    for (const [card, place] of ownMenus) {
      if (without.has(card) && place.card === nameOf(card)) continue;
      place.node.remove();
      ownMenus.delete(card);
      changed = true;
    }
    for (const card of without) {
      let place = ownMenus.get(card);
      if (!place) {
        place = { node: document.createElement("div"), card: nameOf(card) };
        place.node.id = `office-comment-more-${++menus}`;
        place.node.dataset.officeCommentMore = "1";
        ownMenus.set(card, place);
        changed = true;
      }
      put(place.node, first(card)?.querySelector("[data-comment-actions]") ?? card);
    }
    if (changed) {
      menu = { act, sdk: opened ? { node: sdkNode, card: nameOf(opened) } : null, own: [...ownMenus.values()] };
      render();
    }
  };
  const placeSoon = () => { waiting ||= requestAnimationFrame(place); };
  // A card beside a cell is drawn outside the editor's own element, so the page is watched.
  const drawn = new MutationObserver(placeSoon);
  drawn.observe(document.body, { childList: true, subtree: true });

  const stopWatch = session.commands.watchActiveComment((info) => {
    activeComment = info;
    // Going on to another comment leaves the form.
    if (info && info.commentId !== last) {
      last = info.commentId;
      if (proposing?.comment.commentId !== last) proposing = null;
    }
    render();
    placeSoon();
  });

  return () => {
    stopWatch();
    drawn.disconnect();
    cancelAnimationFrame(waiting);
    const currentRoot = root;
    root = undefined;
    queueMicrotask(() => {
      currentRoot?.unmount();
      for (const node of [mountNode, sdkNode, ...[...ownMenus.values()].map((place) => place.node)]) node.remove();
    });
  };
}
