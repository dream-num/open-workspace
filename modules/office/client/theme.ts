import type { MountOptions } from "@open-workspace/client-core/editor/session";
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
  { darkMode, root = document.documentElement, events = window }: {
    darkMode?: NonNullable<MountOptions["presentation"]>["darkMode"];
    root?: HTMLElement;
    events?: Pick<EventTarget, "addEventListener" | "removeEventListener">;
  } = {},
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
    const dark = darkMode?.getSnapshot() ?? next.darkMode;
    if (dark !== lastDark) {
      lastDark = dark;
      target.toggleDarkMode(dark);
    }
  };

  // Reconcile once on attach so any dark-mode or brand change during async mount takes effect immediately.
  apply();
  const unsubscribe = darkMode?.subscribe(apply);
  events.addEventListener(TOKENS_CHANGED, apply);
  const observer = typeof MutationObserver === "function" ? new MutationObserver(apply) : undefined;
  observer?.observe(root, { attributes: true, attributeFilter: ["data-theme", "data-palette", "data-brand-color"] });
  return () => {
    events.removeEventListener(TOKENS_CHANGED, apply);
    observer?.disconnect();
    unsubscribe?.();
    // The SDK sets this class in a React layout effect. Its last effect cannot
    // run after unmount, so release a private override synchronously.
    if (darkMode && darkMode.getSnapshot() !== undefined) {
      root.classList.toggle("univer-dark", root.dataset.theme === "dark");
    }
  };
}
