import { MESSAGE_ID, PACK_LIMITS, type PackEntry, type PackFinding } from "@open-workspace/core/language-packs";
import type { LocaleTag } from "@open-workspace/core/localization";
import { argumentDifference, argumentsOf } from "./messages.ts";

/*
 * The checks a language pack passes before it is published (GLB-020, GLB-021, GLB-023, GLB-024). They are the same on
 * the server, which refuses a pack, and in Admin, which shows the findings before an administrator publishes. Each
 * entry is checked against the English source it names; the page uses an entry only while that is still the source
 * of its release, so together nothing reaches a reader with arguments that do not match.
 */

/** A term an organization's glossary asks for: where the source says `source`, the text says `target`. */
export interface Term { source: string; target: string }

/** Markup a text has that its source does not: a pack changes words, never what the page draws. */
const tags = (text: string) => new Set(text.match(/<\/?[A-Za-z!][^>]*>/g) ?? []);

/** What is wrong with one entry (problems) and what is worth a look (warnings). */
export async function checkEntry(id: string, entry: PackEntry, terms: readonly Term[] = []): Promise<{ problems: PackFinding[]; warnings: PackFinding[] }> {
  const problems: PackFinding[] = [];
  const warnings: PackFinding[] = [];
  if (!MESSAGE_ID.test(id) || id.length > PACK_LIMITS.id) {
    problems.push({ id, code: "id", message: `${id} is not a message id: a namespace and words joined by dots, such as drive.moveToTrash.` });
    return { problems, warnings };
  }
  if (entry.source.trim() && !entry.text.trim()) problems.push({ id, code: "empty", message: `${id} has no text.` });
  const source = new Set(tags(entry.source));
  const added = [...tags(entry.text)].filter((tag) => !source.has(tag));
  if (added.length) problems.push({ id, code: "markup", message: `${id} adds markup its source does not have: ${added.join(" ")}.` });
  let wanted: Set<string> | undefined;
  try {
    wanted = await argumentsOf(entry.source);
  } catch (error) {
    problems.push({ id, code: "syntax", message: `${id}: the source does not parse: ${(error as Error).message}` });
  }
  try {
    const got = await argumentsOf(entry.text);
    const difference = wanted && argumentDifference(wanted, got);
    if (difference) problems.push({ id, code: "arguments", message: `${id}: the arguments differ from the source's (${difference}).` });
  } catch (error) {
    problems.push({ id, code: "syntax", message: `${id} does not parse: ${(error as Error).message}` });
  }
  const source_ = entry.source.toLocaleLowerCase("en-US");
  const text = entry.text.toLocaleLowerCase();
  for (const term of terms) {
    if (source_.includes(term.source.toLocaleLowerCase("en-US")) && !text.includes(term.target.toLocaleLowerCase())) {
      warnings.push({ id, code: "glossary", message: `${id}: the glossary translates "${term.source}" as "${term.target}", which the text does not use.` });
    }
  }
  return { problems, warnings };
}

/** Every entry of a pack checked; problems refuse it, warnings do not. */
export async function checkEntries(entries: Record<string, PackEntry>, terms: readonly Term[] = []) {
  const problems: PackFinding[] = [];
  const warnings: PackFinding[] = [];
  for (const [id, entry] of Object.entries(entries)) {
    const found = await checkEntry(id, entry, terms);
    problems.push(...found.problems);
    warnings.push(...found.warnings);
  }
  return { problems, warnings, entries: Object.keys(entries).length, reviewed: Object.values(entries).filter(({ reviewed }) => reviewed).length };
}

/** The entries in a canonical order, so that the same texts always give the same hash. */
export const canonicalEntries = (entries: Record<string, PackEntry>) =>
  JSON.stringify(Object.keys(entries).sort().map((id) => [id, entries[id].source, entries[id].text, entries[id].reviewed]));

/**
 * How far a language's texts go against the release's English (GLB-024, GAT-03): `complete` only when every message
 * has a text for the current source and a person reviewed each; `partial` when some do; `fallback` when none.
 * An entry translated from an older source counts as missing: partial coverage never passes as complete.
 */
export function coverage(english: ReadonlyMap<string, string> | Record<string, string>, texts: Record<string, Pick<PackEntry, "source" | "reviewed"> & { text?: string }>) {
  const sources = english instanceof Map ? english : new Map(Object.entries(english));
  let translated = 0;
  let reviewed = 0;
  const stale: string[] = [];
  for (const [id, source] of sources) {
    const entry = texts[id];
    if (!entry) continue;
    if (entry.source !== source) { stale.push(id); continue; }
    translated++;
    if (entry.reviewed) reviewed++;
  }
  const total = sources.size;
  const state = total > 0 && reviewed === total ? "complete" : translated > 0 ? "partial" : "fallback";
  return { total, translated, reviewed, stale, state } as { total: number; translated: number; reviewed: number; stale: string[]; state: "complete" | "partial" | "fallback" };
}

/**
 * Whether a glossary into `to` serves a pack in `locale`: the same tag, or a tag of the language alone (`fr` for
 * `fr-FR`). A glossary into one script never serves another (`zh-CN` is not `zh-TW`).
 */
export function glossaryFits(to: LocaleTag, locale: LocaleTag) {
  const [left, right] = [to.toLowerCase(), locale.toLowerCase()];
  return left === right || (!left.includes("-") && right.split("-")[0] === left);
}
