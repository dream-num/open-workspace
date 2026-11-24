import type { LocaleTag } from "@open-workspace/core/localization";
import { contentLanguage, indexText, searchQuery } from "@open-workspace/intl/search";
import { text } from "@open-workspace/intl/text";

/*
 * The order and the search of names in the page (G5; GLB-047, GLB-048), by the same functions the server uses for
 * programs. Kept apart from text.ts so that the search rules load with the pages that list files, not with the
 * first script.
 */

/**
 * The order of names in a language, the interface's: by its collation, digits by their value. It is the order the
 * server pages by when a program asks Drive's search for the same language, so a list reads the same in both.
 */
export function byName(locale: LocaleTag): (left: { name: string }, right: { name: string }) => number {
  const { compare } = text.collation(locale, { numeric: true });
  return (left, right) => compare(left.name, right.name);
}

/**
 * Whether a name answers a question, by the rules of the name's own language: every piece of the question begins
 * a word of the name. Nothing asked matches everything. The server finds by the same rules.
 */
export function nameFilter(query: string, locale: LocaleTag): (name: string) => boolean {
  const question = searchQuery(query);
  if (question.empty) return () => true;
  return (name) => Boolean(question.match([indexText("name", name, contentLanguage(name, locale))]));
}
