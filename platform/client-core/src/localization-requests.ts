import type { LocalizationPreferencesView } from "@open-workspace/core/localization-settings";
import { negotiate } from "@open-workspace/intl/negotiate";
import { session } from "./account";
import { callCapability } from "./capabilities";
import { applyLocale, getLocale, setCatalogFallback } from "./i18n";
import { applyLocalization, deviceTimeZone, refreshLocalization, setSignInLocales } from "./localization";
import { serverStatus } from "./server";

export async function read() {
  const expectedWorkspace = (await session())?.principal?.workspace?.id;
  return callCapability<LocalizationPreferencesView>("localization.preferences.get", { deviceTimeZone: deviceTimeZone(), expectedWorkspace });
}

export async function saveLanguage(locale: string, expectedVersion: number, expectedWorkspace: string) {
  await callCapability<LocalizationPreferencesView>("localization.preferences.update", {
    deviceTimeZone: deviceTimeZone(), expectedWorkspace, changes: { uiLocale: { value: locale, expectedVersion } },
  }).then(applyLocalization, () => refreshLocalization().catch(() => undefined));
}

export async function load() {
  const [who, server] = await Promise.all([session(), serverStatus()]);
  const choices = server?.modules.localization;
  if (choices) {
    setSignInLocales(choices.allowedUiLocales);
    setCatalogFallback(choices.fallback);
  }
  if (!who) return;
  if (who.principal?.workspace) {
    await refreshLocalization();
    return;
  }
  if (!choices) return;
  const { allowedUiLocales, fallback } = choices;
  const asked = [getLocale(), ...navigator.languages];
  await applyLocale(negotiate(asked, allowedUiLocales, allowedUiLocales.includes(fallback) ? fallback : allowedUiLocales[0]).locale);
}
