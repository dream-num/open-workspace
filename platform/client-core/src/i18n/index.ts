import { useSyncExternalStore } from "react";

export const locales = ["en-US", "zh-CN"] as const;
export type Locale = (typeof locales)[number];
export const localeNames: Record<Locale, string> = { "en-US": "English", "zh-CN": "简体中文" };

const STORAGE_KEY = "open-workspace:locale";
// The English source text is the message key. Other languages map it to a translation and
// fall back to the source text, so a new string works before it is translated.
// A dictionary is fetched when its language is first used, so the first script stays small for everyone else.
const messages: Record<Locale, Record<string, string>> = { "en-US": {}, "zh-CN": {} };
const loaders: Partial<Record<Locale, () => Promise<{ default: Record<string, string> }>>> = { "zh-CN": () => import("./zh-CN") };
const loaded = new Set<Locale>(["en-US"]);

/** Fetches the dictionary of a language. The app waits for the current one before it first draws. */
export async function loadLocale(locale: Locale = current) {
  if (loaded.has(locale)) return;
  messages[locale] = (await loaders[locale]!()).default;
  loaded.add(locale);
}
const listeners = new Set<() => void>();

function initialLocale(): Locale {
  const saved = localStorage.getItem(STORAGE_KEY);
  if (locales.includes(saved as Locale)) return saved as Locale;
  return navigator.language.toLowerCase().startsWith("zh") ? "zh-CN" : "en-US";
}

let current = initialLocale();
document.documentElement.lang = current;

export const getLocale = () => current;

export function setLocale(locale: Locale) {
  if (locale === current) return;
  // The page switches once the dictionary is here; without it the text would flash in English first.
  void loadLocale(locale).catch(() => {}).then(() => {
    current = locale;
    localStorage.setItem(STORAGE_KEY, locale);
    document.documentElement.lang = locale;
    listeners.forEach((listener) => listener());
  });
}

export function translate(text: string, locale: Locale = current) {
  return messages[locale][text] ?? text;
}

export function useLocale() {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, getLocale);
}

/** The translate function bound to the current locale; the component re-renders when the locale changes. */
export function useT() {
  const locale = useLocale();
  return (text: string) => translate(text, locale);
}
