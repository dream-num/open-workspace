import type { LocaleTag } from "@open-workspace/core/localization";

/*
 * Choosing a language (GLB-021). A request is matched against what is available: the same tag first, then the
 * same language in the same script, preferring the same region. The script is never crossed: Traditional
 * Chinese falls back to Traditional Chinese and then to the fallback language, never to Simplified Chinese.
 */

/** The canonical form of a tag, or `undefined` when it is not a well-formed BCP 47 tag. */
export function canonicalize(tag: string): LocaleTag | undefined {
  try {
    return Intl.getCanonicalLocales(tag.trim())[0];
  } catch {
    return undefined;
  }
}

interface Parts { language: string; script: string; region: string }
function partsOf(tag: LocaleTag): Parts {
  const locale = new Intl.Locale(tag).maximize();
  return { language: locale.language, script: locale.script ?? "", region: locale.region ?? "" };
}
const sameScript = (a: Parts, b: Parts) => a.language === b.language && a.script === b.script;

export interface Negotiated {
  locale: LocaleTag;
  /** Why it is not the first one asked for, when it is not. */
  fallbackReason?: string;
}

/**
 * The best of `available` for the languages `requested`, in order of preference, or `fallback` when none comes
 * close. Tags that are not well-formed are passed over.
 */
export function negotiate(requested: readonly string[], available: readonly LocaleTag[], fallback: LocaleTag): Negotiated {
  const candidates = available.map((tag) => ({ tag, parts: partsOf(tag) }));
  for (const [index, raw] of requested.entries()) {
    const wanted = canonicalize(raw);
    if (!wanted) continue;
    const exact = candidates.find(({ tag }) => tag.toLowerCase() === wanted.toLowerCase());
    if (exact) return index === 0 ? { locale: exact.tag } : { locale: exact.tag, fallbackReason: `${requested[0]} is not available` };
    const parts = partsOf(wanted);
    const close = candidates.filter((candidate) => sameScript(candidate.parts, parts));
    const best = close.find((candidate) => candidate.parts.region === parts.region) ?? close[0];
    if (best) return { locale: best.tag, fallbackReason: `${wanted} is not available; ${best.tag} is the same language in the same script` };
  }
  return { locale: fallback, fallbackReason: requested.length ? `none of ${requested.join(", ")} is available` : "nothing was asked for" };
}

/**
 * The languages a message is looked up in, in order: the tag itself, the others in the same language and script,
 * then the fallback language. `zh-HK` gives `zh-HK, zh-TW, en-US`.
 */
export function fallbackChain(tag: LocaleTag, available: readonly LocaleTag[], fallback: LocaleTag): LocaleTag[] {
  const parts = partsOf(tag);
  const chain = [tag];
  for (const other of available) if (!chain.includes(other) && sameScript(partsOf(other), parts)) chain.push(other);
  if (!chain.includes(fallback)) chain.push(fallback);
  return chain;
}

/** The languages of an `Accept-Language` header, most wanted first. Entries with `q=0` are left out. */
export function acceptedLanguages(header: string | undefined): string[] {
  if (!header) return [];
  return header.split(",")
    .map((entry, order) => {
      const [tag, ...parameters] = entry.trim().split(";");
      const q = parameters.map((parameter) => /^\s*q=([\d.]+)\s*$/.exec(parameter)?.[1]).find(Boolean);
      return { tag: tag.trim(), q: q === undefined ? 1 : Number(q), order };
    })
    .filter(({ tag, q }) => tag && tag !== "*" && q > 0)
    .sort((a, b) => b.q - a.q || a.order - b.order)
    .map(({ tag }) => tag);
}
