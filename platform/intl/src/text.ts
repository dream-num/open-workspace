import { WorkspaceError } from "@open-workspace/core/errors";
import type { Direction, LocaleTag } from "@open-workspace/core/localization";
import { canonicalize } from "./negotiate.ts";

/*
 * Text as people see it (GLB-044, GLB-045, GLB-047; docs/design/globalization.md, section 8). The length of a
 * JavaScript string counts UTF-16 units, which is not what a person counts: a family emoji is eleven of them, an
 * accented letter typed with a combining mark two, a Korean syllable in its decomposed form three. Everything here
 * works on graphemes, the characters a person sees, and on the runtime's `Intl`: `Intl.Segmenter` cuts graphemes
 * and words, `Intl.Collator` orders. Nothing reads a process-wide language: a locale is always passed.
 *
 * The runtime's data stands behind an interface (`TextProvider`), so that a deployment whose runtime lacks a
 * language's dictionary can put another segmenter or collator there without changing a caller.
 */

/** One piece of a text, as a segmenter cuts it. */
export interface TextSegment { segment: string; index: number; isWordLike?: boolean }

/** How one locale orders text, with the options that were really applied. */
export interface ProvidedCollator { compare(a: string, b: string): number; locale: string; collation: string; numeric: boolean; caseFirst: string }

/** What cuts and orders text. The default asks `Intl`; another can stand in for it. */
export interface TextProvider {
  /** The release of the data the answers come from. Orders made with different releases are not comparable. */
  version: string;
  segment(text: string, locale: LocaleTag | undefined, granularity: "grapheme" | "word" | "sentence"): Iterable<TextSegment>;
  collator(locale: LocaleTag, options: { usage: "sort" | "search"; sensitivity?: "base" | "accent" | "case" | "variant"; numeric?: boolean }): ProvidedCollator;
}

const segmenters = new Map<string, Intl.Segmenter>();
function segmenterOf(locale: LocaleTag | undefined, granularity: "grapheme" | "word" | "sentence") {
  const key = `${granularity}\u0000${locale ?? ""}`;
  let segmenter = segmenters.get(key);
  if (!segmenter) {
    // A tag the runtime does not know is cut by the rules that hold for every language, never by the process's own.
    try { segmenter = new Intl.Segmenter(locale, { granularity }); } catch { segmenter = new Intl.Segmenter("und", { granularity }); }
    if (segmenters.size > 200) segmenters.clear();
    segmenters.set(key, segmenter);
  }
  return segmenter;
}

/**
 * The release of the runtime's Unicode data: ICU's, CLDR's and Unicode's in Node. A browser does not say, and is
 * `unknown`: the page shows an order, and the server, which knows its release, pages by it.
 */
export function runtimeTextData(): string {
  const versions = (globalThis as { process?: { versions?: { icu?: string; cldr?: string; unicode?: string } } }).process?.versions;
  return versions?.icu ? `icu-${versions.icu}/cldr-${versions.cldr ?? "unknown"}/unicode-${versions.unicode ?? "unknown"}` : "unknown";
}

/** The provider on the runtime's own `Intl`. */
export const intlTextProvider: TextProvider = {
  version: runtimeTextData(),
  segment: (text, locale, granularity) => segmenterOf(locale, granularity).segment(text),
  collator(locale, { usage, sensitivity, numeric }) {
    // A language the runtime has no rules for is ordered by CLDR's root order, which English uses unchanged, and
    // never by the language the process happens to run in: two servers must agree.
    const known = Intl.Collator.supportedLocalesOf(locale).length > 0;
    const collator = new Intl.Collator(known ? locale : "en", { usage, ...(sensitivity ? { sensitivity } : {}), ...(numeric === undefined ? {} : { numeric }) });
    const resolved = collator.resolvedOptions();
    return { compare: collator.compare, locale: resolved.locale, collation: resolved.collation, numeric: resolved.numeric, caseFirst: resolved.caseFirst };
  },
};

/** An order of text that says which it is: the locale, the rules and the release of the data it was made with. */
export interface Collation {
  /** One string for all of it. Two orders are the same order exactly when their ids are equal (GLB-047). */
  id: string;
  /** The locale that was applied, which may be less than what was asked for. */
  locale: LocaleTag;
  /** CLDR's name of the rules: `default`, `pinyin`, `stroke`, `phonebk`. */
  rules: string;
  numeric: boolean;
  version: string;
  compare(a: string, b: string): number;
}

/** Text by its UTF-16 units: the order of ids and protocol names, which no language's rules ever touch (GLB-047). */
export const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const formatting = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const strongRtl = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;
const strong = /[\p{L}]/u;

/** What a text service answers. Every function is pure, and none reads the runtime's own language. */
export interface ITextService {
  /** The characters a person sees, each whole: an emoji sequence, a letter with its marks, a syllable. */
  graphemes(text: string): string[];
  /** How many characters a person sees. This, and never `text.length`, is what a length limit counts (GLB-045). */
  count(text: string): number;
  /** At most `max` graphemes from the start, none of them cut. */
  limit(text: string, max: number): string;
  /** The text within `max` graphemes: as it is when it fits, otherwise its start and `ellipsis`, which counts. */
  truncate(text: string, max: number, ellipsis?: string): string;
  /** The index where the grapheme before `index` starts: where a cursor goes, and what backspace removes. */
  before(text: string, index: number): number;
  /** The index after the grapheme at `index`. */
  after(text: string, index: number): number;
  /** The words of a text in a language, without the spaces and punctuation between them. */
  words(text: string, locale: LocaleTag): string[];
  /** The order of a language, stated: sorting and paging by it are bound to its id. */
  collation(locale: LocaleTag, options?: { numeric?: boolean }): Collation;
  readonly provider: TextProvider;
}

export function createTextService(provider: TextProvider = intlTextProvider): ITextService {
  const cut = (text: string) => provider.segment(text, undefined, "grapheme");
  const graphemes = (text: string) => Array.from(cut(text), ({ segment }) => segment);
  // Text of the Basic Latin block alone has one unit per grapheme, apart from a line break written as CR LF.
  const plain = (text: string) => /^[ -~]*$/.test(text);
  const count = (text: string) => {
    if (plain(text)) return text.length;
    let total = 0;
    for (const _ of cut(text)) total++;
    return total;
  };
  const limit = (text: string, max: number) => {
    const most = Math.max(0, Math.floor(max));
    if (text.length <= most) return text;
    if (plain(text)) return text.slice(0, most);
    let taken = 0;
    for (const { index } of cut(text)) {
      if (taken === most) return text.slice(0, index);
      taken++;
    }
    return text;
  };
  const boundaries = (text: string) => [...Array.from(cut(text), ({ index }) => index), text.length];
  const collations = new Map<string, Collation>();
  return {
    provider, graphemes, count, limit,
    truncate(text, max, ellipsis = "\u2026") {
      if (count(text) <= max) return text;
      const room = Math.max(0, Math.floor(max) - count(ellipsis));
      // A space before the ellipsis reads as a word that ended; a mark that only shapes its neighbour is not left dangling.
      return limit(text, room).replace(/[\s\u200D]+$/u, "") + ellipsis;
    },
    before(text, index) {
      const at = Math.min(Math.max(index, 0), text.length);
      let previous = 0;
      for (const boundary of boundaries(text)) {
        if (boundary >= at) break;
        previous = boundary;
      }
      return previous;
    },
    after(text, index) {
      const at = Math.min(Math.max(index, 0), text.length);
      return boundaries(text).find((boundary) => boundary > at) ?? text.length;
    },
    words(text, locale) {
      const found: string[] = [];
      for (const part of provider.segment(text, locale, "word")) if (part.isWordLike) found.push(part.segment);
      return found;
    },
    collation(locale, options = {}) {
      const asked = canonicalize(locale);
      if (!asked) throw new WorkspaceError("invalid_input", `"${locale}" is not a language tag.`);
      const key = `${asked}\u0000${options.numeric ?? ""}`;
      const known = collations.get(key);
      if (known) return known;
      const collator = provider.collator(asked, { usage: "sort", numeric: options.numeric });
      const made: Collation = {
        id: `${collator.locale};co=${collator.collation};kn=${collator.numeric};kf=${collator.caseFirst};data=${provider.version}`,
        locale: collator.locale, rules: collator.collation, numeric: collator.numeric, version: provider.version, compare: collator.compare,
      };
      if (collations.size > 200) collations.clear();
      collations.set(key, made);
      return made;
    },
  };
}

/** The text service on the runtime's own data. */
export const text = createTextService();

/**
 * The direction a text starts in: that of its first strong character, as the Unicode bidirectional algorithm
 * decides for a paragraph (UAX #9, P2 and P3). `undefined` for a text without one, such as digits and punctuation,
 * which takes the direction of what surrounds it.
 */
export function baseDirection(value: string): Direction | undefined {
  // Only a letter is strong: a digit, Arabic-Indic ones included, a mark and punctuation decide nothing.
  for (const character of value) if (strong.test(character)) return strongRtl.test(character) ? "rtl" : "ltr";
  return undefined;
}

/** Whether a text has a letter of a right-to-left script anywhere in it. */
export const hasRightToLeft = (value: string) => strongRtl.test(value);

/** Whether a text carries characters that change the direction of what follows them. */
export const hasDirectionControls = (value: string) => value.search(formatting) >= 0;

/** A text without the invisible characters that turn direction: for a place that sets direction itself. */
export const withoutDirectionControls = (value: string) => value.replace(formatting, "");

const FSI = "\u2068", LRI = "\u2066", RLI = "\u2067", PDI = "\u2069", PDF = "\u202C";

/**
 * A text made safe to put inside another, where no markup can isolate it: a notification, a title, a line of an
 * export (GLB-044). It is wrapped in an isolate, so that its direction comes from itself (`auto`) or is the one
 * given, and neither it nor the text around it reorders the other: a file name in Arabic followed by "(2)" keeps
 * the number where the sentence puts it. Embeddings, overrides and isolates the text opened and did not close are
 * closed inside the wrapper, so that a name such as one carrying U+202E cannot turn what comes after it around.
 * Markup has `<bdi>` and `dir="auto"` for this, and uses those instead.
 */
export function isolate(value: string, direction: Direction | "auto" = "auto"): string {
  let embeddings = 0, isolates = 0, balanced = "";
  for (const character of value) {
    if (/[\u202A\u202B\u202D\u202E]/.test(character)) embeddings++;
    else if (/[\u2066-\u2068]/.test(character)) isolates++;
    else if (character === PDF) { if (!embeddings) continue; embeddings--; }
    else if (character === PDI) { if (!isolates) continue; isolates--; }
    balanced += character;
  }
  return (direction === "auto" ? FSI : direction === "rtl" ? RLI : LRI) + balanced + PDF.repeat(embeddings) + PDI.repeat(isolates) + PDI;
}
