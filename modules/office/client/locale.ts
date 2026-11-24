import { LocaleType } from "@univerjs/core";
import { interfaceLanguages, type Direction } from "@open-workspace/core/localization";
import type { LocalizationPreferencesView } from "@open-workspace/core/localization-settings";
import { officeLocaleCapabilities, type DocumentLocaleSettings } from "@open-workspace/core/office-locale";
import { callCapability } from "@open-workspace/client-core/capabilities";
import type { Locale } from "@open-workspace/client-core/i18n";

/*
 * What an editor is told about language, region and direction (G6; design/globalization.md, section 4). Univer takes
 * the interface language as `locale`, the person's format region as `region`, and the interface's direction as
 * `direction`, which in Univer 1.6.0 turns its interface and not the content (section 11). The document's own locale
 * is the document's: its content language goes on the editor's element as `lang`, for the browser's spelling, fonts
 * and assistive technology, and no setting of the reader's changes a value in it.
 */

const univerTypes = Object.values(LocaleType) as string[];

/**
 * The Univer region nearest a format region: the same tag, else the same language in the same script, the same
 * region preferred, else nothing, and Univer's region then follows its locale.
 */
export function univerRegion(tag: string): LocaleType | undefined {
  const exact = tag.replace("-", "");
  if (univerTypes.includes(exact)) return exact as LocaleType;
  let wanted: Intl.Locale;
  try { wanted = new Intl.Locale(tag).maximize(); } catch { return undefined; }
  const candidates = univerTypes.map((type) => {
    const locale = new Intl.Locale(`${type.slice(0, 2)}-${type.slice(2)}`).maximize();
    return { type, locale };
  }).filter(({ locale }) => locale.language === wanted.language && locale.script === wanted.script);
  return (candidates.find(({ locale }) => locale.region === wanted.region) ?? candidates[0])?.type as LocaleType | undefined;
}

export const directionOf = (locale: Locale): Direction => interfaceLanguages.find(({ tag }) => tag === locale)?.direction ?? "ltr";

/** The region and direction a new Univer is created with. Without a workspace server the region follows the locale. */
export async function editorLocale(locale: Locale): Promise<{ region?: LocaleType; direction: Direction }> {
  const direction = directionOf(locale);
  const view = await callCapability<LocalizationPreferencesView>("localization.preferences.get", {}).catch(() => undefined);
  const region = view?.context.formatLocale ? univerRegion(view.context.formatLocale) : undefined;
  return region ? { region, direction } : { direction };
}

/** Puts the document's content language on the editor's element, once the server answers it. */
export function markContentLanguage(container: HTMLElement, id: string) {
  void callCapability<DocumentLocaleSettings>(officeLocaleCapabilities.get, { id }).then((settings) => {
    // An empty lang says the language is unknown, where `und` is not one browsers act on.
    container.lang = settings.contentLanguage === "und" ? "" : settings.contentLanguage;
  }).catch(() => undefined);
}
