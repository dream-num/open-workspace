import { useSyncExternalStore } from "react";
import type { LocalizationPreferencesView } from "@open-workspace/core/localization-settings";
import type { Formatters } from "@open-workspace/intl/format";
import { applyLoadedLocale, locales, setLocale } from "./i18n";

let preferences: LocalizationPreferencesView | undefined;
let formats: Formatters | undefined;
let signInLocales = locales;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const current = () => preferences;

export const deviceTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
export const useLocalizationPreferences = () => useSyncExternalStore(subscribe, current);
export const displayFormats = () => formats;
export const hasLocalizationPreferences = () => preferences !== undefined;
export const interfaceLocales = () => preferences?.preferences.uiLocale.locked ? [preferences.context.uiLocale] : preferences?.allowedUiLocales ?? signInLocales;
export const setSignInLocales = (choices: readonly string[]) => { signInLocales = choices; };
const requests = () => import("./localization-requests");
export const loadWorkspaceLocalization = () => requests().then(({ load }) => load());
export const applyLocalization = (view: LocalizationPreferencesView) => requests().then(({ apply }) => apply(view));
export const refreshLocalization = () => requests().then(({ refresh }) => refresh()).then((view) => preferences ?? view);

export function publishLocalization(view: LocalizationPreferencesView, format: Formatters) {
  formats = format;
  preferences = view;
  applyLoadedLocale(view.context.uiLocale, format.messages);
  listeners.forEach((listener) => listener());
}

/** A workspace header changes the same saved preference as the Settings page. */
export function chooseInterfaceLocale(locale: string) {
  if (!interfaceLocales().includes(locale)) return;
  const saved = preferences;
  if (!saved) { setLocale(locale); return; }
  void requests().then(({ saveLanguage }) => saveLanguage(locale, saved.preferences.uiLocale.version, saved.workspace))
    .catch(() => undefined);
}
