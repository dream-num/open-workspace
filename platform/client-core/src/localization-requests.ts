import { revisionPack, type PackTexts } from "@open-workspace/core/language-packs";
import type { LocalizationPreferencesView } from "@open-workspace/core/localization-settings";
import { formatters } from "@open-workspace/intl/format";
import { negotiate } from "@open-workspace/intl/negotiate";
import { session } from "./account";
import { callCapability } from "./capabilities";
import { applyLocale, getLocale, loadLocale, setCatalogFallback, setOrganizationTexts } from "./i18n";
import { deviceTimeZone, publishLocalization, setSignInLocales } from "./localization";
import { serverStatus } from "./server";

let readSequence = 0;
let appliedSequence = 0;

/*
 * An organization's published texts, by organization and revision (GLB-022, GAT-08): a version once read never
 * changes, so each is fetched once; a newer revision is a new key, and the organizations of one browser never share.
 */
const packs = new Map<string, Promise<PackTexts | undefined>>();
const PACKS_KEPT = 8;

function organizationTexts(view: LocalizationPreferencesView) {
  const pack = revisionPack(view.context.catalogRevision);
  if (!pack || pack.locale !== view.context.uiLocale) return Promise.resolve(undefined);
  const key = `${view.workspace}\u0000${view.context.catalogRevision}`;
  let texts = packs.get(key);
  if (!texts) {
    texts = callCapability<PackTexts>("localization.catalog.texts", pack).catch(() => {
      // Without its texts the page shows the release's, and asks again next time.
      packs.delete(key);
      return undefined;
    });
    packs.set(key, texts);
    if (packs.size > PACKS_KEPT) packs.delete(packs.keys().next().value!);
  }
  return texts;
}

/**
 * Shows the resolved language with its texts. The language's catalogs and the organization's pack arrive together,
 * and only the latest view asked for is shown: an older answer arriving late never replaces a newer language or
 * pack (GAT-11). Nothing is drawn again from the start, so what a person is typing stays as it is.
 */
export async function apply(view: LocalizationPreferencesView) {
  const request = ++appliedSequence;
  const [, pack] = await Promise.all([loadLocale(view.context.uiLocale).catch(() => {}), organizationTexts(view)]);
  if (request !== appliedSequence) return;
  setOrganizationTexts(pack && {
    locale: view.context.uiLocale, revision: view.context.catalogRevision, entries: new Map(Object.entries(pack.entries)),
  });
  publishLocalization(view, formatters(view.context));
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
