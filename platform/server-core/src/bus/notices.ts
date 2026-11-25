import { randomUUID } from "node:crypto";
import { busChannels, type Bus } from "./bus.ts";

/*
 * Notices that something cached changed (N3; docs/design/cluster.md, section 5, rule 5). A machine that keeps a copy
 * of a setting or a permission drops it when any machine says it changed. A notice is a hint: one that is lost only
 * delays an update until the copy runs out, so every cache also keeps its copies for a short time only, and drops all
 * of them when the bus comes back after being down, since notices were lost meanwhile.
 *
 * The machine that made the change hears its own notice at once, before the bus carries it to the others, so that
 * whoever reads next on the same machine reads what was just saved.
 */

/** The topics of the platform. A module's own topic starts with its id. */
export const noticeTopics = {
  /** A setting changed: the key is `settingNotice`'s. */
  settings: "workspace.settings",
  /** Who may do what changed: the key is the organization's id, or `*` for every one. */
  permissions: "workspace.permissions",
  /**
   * The cluster's roster changed (N2): a machine joined, drained, left or was removed, or a process began or stopped
   * serving people's requests. The key is the machine's id. Whoever reads the roster reads it again.
   */
  roster: "workspace.cluster",
} as const;

/** What a handler is told: the key that changed, or `undefined` for everything under the topic. */
export type NoticeHandler = (key: string | undefined) => void;

export interface Notices {
  /** Tells every machine that what `topic` caches under `key` changed: this one at once, the others through the bus. */
  notify(topic: string, key: string): void;
  /** Calls `handler` for each notice of `topic`, and with `undefined` when notices may have been lost. Answers the function that stops it. */
  on(topic: string, handler: NoticeHandler): () => void;
  /** Whether notices from other machines arrive now. While they do not, a cache keeps nothing. */
  reliable(): boolean;
  close(): void;
}

interface Message { from: string; topic: string; key: string }

export function createNotices(bus: Bus, options: { node?: string; log?(error: unknown): void } = {}): Notices {
  const node = options.node ?? randomUUID();
  const handlers = new Map<string, Set<NoticeHandler>>();
  const tell = (topic: string, key: string | undefined) => {
    for (const handler of [...handlers.get(topic) ?? []]) {
      try { handler(key); } catch (error) { options.log?.(error); }
    }
  };
  const tellAll = () => { for (const topic of handlers.keys()) tell(topic, undefined); };
  const stopReading = bus.subscribe(busChannels.notices, (text) => {
    let message: Message;
    try { message = JSON.parse(text) as Message; } catch { return; }
    if (message.from === node || typeof message.topic !== "string" || typeof message.key !== "string") return;
    tell(message.topic, message.key);
  });
  const stopResuming = bus.onResume(tellAll);
  return {
    notify(topic, key) {
      tell(topic, key);
      if (bus.shared) void bus.publish(busChannels.notices, JSON.stringify({ from: node, topic, key } satisfies Message)).catch((error: unknown) => options.log?.(error));
    },
    on(topic, handler) {
      const set = handlers.get(topic) ?? handlers.set(topic, new Set()).get(topic)!;
      set.add(handler);
      return () => { set.delete(handler); };
    },
    reliable: () => !bus.shared || bus.state() === "up",
    close() {
      stopReading();
      stopResuming();
      handlers.clear();
    },
  };
}

/** The key of a settings notice: the setting, and the organization it changed for, or none for the deployment. */
export const settingNotice = (key: string, organization?: string) => `${key}\n${organization ?? ""}`;
/** A settings notice's key read back. */
export function readSettingNotice(text: string): { key: string; organization?: string } {
  const at = text.indexOf("\n");
  if (at < 0) return { key: text };
  const organization = text.slice(at + 1);
  return { key: text.slice(0, at), ...(organization ? { organization } : {}) };
}

export interface Cache<T> {
  get(key: string): Promise<T>;
  /** Drops the copy of `key`, or every copy. */
  drop(key?: string): void;
  size(): number;
  /** Stops listening to notices. */
  close(): void;
}

/**
 * Copies of what `load` reads, each kept for `ttlMs` at most and dropped by a notice of `topic` whose key `keysOf`
 * maps to it. A read under way when a notice comes is answered but not kept, so a copy never outlives a change it may
 * have missed; with notices unreliable, nothing is kept at all.
 */
export function createCache<T>(options: {
  notices: Notices;
  topic: string;
  ttlMs: number;
  load(key: string): Promise<T>;
  /** The cached keys a notice's key drops; by default the same key, and every key for `undefined`. */
  keysOf?(noticeKey: string): string[] | "all";
  maxEntries?: number;
  now?: () => number;
}): Cache<T> {
  const now = options.now ?? Date.now;
  const maxEntries = options.maxEntries ?? 10_000;
  // A read is kept from when it begins, so a notice that comes while it is under way drops it too.
  const entries = new Map<string, { value: Promise<T>; at: number }>();

  function drop(key?: string) {
    if (key === undefined) entries.clear();
    else entries.delete(key);
  }

  const stop = options.notices.on(options.topic, (noticeKey) => {
    if (noticeKey === undefined) return drop();
    const keys = options.keysOf ? options.keysOf(noticeKey) : [noticeKey];
    if (keys === "all") return drop();
    for (const key of keys) drop(key);
  });

  return {
    async get(key) {
      // Notices that cannot arrive may be missing: no copy is trusted, and none is kept.
      if (!options.notices.reliable()) {
        entries.clear();
        return options.load(key);
      }
      const at = now();
      const kept = entries.get(key);
      if (kept && at - kept.at < options.ttlMs) return kept.value;
      const value = options.load(key);
      entries.set(key, { value, at });
      if (entries.size > maxEntries) entries.delete(entries.keys().next().value!);
      // What failed is read again next time.
      value.catch(() => { if (entries.get(key)?.value === value) entries.delete(key); });
      return value;
    },
    drop,
    size: () => entries.size,
    close: stop,
  };
}
