import { useSyncExternalStore } from "react";

/*
 * Per-browser offline availability preference for individual workspace files.
 *
 * On a workspace server, files default to online-only (matching Google Docs and Sheets) until the person
 * explicitly turns "Available offline" on for a file. Protected files are never recorded in browser storage
 * or enabled for offline caching (EAT-09).
 */

const STORAGE_KEY = "open-workspace:offline-files";
const listeners = new Set<() => void>();

let cachedRaw: string | null | undefined;
let cachedSet: ReadonlySet<string> = new Set();

function readRaw(): string | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function parseIds(raw: string | null): ReadonlySet<string> {
  if (!raw) return new Set();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((entry): entry is string => typeof entry === "string" && entry.length > 0));
  } catch {
    return new Set();
  }
}

/** Current set of file IDs explicitly marked available offline in this browser. Referentially stable when unchanged. */
export function offlineFileIds(): ReadonlySet<string> {
  const raw = readRaw();
  if (raw === cachedRaw) return cachedSet;
  cachedRaw = raw;
  cachedSet = parseIds(raw);
  return cachedSet;
}

function writeIds(next: ReadonlySet<string>): void {
  const serialized = next.size ? JSON.stringify([...next]) : null;
  try {
    if (typeof localStorage !== "undefined") {
      if (serialized === null) localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, serialized);
    }
  } catch {
    // Restricted storage: keep the in-memory set for this visit.
  }
  cachedRaw = serialized;
  cachedSet = new Set(next);
  for (const listener of listeners) listener();
}

export function isFileOffline(id: string, isProtected?: boolean): boolean {
  if (!id || isProtected) return false;
  return offlineFileIds().has(id);
}

/**
 * Sets whether `id` is marked available offline in this browser.
 * Protected files are always refused and never written to browser storage.
 */
export function setFileOffline(id: string, enabled: boolean, isProtected?: boolean): boolean {
  if (!id) return false;
  const current = offlineFileIds();
  if (isProtected) {
    if (current.has(id)) {
      const next = new Set(current);
      next.delete(id);
      writeIds(next);
    }
    return false;
  }
  const has = current.has(id);
  if (enabled === has) return enabled;
  const next = new Set(current);
  if (enabled) next.add(id);
  else next.delete(id);
  writeIds(next);
  return enabled;
}

export function toggleFileOffline(id: string, isProtected?: boolean): boolean {
  return setFileOffline(id, !isFileOffline(id, isProtected), isProtected);
}

export function clearFileOffline(id: string): void {
  const current = offlineFileIds();
  if (!current.has(id)) return;
  const next = new Set(current);
  next.delete(id);
  writeIds(next);
}

export function useOfflineFiles(): ReadonlySet<string> {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      const onStorage = (event: StorageEvent) => {
        if (event.key === null || event.key === STORAGE_KEY) listener();
      };
      if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
      return () => {
        listeners.delete(listener);
        if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
      };
    },
    offlineFileIds,
  );
}
