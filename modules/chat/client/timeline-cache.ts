import type { ConversationView } from "@open-workspace/chat-contracts";
import type { Page } from "./api";
import { currentTimelineScope, TIMELINE_KEYS } from "./timeline-session.ts";

// One navigation page on disk, a handful of recent conversations in memory.
// Only the tab holds the keys. A stored page alone cannot restore a conversation.
const STORE = "timelines";
const LIMIT = 50;
const MAX_PAGE_BYTES = 256 * 1024;
const LIFETIME = 24 * 60 * 60 * 1000;
interface Sealed { iv: Uint8Array<ArrayBuffer>; bytes: ArrayBuffer; saved: number }
interface Cached { page: Page; saved: number }
type TimelineView = Pick<ConversationView, "id" | "kind" | "encrypted" | "historyEnabled" | "timelineRevision" | "people">;

function fresh(saved: number, now: number) {
  return saved <= now && saved > now - LIFETIME;
}

/** The service controls the entire window, including removals, order and the history floor. */
export function mergeTimeline(id: string, previous: Page | undefined, answer: Page): Page | undefined {
  if (!answer.reuse) return answer;
  if (!answer.windowToken) return;
  const messages: Page["messages"] = [];
  let next = 0;
  for (const slot of answer.reuse) {
    if (!Number.isInteger(slot) || slot < -2) return;
    const entry = slot < 0 ? answer.messages[next++] : previous?.messages[slot];
    if (!entry || entry.conversation !== id || entry.position < answer.firstPosition || entry.position <= (messages.at(-1)?.position ?? -1)) return;
    messages.push(entry);
  }
  if (next !== answer.messages.length) return;
  return { ...answer, messages };
}

async function access<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("open-workspace-chat", 2);
    request.onupgradeneeded = () => {
      // Version one had no byte ceiling. Only disposable timeline snapshots live in this store.
      if (request.result.objectStoreNames.contains(STORE)) request.transaction!.objectStore(STORE).clear();
      else request.result.createObjectStore(STORE).createIndex("saved", "saved");
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      request.onsuccess = () => request.result.close();
      reject();
    };
    request.onsuccess = () => resolve(request.result);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      const request = run(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

export function clearTimelines(scope: string) {
  void access("readwrite", store => store.delete(IDBKeyRange.bound([scope], [scope, []]))).catch(() => {});
}

// Scan keys only. Enforce the shared limit in the write transaction, including across tabs.
function trim(store: IDBObjectStore, now: number) {
  const index = store.index("saved");
  const expired = index.getAllKeys(IDBKeyRange.upperBound(now - LIFETIME));
  expired.onsuccess = () => {
    for (const key of expired.result) store.delete(key);
  };
  const retained = index.getAllKeys(IDBKeyRange.lowerBound(now - LIFETIME, true));
  retained.onsuccess = () => {
    for (const key of retained.result.slice(0, -LIMIT)) store.delete(key);
  };
  return retained;
}

export function timelineCache(scope: string, now = Date.now) {
  const prefix = TIMELINE_KEYS + scope;
  const memory = new Map<string, Cached>();
  const keys = new Map<string, { key: string; plain: boolean; saved: number }>();
  try {
    for (const [id, key] of JSON.parse(sessionStorage.getItem(prefix) ?? "[]").slice(-LIMIT)) {
      if (typeof id === "string" && typeof key?.key === "string" && fresh(key.saved, now())) keys.set(id, key);
    }
  } catch { /* storage off */ }

  function remember(id: string, entry: Cached) {
    memory.delete(id);
    memory.set(id, entry);
    if (memory.size > 5) memory.delete(memory.keys().next().value!);
  }

  function persistKeys() {
    if (!currentTimelineScope(scope)) return;
    try {
      if (keys.size) sessionStorage.setItem(prefix, JSON.stringify([...keys]));
      else sessionStorage.removeItem(prefix);
    } catch { /* storage off */ }
  }

  function forget(id: string) {
    if (!memory.delete(id) && !keys.has(id)) return;
    if (keys.delete(id)) persistKeys();
    void access("readwrite", store => store.delete([scope, id])).catch(() => {});
  }

  function reconcile(retained: IDBValidKey[]) {
    const ids = new Set<string>();
    for (const key of retained.slice(-LIMIT)) {
      if (Array.isArray(key) && key[0] === scope && typeof key[1] === "string") ids.add(key[1]);
    }
    for (const id of keys.keys()) if (!ids.has(id)) keys.delete(id);
    persistKeys();
  }

  async function save(id: string, page: Page) {
    const data = new TextEncoder().encode(JSON.stringify(page));
    // AES-GCM appends a 128-bit tag. Large pages still render normally.
    if (data.byteLength + 16 > MAX_PAGE_BYTES) return forget(id);
    const saved = now();
    const entry = { page, saved };
    remember(id, entry);
    const current = () => currentTimelineScope(scope) && memory.get(id) === entry;
    try {
      const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const bytes = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, data);
      const { k } = await crypto.subtle.exportKey("jwk", key);
      if (!k || !current()) return;
      const retained = await access("readwrite", store => {
        if (current()) store.put({ bytes, iv, saved }, [scope, id]);
        return trim(store, now());
      });
      if (!current()) return;
      keys.delete(id);
      keys.set(id, { key: k, plain: Boolean(entry.page.timelineRevision), saved });
      reconcile(retained);
    } catch { /* WebCrypto or IndexedDB unavailable: keep the memory entry. */ }
  }

  async function restore(id: string, k: string) {
    const sealed = await access("readonly", store => store.get([scope, id])) as Sealed | undefined;
    if (!sealed || !fresh(sealed.saved, now()) || sealed.bytes.byteLength > MAX_PAGE_BYTES) return;
    const key = await crypto.subtle.importKey("jwk", { kty: "oct", k }, "AES-GCM", false, ["decrypt"]);
    const bytes = await crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.iv }, key, sealed.bytes);
    return JSON.parse(new TextDecoder().decode(bytes)) as Page;
  }

  return {
    forget,
    prune() {
      void access("readwrite", store => trim(store, now())).then(reconcile).catch(() => {});
    },
    changed(id: string) {
      // Keep the individual versions for a diff, but skip the whole-page check on the next open.
      const entry = memory.get(id);
      if (entry?.page.timelineRevision) entry.page = { ...entry.page, timelineRevision: undefined };
      const saved = keys.get(id);
      if (saved?.plain) {
        saved.plain = false;
        persistKeys();
      }
    },
    clear() {
      memory.clear();
      keys.clear();
      persistKeys();
      clearTimelines(scope);
    },
    lookup(id: string) {
      if (!currentTimelineScope(scope)) return;
      const entry = memory.get(id);
      const page = entry?.page;
      const key = keys.get(id);
      if (!page && !key) return;
      const saved = entry?.saved ?? key!.saved;
      if (!fresh(saved, now())) return forget(id);
      // Run the disk read alongside authorization. Blocked storage must never hold up a network read.
      const pending = page ? Promise.resolve(page) : Promise.race([
        restore(id, key!.key).catch(() => undefined),
        new Promise<undefined>(resolve => setTimeout(resolve, 80)),
      ]);
      return {
        pending,
        checkTimeline: page ? Boolean(page.timelineRevision) : Boolean(key?.plain),
        async restore(view: TimelineView) {
          if (view.id !== id || !view.timelineRevision || view.encrypted || !view.historyEnabled || view.kind === "ephemeral") return;
          const found = await pending;
          if (!found || !currentTimelineScope(scope) || !fresh(saved, now()) || view.timelineRevision !== found.timelineRevision ||
              (page ? memory.get(id)?.page !== page : keys.get(id) !== key || !key?.plain)) return;
          const people = new Map(view.people.map(person => [person.id, person]));
          if (found.messages.some(message => message.conversation !== id || !people.has(message.sender.id))) return;
          remember(id, entry ?? { page: found, saved });
          return { ...found, messages: found.messages.map(message => ({
            ...message, sender: { kind: "person" as const, ...people.get(message.sender.id)! },
          })) };
        },
      };
    },
    keep(view: TimelineView, page: Page) {
      if (!currentTimelineScope(scope)) return;
      if (view.encrypted || view.kind === "ephemeral" || !view.historyEnabled || !page.windowToken) {
        forget(view.id);
        return;
      }
      // Compact indices refer only to retained rows. Never persist a transient row or a resolved attachment.
      const messages = page.messages.filter((_, i) => page.reuse?.[i] !== -2);
      if (!messages.length || messages.length > LIMIT || messages.some(message => message.sender.kind !== "person" ||
          message.expiresAt !== undefined || message.conversation !== view.id || message.files.length || message.links?.length)) return forget(view.id);
      page = { ...page, messages, reuse: undefined };
      const previous = memory.get(view.id);
      if (previous && previous.page.windowToken === page.windowToken && previous.page.timelineRevision === page.timelineRevision &&
          fresh(previous.saved, now())) {
        remember(view.id, previous);
        return;
      }
      void save(view.id, page);
    },
  };
}
