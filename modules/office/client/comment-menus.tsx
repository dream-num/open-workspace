import { memo, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { session as account } from "@open-workspace/client-core/account";
import {
  hasDecisionEvidencePicker,
  openDecisionEvidencePicker,
  subscribeDecisionEvidencePicker,
} from "@open-workspace/client-core/decision-evidence-menu";
import { useT } from "@open-workspace/client-core/i18n";
import { Popover } from "@open-workspace/client-core/shell";
import { EllipsisVertical } from "@open-workspace/client-core/ui/icons";
import { buildOfficeCommentEvidenceTarget } from "./evidence-anchor";
import type { EditorSession } from "./session";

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
  act(card: string, node: HTMLElement): void;
}

const CommentEntries = ({ place, act }: { place: CommentPlace; act: CommentMenu["act"] }) => {
  const t = useT();
  return <button type="button" data-testid="office-comment-use-as-evidence" onClick={() => act(place.card, place.node)}>
    {t("office.comment.useAsEvidence")}
  </button>;
};

/** One of many, one in each card, so it is drawn again only when it changes. */
const OwnMenu = memo(function OwnMenu(entries: Parameters<typeof CommentEntries>[0]) {
  const t = useT();
  return <Popover className="ow-office-comment-menu" label={t("office.comments.more")} icon={<EllipsisVertical size={20}/>}><CommentEntries {...entries}/></Popover>;
});

function CommentMenus({ menu }: { menu: CommentMenu }) {
  const available = useSyncExternalStore(subscribeDecisionEvidencePicker, hasDecisionEvidencePicker);
  if (!available) return null;
  return <>
    {menu.sdk && createPortal(<CommentEntries place={menu.sdk} act={menu.act}/>, menu.sdk.node)}
    {menu.own.map(place => createPortal(<OwnMenu place={place} act={menu.act}/>, place.node, place.node.id))}
  </>;
}

/** Only the explicit project link belongs in a comment menu. Never poll for stances here. */
export function watchCommentMenus(
  session: EditorSession,
  fileId: string,
  fileName?: string,
  getRevision?: () => string | undefined,
): () => void {
  if (!session.commands.commentOf) return () => {};
  const mountNode = document.createElement("div");
  const sdkNode = document.createElement("li");
  const ownMenus = new Map<Element, CommentPlace>();
  let openMore: HTMLElement | null = null;
  let root: Root | undefined = createRoot(mountNode);
  const act: CommentMenu["act"] = async (card, node) => {
    if (node === sdkNode) openMore?.click();
    const comment = await session.commands.commentOf?.(card);
    if (!comment || !root) return;
    const revision = getRevision?.();
    openDecisionEvidencePicker(buildOfficeCommentEvidenceTarget({
      workspace: (await account())?.principal?.workspace?.id ?? "default", fileId, fileName, subUnitId: comment.subUnitId, threadId: comment.threadId,
      commentId: comment.commentId, text: comment.text, ...(revision ? { revision } : {}),
    }));
  };
  let menu: CommentMenu = { own: [], sdk: null, act };

  const render = () => root?.render(<CommentMenus menu={menu}/>);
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

  return () => {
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
