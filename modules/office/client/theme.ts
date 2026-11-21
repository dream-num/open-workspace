import { themeFromTokens } from "@open-workspace/client-core/theme";
import { defaultTheme } from "@univerjs/themes";

/** Univer writes theme variables to the document root, so all editors use the same installed tokens. */
export function editorTheme() {
  const root = document.documentElement;
  return { theme: themeFromTokens(defaultTheme, root), darkMode: root.dataset.theme === "dark" };
}
