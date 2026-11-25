import { WorkspaceError } from "@open-workspace/core/errors";
import type { LocaleTag } from "@open-workspace/core/localization";

/*
 * Names, phone numbers and postal addresses in international structures (G7, GLB-049), the shapes P1's contacts are
 * kept in. Nothing here applies one country's rules to everyone:
 *
 * - A name is kept whole, as its person writes it. Its parts are only what someone gave; a full name is never split
 *   into given and family names, so `李小龙`, `José María García López` and `Nguyễn Thị Minh Khai` stay as written.
 *   Where a name is written from its parts, `order` says which comes first, and names in Han, Hiragana, Katakana or
 *   Hangul are joined without a space. How it reads (furigana, pinyin) is a field of its own, never derived.
 * - A phone number keeps what was typed. Its E.164 form is kept beside it only where the person wrote the country code
 *   with a plus; the workspace has no numbering plans to guess one from, and never adds a country code itself.
 * - An address names its country (ISO 3166-1) and keeps its lines as written; the parts some countries have and others
 *   do not (a sorting code, a dependent locality, a region) are each optional, and `formatted` keeps an address as it
 *   is written on an envelope where it came that way.
 *
 * Data from a provider or a vendor's SDK is turned into these types first, keeping its own fields where they are known.
 */

export interface PersonName {
  /** The name in full, as its person writes it. Shown as it is; never put together from guessed parts. */
  full: string;
  given?: string;
  family?: string;
  middle?: string;
  prefix?: string;
  suffix?: string;
  /** How it reads, where its script does not say: furigana, pinyin, a romanization the person chose. */
  phonetic?: { full?: string; given?: string; family?: string };
  /** Which part comes first when the name is written from its parts. */
  order?: "givenFirst" | "familyFirst";
  /** The language the name is written in, where known. */
  language?: LocaleTag;
}

export const phoneKinds = ["mobile", "work", "home", "fax", "other"] as const;
export interface PhoneNumber {
  /** As it was typed or came from its source. */
  value: string;
  /** `+8613800138000`: only where the value was written with a plus and its country code. */
  e164?: string;
  kind?: (typeof phoneKinds)[number];
}

export interface PostalAddress {
  /** ISO 3166-1 alpha-2, such as JP or DE. */
  country: string;
  /** Street, building and the rest, line by line, as written. */
  lines: string[];
  locality?: string;
  dependentLocality?: string;
  region?: string;
  postalCode?: string;
  sortingCode?: string;
  /** The whole address as it is written on an envelope, where it came that way. */
  formatted?: string;
  /** The language and script it is written in, such as ja-JP or ja-Latn. */
  language?: LocaleTag;
  kind?: "home" | "work" | "other";
}

const invalid = (message: string): never => { throw new WorkspaceError("invalid_input", message); };
const trimmed = (value: string | undefined) => value?.replace(/\s+/g, " ").trim() || undefined;
/** Scripts whose names are written without a space between their parts. */
const UNSPACED = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー・]+$/u;

/** A name written from its parts, in its order: only for a name given without its full form. */
export function nameFromParts(name: Omit<PersonName, "full">): string {
  const given = [trimmed(name.given), trimmed(name.middle)].filter(Boolean).join(" ");
  const family = trimmed(name.family);
  const parts = (name.order === "familyFirst" ? [family, given] : [given, family]).filter((part): part is string => Boolean(part));
  const joined = parts.every((part) => UNSPACED.test(part)) ? parts.join("") : parts.join(" ");
  return [trimmed(name.prefix), joined, trimmed(name.suffix)].filter(Boolean).join(" ");
}

/** A name as given, checked: its full form as written, or written from the parts given when it came without one. */
export function checkedName(input: Partial<PersonName>): PersonName {
  const parts = { ...input, full: undefined };
  const full = trimmed(input.full) ?? trimmed(nameFromParts(parts));
  if (!full) invalid("A name needs its full form or at least one of its parts.");
  const kept: PersonName = { full: full! };
  for (const key of ["given", "family", "middle", "prefix", "suffix", "language"] as const) {
    const value = trimmed(input[key]);
    if (value) kept[key] = value;
  }
  if (input.order) kept.order = input.order;
  const phonetic = input.phonetic && Object.fromEntries(Object.entries(input.phonetic).map(([key, value]) => [key, trimmed(value)]).filter(([, value]) => value));
  if (phonetic && Object.keys(phonetic).length) kept.phonetic = phonetic;
  return kept;
}

/** A phone number as typed, with its E.164 form beside it only where it was written with a plus and its country code. */
export function phoneOf(value: string, kind?: PhoneNumber["kind"]): PhoneNumber {
  const typed = trimmed(value);
  if (!typed) return invalid("A phone number has some digits.");
  if (!/^[+\d\s().\-/]+$|^[+\d\s().\-/]+\s*(ext\.?|x)\s*\d+$/i.test(typed!)) invalid(`"${typed}" is not a phone number: it has more than digits, spaces and + ( ) - . /.`);
  const digits = typed!.replace(/\s*(ext\.?|x)\s*\d+$/i, "").replace(/[\s().\-/]/g, "");
  const e164 = /^\+[1-9]\d{6,14}$/.test(digits) ? digits : undefined;
  return { value: typed!, ...(e164 ? { e164 } : {}), ...(kind ? { kind } : {}) };
}

/** An address as given, checked: its country, and lines as written; the parts a country does not have are left out. */
export function checkedAddress(input: Partial<PostalAddress>): PostalAddress {
  const country = trimmed(input.country)?.toUpperCase();
  if (!country || !/^[A-Z]{2}$/.test(country)) invalid("An address names its country by its two-letter ISO 3166 code, such as JP or DE.");
  const lines = (input.lines ?? []).map((line) => trimmed(line)).filter((line): line is string => Boolean(line));
  const formatted = input.formatted?.split(/\r?\n/).map((line) => trimmed(line)).filter(Boolean).join("\n") || undefined;
  if (!lines.length && !formatted) invalid("An address has at least one line, or the whole of it as written.");
  const kept: PostalAddress = { country: country!, lines };
  for (const key of ["locality", "dependentLocality", "region", "postalCode", "sortingCode", "language"] as const) {
    const value = trimmed(input[key]);
    if (value) kept[key] = value;
  }
  if (formatted) kept.formatted = formatted;
  if (input.kind) kept.kind = input.kind;
  return kept;
}
