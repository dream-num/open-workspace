import { lazy, Suspense } from "react";
import { LoadingBar } from "./ui/LoadingBar";
import { dismissAttentionSnackbar, useAttentionSnackbar, useOpenAttentionDetailId } from "./attention";
import { loadSkinPart } from "./interface";
import { useT } from "./i18n";

const AttentionDetailPanel = lazy(() => Promise.all([import("./AttentionDetailPanel"), loadSkinPart("panels")]).then(([mod]) => mod));

/**
 * Mounts the shared Attention Detail Panel (lazy-loaded only when opened) and
 * the bottom-centre confirmation snackbar with Undo across all workspace pages.
 */
export function AttentionHost() {
  const t = useT();
  const openId = useOpenAttentionDetailId();
  const snackbar = useAttentionSnackbar();

  return <>
    {openId && <Suspense fallback={<LoadingBar placement="dialog"/>}>
      <AttentionDetailPanel id={openId}/>
    </Suspense>}
    {snackbar && <div className="at-snackbar" role="status" aria-live="polite" data-testid="attention-snackbar">
      <span>{snackbar.text}</span>
      {snackbar.onUndo && <button
        type="button"
        className="at-snackbar-undo"
        onClick={() => {
          const fn = snackbar.onUndo;
          dismissAttentionSnackbar();
          void fn?.();
        }}
      >
        {snackbar.undoLabel ?? t("workspace.attention.undo")}
      </button>}
    </div>}
  </>;
}
