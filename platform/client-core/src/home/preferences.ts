import { useSyncExternalStore } from "react";

/** Small per-browser preferences of the home pages, such as the list layout and whether templates are shown. */
const listeners = new Set<() => void>();
const storageKey = (key: string) => `open-workspace:${key}`;

export const readPreference = (key: string) => localStorage.getItem(storageKey(key));

export function writePreference(key: string, value: string | null) {
  if (value === null) localStorage.removeItem(storageKey(key));
  else localStorage.setItem(storageKey(key), value);
  listeners.forEach((listener) => listener());
}

export function usePreference(key: string) {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, () => readPreference(key));
}
