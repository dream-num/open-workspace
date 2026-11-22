import type { LocalizationPreferencesView } from "@open-workspace/core/localization-settings";
import { formatters } from "@open-workspace/intl/format";
import { negotiate } from "@open-workspace/intl/negotiate";
import { session } from "./account";
import { callCapability } from "./capabilities";
import { applyLocale, getLocale, loadLocale, setCatalogFallback } from "./i18n";
import { deviceTimeZone, publishLocalization, setSignInLocales } from "./localization";
import { serverStatus } from "./server";

let readSequence = 0;
let appliedSequence = 0;

export async function apply(view: LocalizationPreferencesView) {
  const request = ++appliedSequence;
  await loadLocale(view.context.uiLocale).catch(() => {});
  if (request === appliedSequence) publishLocalization(view, formatters(view.context));
}

export async function refresh() {
  const request = ++readSequence;
  const applied = appliedSequence;
  const expectedWorkspace = (await session())?.principal?.workspace?.id;
  const view = await callCapability<LocalizationPreferencesView>("localization.preferences.get", { deviceTimeZone: deviceTimeZone(), expectedWorkspace });
  if (request === readSequence && applied === appliedSequence) await apply(view);
  return view;
}

export async function saveLanguage(locale: string, expectedVersion: number, expectedWorkspace: string) {
  await callCapability<LocalizationPreferencesView>("localization.preferences.update", {
    deviceTimeZone: deviceTimeZone(), expectedWorkspace, changes: { uiLocale: { value: locale, expectedVersion } },
  }).then(apply, () => refresh().catch(() => undefined));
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
    await refresh();
    return;
  }
  if (!choices) return;
  const { allowedUiLocales, fallback } = choices;
  const asked = [getLocale(), ...navigator.languages];
  await applyLocale(negotiate(asked, allowedUiLocales, allowedUiLocales.includes(fallback) ? fallback : allowedUiLocales[0]).locale);
}
