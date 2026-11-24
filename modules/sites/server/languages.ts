import { directionOfTag, type LanguageSource, type SiteInfo, type SiteLanguages } from "@open-workspace/sites-contracts";
import { acceptedLanguages, negotiate } from "@open-workspace/intl/negotiate";

/*
 * A Site's languages and its visitors' (G8; GLB-053, GLB-044). The author declares which languages the pages are in;
 * each visitor is shown one of those, by what they choose on the page, else by their own settings, else by their
 * browser, else the Site's default. The author's own language plays no part: two visitors of one release may read it in
 * two languages, and the author reads it in whichever they choose like anyone else.
 */

/** What a visitor brings: a language chosen on the page, the interface language of their settings, their browser's header. */
export interface VisitorAsks { chosen?: string; settings?: string; accept?: string }

/** The visitor's language within the Site's, how it was arrived at, and what the Site offers; `undefined` for a Site that declares none. */
export function visitorLanguage(languages: SiteLanguages | undefined, asks: VisitorAsks): SiteInfo["language"] {
  if (!languages) return undefined;
  const supported = languages.supported.map((tag) => ({ tag, direction: directionOfTag(tag) }));
  const tries: [LanguageSource, string[]][] = [["chosen", asks.chosen ? [asks.chosen] : []], ["settings", asks.settings ? [asks.settings] : []], ["browser", acceptedLanguages(asks.accept)]];
  for (const [source, requested] of tries) {
    if (!requested.length) continue;
    const found = negotiate(requested, languages.supported, languages.default);
    // A language the Site does not have is passed over for the next way of asking, never answered with one it lacks.
    if (!found.fallbackReason || !found.fallbackReason.startsWith("none of")) return { tag: found.locale, direction: directionOfTag(found.locale), source, supported };
  }
  return { tag: languages.default, direction: directionOfTag(languages.default), source: "default", supported };
}

const escaped = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * A page marked with its language and direction, so that the browser, a screen reader and the page's own scripts know
 * them (GLB-044). A `lang` or `dir` the page writes itself stays: the author knows their page best.
 */
export function withLanguage(html: string, tag: string, direction: "ltr" | "rtl"): string {
  const open = /<html(\s[^>]*)?>/i.exec(html);
  if (!open) return `<html lang="${escaped(tag)}" dir="${direction}">${html}</html>`;
  const attributes = open[1] ?? "";
  const added = `${/\slang\s*=/i.test(attributes) ? "" : ` lang="${escaped(tag)}"`}${/\sdir\s*=/i.test(attributes) ? "" : ` dir="${direction}"`}`;
  return html.slice(0, open.index) + `<html${attributes}${added}>` + html.slice(open.index + open[0].length);
}
