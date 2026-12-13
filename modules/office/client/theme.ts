import { TOKENS_CHANGED } from "@open-workspace/client-core/brand";
import { themeFromTokens } from "@open-workspace/client-core/theme";
import { defaultTheme, type Theme } from "@univerjs/themes";

export interface EditorThemeTarget {
  setTheme(theme: Theme): void;
  toggleDarkMode(isDarkMode: boolean): void;
  getCurrentTheme?(): Theme;
  isDarkMode?(): boolean;
}

/** Univer writes theme variables to the document root, so all editors use the same installed tokens. */
export function editorTheme(root: HTMLElement = document.documentElement) {
  return { theme: themeFromTokens(defaultTheme, root), darkMode: root.dataset.theme === "dark" };
}

/**
 * Keeps an open Univer instance aligned with the active interface pack, organization brand ramp, and light/dark
 * theme context (`data-theme`). Any skin pack (Google GM3, future Fluent UI or Slack) updates Univer automatically
 * through the same `--ow-palette-*` tokens without editor-specific branches.
 */
export function syncEditorTheme(
  target: EditorThemeTarget,
  root: HTMLElement = document.documentElement,
  events: Pick<EventTarget, "addEventListener" | "removeEventListener"> = window,
): () => void {
  const initial = editorTheme(root);
  let lastTheme = JSON.stringify(target.getCurrentTheme ? target.getCurrentTheme() : initial.theme);
  let lastDark = target.isDarkMode ? target.isDarkMode() : initial.darkMode;

  const apply = () => {
    const next = editorTheme(root);
    const nextTheme = JSON.stringify(next.theme);
    if (nextTheme !== lastTheme) {
      lastTheme = nextTheme;
      target.setTheme(next.theme);
    }
    if (next.darkMode !== lastDark) {
      lastDark = next.darkMode;
      target.toggleDarkMode(next.darkMode);
    }
  };

  // Reconcile once on attach so any dark-mode or brand change during async mount takes effect immediately.
  apply();
  events.addEventListener(TOKENS_CHANGED, apply);
  const observer = typeof MutationObserver === "function" ? new MutationObserver(apply) : undefined;
  observer?.observe(root, { attributes: true, attributeFilter: ["data-theme", "data-palette", "data-brand-color"] });
  return () => {
    events.removeEventListener(TOKENS_CHANGED, apply);
    observer?.disconnect();
  };
}
