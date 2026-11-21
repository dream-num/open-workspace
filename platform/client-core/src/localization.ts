import { useSyncExternalStore } from "react";
import type { LocalizationPreferencesView } from "@open-workspace/core/localization-settings";
import type { Formatters } from "@open-workspace/intl/format";
import { applyLocale, locales, setLocale } from "./i18n";

let preferences: LocalizationPreferencesView | undefined;
let formats: Formatters | undefined;
let signInLocales = locales;
let revision = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const current = () => preferences;

export const deviceTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
export const useLocalizationPreferences = () => useSyncExternalStore(subscribe, current);
export const displayFormats = () => formats;
export const interfaceLocales = () => preferences?.preferences.uiLocale.locked ? [preferences.context.uiLocale] : preferences?.allowedUiLocales ?? signInLocales;
export const setSignInLocales = (choices: readonly string[]) => { signInLocales = choices; };
export const loadWorkspaceLocalization = () => import("./localization-requests").then(({ load }) => load());

export async function applyLocalization(view: LocalizationPreferencesView) {
  const request = ++revision;
  const [runtime] = await Promise.all([import("@open-workspace/intl/format"), applyLocale(view.context.uiLocale)]);
  if (request !== revision) return;
  formats = runtime.formatters(view.context);
  preferences = view;
  listeners.forEach((listener) => listener());
}

export async function refreshLocalization() {
  const request = ++revision;
  const { read } = await import("./localization-requests");
  const view = await read();
  if (request === revision) await applyLocalization(view);
  return preferences ?? view;
}

/** A workspace header changes the same saved preference as the Settings page. */
export function chooseInterfaceLocale(locale: string) {
  if (!interfaceLocales().includes(locale)) return;
  const saved = preferences;
  if (!saved) { setLocale(locale); return; }
  void import("./localization-requests").then(({ saveLanguage }) => saveLanguage(locale, saved.preferences.uiLocale.version, saved.workspace))
    .catch(() => undefined);
}
