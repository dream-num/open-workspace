import { useT } from "@open-workspace/client-core/i18n";
import { X } from "@open-workspace/client-core/ui/icons";
import { change, type Change } from "./changes";
import type { ImageStore } from "./store";

/*
 * What a model can do to the picture, under it, as Google Pics has its prompt there (docs/ui/media.md): shown only where
 * the workspace has a model for it. While the model works it says what is being done, and offers to stop it.
 */

const WORKING: Record<Change, string> = { background: "images.change.background.working" };

export function ChangeBar({ store }: { store: ImageStore }) {
  const t = useT();
  const { working, problem, offers } = store;
  if (!offers.size && !problem) return null;
  return <footer className="mi-change" data-testid="image-change">
    {problem && <p className="mi-problem" role="alert">{problem}
      <button type="button" className="mi-plain" aria-label={t("images.change.dismiss")} title={t("images.change.dismiss")} onClick={() => store.rest()}><X size={18}/></button></p>}
    {working ? <div className="mi-working">
      <span role="status">{t(working.cancelling ? "images.change.cancelling" : WORKING[working.change])}</span>
      <button type="button" className="mi-chip" disabled={working.cancelling} onClick={() => working.cancel()}>{t("images.change.cancel")}</button>
    </div> : offers.size > 0 && !store.readOnly && <>
      <div className="mi-ratios" role="group" aria-label={t("images.change.title")}>
        {offers.has("background") && <button type="button" className="mi-chip" disabled={store.locked} onClick={() => void change(store, "background")}>{t("images.change.background")}</button>}
      </div>
      <p className="mi-sent">{t("images.change.sent")}</p>
    </>}
  </footer>;
}
