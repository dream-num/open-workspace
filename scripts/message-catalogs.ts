import { compareCatalogs } from "../platform/intl/src/messages.ts";

type Catalog = Record<string, string>;

// These labels have an English source beside the declaration or in the capability registry.
const derived = /^[\w-]+\.(app|admin|kind|template|menu|watermark|sample)\.|^admin\.section\.|^flows\.(actionDescription|actionInput)\./;

export async function catalogProblems(english: Catalog, chinese: Catalog): Promise<string[]> {
  const problems: string[] = [];
  for (const id of Object.keys(english)) {
    if (!/^[\w-]+(?:\.[\w-]+)+$/.test(id)) problems.push(`${id}: expected a namespaced message id`);
  }
  for (const [locale, catalog] of [["en-US", english], ["zh-CN", chinese]] as const) {
    for (const [id, text] of Object.entries(catalog)) {
      if (typeof text !== "string" || !text.trim()) problems.push(`${id}: empty ${locale} message`);
    }
  }
  const paired = Object.fromEntries(Object.entries(chinese).filter(([id]) => Object.hasOwn(english, id) || !derived.test(id)));
  return [...problems, ...await compareCatalogs(english, paired)];
}
