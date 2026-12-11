import { useCallback, useSyncExternalStore } from "react";
import { FALLBACK_LANGUAGE, interfaceLanguages, type LocaleTag } from "@open-workspace/core/localization";
import type { Formatters } from "@open-workspace/intl/format";
import { formatMessage, formatMessageParts, loadMessageRuntime, nounParams, type MessageParams } from "@open-workspace/intl/messages";
import { fallbackChain, negotiate } from "@open-workspace/intl/negotiate";

/*
 * The page's texts (docs/design/globalization.md, section 5). Every text is a message: an id in its module's
 * namespace, such as `drive.moveToTrash`, with English as its source in ICU MessageFormat. A module registers,
 * per language, a loader for its catalog, English included; a language's catalogs are fetched when it is first
 * used, so that the first page carries ids rather than a second copy of its texts. A message missing in a language
 * falls back along a chain that keeps the script, and ends in English (GLB-021).
 *
 * The languages are Univer's (decision 0009). English and Simplified Chinese are offered; the other 17 are in
 * place and show English until their texts are finalized, all at once, so they are not offered yet.
 */

export type Locale = LocaleTag;
export type { MessageParams };

/** The languages a person can choose: those with texts of their own. */
export const locales: readonly Locale[] = interfaceLanguages.filter(({ state }) => state !== "fallback").map(({ tag }) => tag);
/** Each language's name for itself. */
export const localeNames: Readonly<Record<Locale, string>> = Object.fromEntries(interfaceLanguages.map(({ tag, name }) => [tag, name]));
const everyLanguage = interfaceLanguages.map(({ tag }) => tag);

type Catalog = Record<string, string>;
type Loader = () => Promise<{ default: Catalog }>;

const loaders = new Map<string, Partial<Record<Locale, Loader>>>();
const texts = new Map<Locale, Map<string, string>>();
const fetched = new Map<string, Promise<void>>();

/**
 * Declares where a module's catalogs come from, per language: English, the source, and its translations. Every id
 * in them is in `namespace`. Called when the module's manifest loads; `loadLocale` then fetches them.
 */
export function registerMessages(namespace: string, catalogs: Partial<Record<Locale, Loader>>) {
  loaders.set(namespace, { ...loaders.get(namespace), ...catalogs });
}
registerMessages("workspace", { "en-US": () => import("./messages.ts"), "zh-CN": () => import("./zh-CN.ts") });

const STORAGE_KEY = "open-workspace:locale";
function initialLocale(): Locale {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved && locales.includes(saved)) return saved;
  } catch { /* A portal can open a frame with browser storage disabled. */ }
  const browser = typeof navigator !== "undefined" ? (navigator.languages ?? [navigator.language]) : [];
  return negotiate(browser, locales, FALLBACK_LANGUAGE).locale;
}

let current = initialLocale();
const show = (locale: Locale) => {
  if (typeof document === "undefined") return;
  document.documentElement.lang = locale;
  document.documentElement.dir = interfaceLanguages.find(({ tag }) => tag === locale)?.direction ?? "ltr";
  // The language's script is drawn with the deployment's fonts for it, and the system's behind them (GLB-043).
  // They are worked out apart from the first script: text shows in the system's fonts until then.
  void import("../fonts").then(({ showFonts }) => showFonts(locale)).catch(() => undefined);
};
show(current);

export const getLocale = () => current;
let catalogFallback = FALLBACK_LANGUAGE;
export const setCatalogFallback = (locale: Locale) => { if (locales.includes(locale)) catalogFallback = locale; };
// A page resolves many messages against the same interface language and organization fallback.
let lastChain: { locale: Locale; fallback: Locale; tags: Locale[] } | undefined;
function chainOf(locale: Locale) {
  if (lastChain?.locale !== locale || lastChain.fallback !== catalogFallback) {
    lastChain = { locale, fallback: catalogFallback, tags: fallbackChain(locale, everyLanguage, catalogFallback) };
  }
  return lastChain.tags;
}
export const messageFallbacks = (locale: Locale) => [...chainOf(locale)];

/**
 * Fetches what a language needs: the message formatter, and the catalogs of every module registered so far along
 * the language's chain, which ends in English. The app waits for it before it first draws; an editor waits again
 * for its module.
 */
export async function loadLocale(locale: Locale = current) {
  await loadMessageRuntime();
  const pending: Promise<void>[] = [];
  let arrived = false;
  for (const tag of chainOf(locale)) {
    for (const [namespace, byLanguage] of loaders) {
      const load = byLanguage[tag];
      const key = `${tag}\u0000${namespace}`;
      if (!load || fetched.has(key)) { if (fetched.has(key)) pending.push(fetched.get(key)!); continue; }
      const done = load().then(({ default: catalog }) => {
        const into = texts.get(tag) ?? new Map<string, string>();
        texts.set(tag, into);
        for (const [id, text] of Object.entries(catalog)) {
          if (!id.startsWith(`${namespace}.`)) throw new Error(`The message "${id}" is outside its namespace "${namespace}".`);
          into.set(id, text);
        }
        arrived = true;
      }, (error: unknown) => {
        if (tag === FALLBACK_LANGUAGE) throw error;
        // A translated chunk can be unavailable while its English source and the other modules are intact.
        fetched.delete(key);
      });
      fetched.set(key, done);
      done.catch(() => fetched.delete(key));
      pending.push(done);
    }
  }
  await Promise.all(pending);
  // A module's catalog that arrives after the page first drew (an editor's) is new text: what was worked out from the
  // texts before it, by `useT()`'s function, is worked out again.
  if (arrived) {
    textsRevision++;
    listeners.forEach((listener) => listener());
  }
}

const listeners = new Set<() => void>();
let asked = 0;

/** Switches the language once its texts are here, so that the page never flashes in English first (GLB-022). */
export function setLocale(locale: Locale) {
  void applyLocale(locale, true);
}

/** Applies the language of a signed-in session without changing its browser's sign-in preference. */
export async function applyLocale(locale: Locale, remember = false) {
  if (!locales.includes(locale)) return;
  const request = ++asked;
  await loadLocale(locale).catch(() => {});
  // A later choice wins over an earlier one whose texts arrived late.
  if (request !== asked) return;
  activateLocale(locale, remember);
}

let messageDisplay: Formatters["messages"] | undefined;

export function applyLoadedLocale(locale: Locale, display?: Formatters["messages"]) {
  if (!locales.includes(locale)) return;
  asked++;
  activateLocale(locale, false, display);
}

function activateLocale(locale: Locale, remember: boolean, display?: Formatters["messages"]) {
  if (remember) localStorage.setItem(STORAGE_KEY, locale);
  if (current === locale && messageDisplay === display) return;
  if (messageDisplay !== display) {
    messageDisplay = display;
    textsRevision++;
  }
  current = locale;
  show(locale);
  listeners.forEach((listener) => listener());
}

/** Chinese sets a space between its characters and a Latin word or a number next to them, as in "New PDF" written in Chinese. */
const spaced = (text: string) => text.replace(/([\u4e00-\u9fff])([A-Za-z0-9])/g, "$1 $2").replace(/([A-Za-z0-9])([\u4e00-\u9fff])/g, "$1 $2");

/*
 * The organization's published texts for its language (G3.2, GLB-023): the pack version its localization context
 * names, above the release's catalogs. An entry counts only while its source is still the release's English for that
 * message: after an upgrade changes a message, its old translation is passed over and the release's text shows until
 * the pack is brought up to date (GLB-024). Set together with the language, so that one never shows with the other's.
 */
interface OrganizationTexts { locale: Locale; revision: string; entries: ReadonlyMap<string, { source: string; text: string }> }
let organization: OrganizationTexts | undefined;
let textsRevision = 0;
/** Messages of the organization's pack whose source is no longer the release's: kept for the operations view. */
const stale = new Set<string>();

/** The revision of the texts the page shows: the release's, or an organization's pack (`pack:<locale>:<version>:<hash>`). */
export const catalogRevision = () => organization?.revision ?? "bundled";

/** Puts an organization's texts above the release's, or takes them away, and draws again. */
export function setOrganizationTexts(texts: OrganizationTexts | undefined) {
  if (organization?.revision === texts?.revision && organization?.locale === texts?.locale) return;
  organization = texts;
  stale.clear();
  textsRevision++;
  listeners.forEach((listener) => listener());
}

/** The organization's text of a message, when its pack has one written for the release's current source. */
function organizationText(id: string, locale: Locale, english: string | undefined) {
  if (organization?.locale !== locale) return undefined;
  const entry = organization.entries.get(id);
  if (!entry) return undefined;
  if (english === undefined || entry.source !== english) { stale.add(id); return undefined; }
  return entry.text;
}

function lookup(id: string, locale: Locale, english = texts.get(FALLBACK_LANGUAGE)?.get(id)) {
  const own = organizationText(id, locale, english);
  if (own !== undefined) return { text: own, tag: locale };
  for (const tag of chainOf(locale)) {
    const text = texts.get(tag)?.get(id);
    if (text !== undefined) return { text, tag };
  }
  return undefined;
}

function render(tag: Locale, text: string, params?: MessageParams) {
  const out = formatMessage(tag, text, params, messageDisplay);
  return params && tag.startsWith("zh") ? spaced(out) : out;
}

/**
 * A message in `locale`, by id. Anything that is not a message id is returned as it is: a file's name, a person's,
 * or what a server said, which no catalog holds.
 */
export function translate(id: string, locale: Locale = current, params?: MessageParams): string {
  const found = lookup(id, locale);
  return found ? render(found.tag, found.text, params) : id;
}

/** As translate(), with caller-supplied elements in the argument positions chosen by the catalog. */
export function translateParts<T extends object>(id: string, params: Record<string, MessageParams[string] | T>) {
  const found = lookup(id, current);
  if (!found) return [id];
  const parts = formatMessageParts<T>(found.tag, found.text, params, messageDisplay);
  return found.tag.startsWith("zh") ? parts.map(part => typeof part === "string" ? spaced(part) : part) : parts;
}

/**
 * A text whose English source is kept beside its id in code, as a menu entry's label is beside the entry's id.
 * Its translations come from the module's catalogs like any other message.
 */
export function translateText(id: string, english: string, locale: Locale = current, params?: MessageParams): string {
  inline.set(id, english);
  const found = lookup(id, locale, english);
  return found ? render(found.tag, found.text, params) : render(FALLBACK_LANGUAGE, english, params);
}

/** Messages whose English is kept in code, as they have been asked for: menu labels, kinds, templates. */
const inline = new Map<string, string>();
/** English source texts of server-supplied localized messages, kept apart from `inline` for language packs (GLB-024). */
const dynamicEnglish = new Map<string, string>();
/** Dynamic server-supplied texts missing a translation in a non-fallback language. */
const missingDynamic = new Map<Locale, Map<string, string>>();

function recordMissingDynamic(locale: Locale, id: string, english: string) {
  const bucket = missingDynamic.get(locale) ?? new Map<string, string>();
  missingDynamic.set(locale, bucket);
  bucket.set(id, english);
}

/**
 * Picks a localized text from a module-owned translation map along the language's fallback chain, falling back to
 * `english`. When `id` is given, its English source is registered for language-pack validation, an organization's
 * language pack can override it, and a missing translation in the active language is recorded for `missingMessages`
 * (GLB-021, GLB-023, GLB-024).
 */
export function pickLocalized(
  english: string,
  translations?: Readonly<Record<string, string>>,
  locale: Locale = current,
  id?: string,
): string {
  if (id) {
    dynamicEnglish.set(id, english);
    const own = organizationText(id, locale, english);
    if (own !== undefined) {
      missingDynamic.get(locale)?.delete(id);
      return own;
    }
  }
  for (const tag of chainOf(locale)) {
    const text = translations?.[tag];
    if (text !== undefined) {
      if (id) {
        if (tag === locale) missingDynamic.get(locale)?.delete(id);
        else if (locale !== FALLBACK_LANGUAGE) recordMissingDynamic(locale, id, english);
      }
      return text;
    }
  }
  if (id && locale !== FALLBACK_LANGUAGE) recordMissingDynamic(locale, id, english);
  return english;
}

/**
 * Declares messages whose English is kept in code before any of them is shown, such as every entry of an editor's
 * menus, so that `missingMessages` knows them all.
 */
export function declareMessages(messages: Iterable<readonly [string, string]>) {
  for (const [id, english] of messages) inline.set(id, english);
}

/**
 * The messages registered, asked for or declared so far that `locale` has no text of its own for, so that they show
 * in a fallback language (GLB-021). Read by the end-to-end tests and kept for the operations view of G9.
 */
export function missingMessages(locale: Locale = current): { id: string; english: string }[] {
  const own = texts.get(locale);
  const every = new Map([...texts.get(FALLBACK_LANGUAGE) ?? [], ...inline]);
  const fromCatalogs = [...every].filter(([id, english]) => !own?.has(id) && organizationText(id, locale, english) === undefined).map(([id, english]) => ({ id, english }));
  const fromDynamic = [...(missingDynamic.get(locale) ?? [])]
    .filter(([id, english]) => organizationText(id, locale, english) === undefined)
    .map(([id, english]) => ({ id, english }));
  return [...fromCatalogs, ...fromDynamic];
}
/**
 * The English source of every message the page knows: the catalogs of every module registered, and the texts kept in
 * code or supplied by modules that were declared or shown so far. What a language pack is checked and counted against (GLB-024).
 */
export async function englishMessages(): Promise<ReadonlyMap<string, string>> {
  await loadLocale(FALLBACK_LANGUAGE);
  return new Map([...texts.get(FALLBACK_LANGUAGE) ?? [], ...inline, ...dynamicEnglish]);
}

/** The organization's messages passed over because the release changed their source since they were translated. */
export const staleMessages = () => [...stale];
Object.defineProperty(globalThis, "openWorkspaceMessages", { value: { missing: missingMessages, stale: staleMessages, getLocale, catalogRevision }, configurable: true });

export { nounParams };

function subscribeTexts(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useLocale() {
  return useSyncExternalStore(subscribeTexts, getLocale);
}

/**
 * The translate function bound to the current language; the component draws again when the language changes. It is
 * the same function until the language or the texts change, so an effect or a memo that depends on it runs again only
 * then, not at every drawing (an effect that restarted a camera or a video at each drawing did).
 */
export function useT() {
  const locale = useLocale();
  // An organization's texts, or a module's catalog arriving late, can change while the language stays.
  const revision = useSyncExternalStore(subscribeTexts, () => textsRevision);
  // `revision` is not read inside: it stands for the texts translate() reads.
  return useCallback((id: string, params?: MessageParams) => translate(id, locale, params), [locale, revision]);
}
