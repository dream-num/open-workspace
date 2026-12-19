import { useEffect, useState, useSyncExternalStore } from "react";
import type { AppActions, EditorDialogProps } from "@open-workspace/client-core/editor/session";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { translate, useLocale, useT } from "@open-workspace/client-core/i18n";
import { composing } from "@open-workspace/client-core/text";
import { ChevronDown, ChevronUp } from "@open-workspace/client-core/ui/icons";
import type { DocWordCountStats } from "./word-count";
import "./pickers.css";

export interface WordCountControls {
  readStats: () => DocWordCountStats;
  getLive: () => boolean;
  setLive: (show: boolean) => void;
  subscribe: (listener: () => void) => () => void;
}

/** Formats a count, or `"X of Y"` when a text selection is active (matching Google Docs). */
function countValue(locale: string, total: number, selected?: number) {
  const fmt = new Intl.NumberFormat(locale);
  if (selected === undefined) return fmt.format(total);
  return translate("office.wordCount.ofTotal", locale, { selected: fmt.format(selected), total: fmt.format(total) });
}

/** Google Docs-style Word Count modal showing Pages, Words, Characters, Characters excluding spaces and live toggle. */
export function createWordCountDialog(controls: WordCountControls) {
  return function WordCountDialog({ onClose }: EditorDialogProps) {
    const t = useT();
    const locale = useLocale();
    const [stats] = useState(() => controls.readStats());
    const [displayLive, setDisplayLive] = useState(() => controls.getLive());

    function confirm() {
      controls.setLive(displayLive);
      onClose();
    }

    return <Dialog className="office-word-count" title={t("office.wordCount.title")} onClose={onClose}>
      <ul className="office-wc-rows">
        {stats.pages !== undefined && <li className="office-wc-row">
          <span>{t("office.wordCount.pages")}</span>
          <span className="office-wc-value" data-testid="wc-pages">{countValue(locale, stats.pages)}</span>
        </li>}
        <li className="office-wc-row">
          <span>{t("office.wordCount.words")}</span>
          <span className="office-wc-value" data-testid="wc-words">{countValue(locale, stats.words, stats.selected?.words)}</span>
        </li>
        <li className="office-wc-row">
          <span>{t("office.wordCount.characters")}</span>
          <span className="office-wc-value" data-testid="wc-characters">{countValue(locale, stats.characters, stats.selected?.characters)}</span>
        </li>
        <li className="office-wc-row">
          <span>{t("office.wordCount.charactersNoSpaces")}</span>
          <span className="office-wc-value" data-testid="wc-characters-no-spaces">{countValue(locale, stats.charactersExcludingSpaces, stats.selected?.charactersExcludingSpaces)}</span>
        </li>
      </ul>
      <label className="office-wc-toggle">
        <input type="checkbox" checked={displayLive} onChange={(event) => setDisplayLive(event.target.checked)}/>
        <span>{t("office.wordCount.displayWhileTyping")}</span>
      </label>
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("workspace.cancel")}</button>
        <button type="button" className="primary" onClick={confirm}>{t("office.wordCount.ok")}</button>
      </div>
    </Dialog>;
  };
}

/**
 * Floating bottom-start live word-count pill (when enabled) + `Mod+Shift+C` keyboard shortcut to open Word Count.
 * Rendered in EditorShell's overlays slot so it re-renders whenever document edits or selection changes happen.
 */
export function DocWordCountOverlay({ controls, openDialog }: {
  controls: WordCountControls;
  openDialog: AppActions["openDialog"];
}) {
  const t = useT();
  const locale = useLocale();
  const [expanded, setExpanded] = useState(false);
  const live = useSyncExternalStore(controls.subscribe, controls.getLive, () => false);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (composing(event)) return;
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.code === "KeyC") {
        event.preventDefault();
        openDialog(createWordCountDialog(controls));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [controls, openDialog]);

  if (!live) return null;
  const stats = controls.readStats();
  const fmt = new Intl.NumberFormat(locale);
  const label = stats.selected
    ? translate("office.wordCount.liveSelected", locale, { selected: fmt.format(stats.selected.words), total: fmt.format(stats.words) })
    : translate("office.wordCount.live", locale, { count: stats.words });

  return <div className="office-wc-pill-wrap" data-testid="office-word-count-pill">
    {expanded && <div className="office-wc-popover" role="region" aria-label={t("office.wordCount.title")}>
      {stats.pages !== undefined && <div className="office-wc-popover-row">
        <span>{t("office.wordCount.pages")}</span>
        <span className="office-wc-value">{countValue(locale, stats.pages)}</span>
      </div>}
      <div className="office-wc-popover-row">
        <span>{t("office.wordCount.words")}</span>
        <span className="office-wc-value">{countValue(locale, stats.words, stats.selected?.words)}</span>
      </div>
      <div className="office-wc-popover-row">
        <span>{t("office.wordCount.characters")}</span>
        <span className="office-wc-value">{countValue(locale, stats.characters, stats.selected?.characters)}</span>
      </div>
      <div className="office-wc-popover-row">
        <span>{t("office.wordCount.charactersNoSpaces")}</span>
        <span className="office-wc-value">{countValue(locale, stats.charactersExcludingSpaces, stats.selected?.charactersExcludingSpaces)}</span>
      </div>
      <button type="button" className="office-wc-popover-hide" onClick={() => { setExpanded(false); controls.setLive(false); }}>
        {t("office.wordCount.hide")}
      </button>
    </div>}
    <button type="button" className="office-wc-pill" aria-expanded={expanded} onClick={() => setExpanded((open) => !open)}>
      <span>{label}</span>
      {expanded ? <ChevronDown size={16}/> : <ChevronUp size={16}/>}
    </button>
  </div>;
}
