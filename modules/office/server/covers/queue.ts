import { WorkspaceError } from "@open-workspace/core/errors";
import type { CoverSource } from "@open-workspace/server-core/documents";
import type { RenderedCover } from "./client.ts";
import type { CoverStore, StoredCover } from "./store.ts";

/*
 * Scene-based debounce queue and single-flight cover coordinator (DS2):
 *  - New file / upload / Agent-created file / first save with no cover yet: 0ms (immediate background render).
 *  - Continuous editing (`files.file.saved` while a cover already exists): debounced by `debounceMs`
 *    (default 30s from `WORKSPACE_COVERS_DEBOUNCE_SECONDS`), coalesced per `(workspace, fileId)`, with a
 *    `maxWaitMs` cap (default 5 min) so long uninterrupted editing sessions still refresh periodically.
 *  - On-demand `GET /workspace-api/files/:id/cover`: serves cached bytes from `CoverStore` in O(1) when the
 *    revision matches; otherwise cancels any pending timer, deduplicates concurrent requests for the same
 *    `(workspace, fileId, revision)` via single-flight `inFlight`, renders once, and persists the result.
 */

export type CoverScene = "immediate" | "save";

export interface CoverQueueOptions {
  store: CoverStore;
  loadSource(workspace: string, fileId: string): Promise<CoverSource | undefined>;
  renderSource(source: CoverSource, workspace: string): Promise<RenderedCover>;
  /** Debounce delay in ms for subsequent saves after a cover already exists (default 30_000). */
  debounceMs?: number;
  /** Maximum delay in ms before refreshing during uninterrupted continuous edits (default 300_000). */
  maxWaitMs?: number;
  /** Maximum concurrent background renders (default 2). */
  concurrency?: number;
  /** Optional clock for deterministic unit tests. */
  now?: () => number;
  /** Optional logger for background failures (never throws into event listeners). */
  log?: (message: string) => void;
}

interface PendingDebounce {
  timer: ReturnType<typeof setTimeout>;
  firstAt: number;
}

export interface CoverQueue {
  /** Serves a cached cover for `source.revision` or renders and persists it once (single-flight). */
  getOrRender(workspace: string, fileId: string, source: CoverSource): Promise<StoredCover>;
  /** Schedules a background render using scene-based debounce (`"immediate"` = 0ms; `"save"` = 0ms if no cover yet, else debounced). */
  schedule(workspace: string, fileId: string, scene: CoverScene): void;
  /** Cancels any pending render and deletes the persisted cover for `(workspace, fileId)`. */
  remove(workspace: string, fileId: string): Promise<void>;
  /** Bumps local epoch and cancels local timers/queued work without mutating shared storage (used on api nodes when worker purges). */
  invalidate(workspace: string, fileId: string): void;
  /** Stops all pending timers during graceful shutdown. */
  close(): void;
}

const DEFAULT_DEBOUNCE_MS = 30_000;
const DEFAULT_MAX_WAIT_MS = 300_000;

export function createCoverQueue(options: CoverQueueOptions): CoverQueue {
  const { store, loadSource, renderSource } = options;
  const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
  const maxWaitMs = Math.max(debounceMs, options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS);
  const concurrency = Math.max(1, options.concurrency ?? 2);
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});

  const timers = new Map<string, PendingDebounce>();
  const inFlight = new Map<string, Promise<StoredCover>>();
  const epochs = new Map<string, number>();
  const bgQueue: { key: string; workspace: string; fileId: string }[] = [];
  const bgQueuedKeys = new Set<string>();
  // Grid requests and worker jobs share the renderer's two slots. Cache hits bypass admission.
  const waiting: (() => void)[] = [];
  let rendering = 0;
  let bgActive = 0;
  let closed = false;

  const fileKey = (workspace: string, fileId: string) => `${workspace}\0${fileId}`;
  const revKey = (workspace: string, fileId: string, revision: number) => `${workspace}\0${fileId}\0${revision}`;
  const epochOf = (key: string) => epochs.get(key) ?? 0;

  function cancelTimer(key: string) {
    const entry = timers.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    timers.delete(key);
  }

  async function renderWhenReady(source: CoverSource, workspace: string) {
    if (rendering < concurrency) rendering++;
    else {
      if (waiting.length >= 32) throw new WorkspaceError("rate_limited", "The cover queue is full.", { retryAfter: 2 });
      await new Promise<void>(resolve => waiting.push(resolve));
    }
    try {
      if (closed) throw new WorkspaceError("unavailable", "The cover service is stopping.");
      return await renderSource(source, workspace);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else rendering--;
    }
  }

  async function renderAndStore(workspace: string, fileId: string, source: CoverSource, followSave = true): Promise<StoredCover> {
    const cached = await store.read(workspace, fileId, source.revision, source.kind);
    if (cached) return cached;

    const fKey = fileKey(workspace, fileId);
    const rKey = revKey(workspace, fileId, source.revision);
    const existing = inFlight.get(rKey);
    if (existing) return existing;

    const startEpoch = epochOf(fKey);
    const work = (async (): Promise<StoredCover> => {
      let rendered: RenderedCover;
      try {
        rendered = await renderWhenReady(source, workspace);
      } catch (error) {
        // Keep an older layout readable during a renderer outage, but only for the same live form.
        if (source.kind === "form" && error instanceof WorkspaceError && (error.code === "not_configured" || error.code === "unavailable")) {
          const legacy = await store.read(workspace, fileId, source.revision);
          if (legacy && epochOf(fKey) === startEpoch) {
            const current = await loadSource(workspace, fileId);
            if (current?.revision === source.revision && !current.inTrash && !current.protected) return legacy;
          }
        }
        throw error;
      }
      // If `remove()` / `invalidate()` was called locally while Chromium was rendering, never persist.
      if (epochOf(fKey) !== startEpoch) {
        await store.remove(workspace, fileId).catch(() => undefined);
        return { ...rendered, revision: source.revision };
      }
      // Re-verify live Drive/protection state right before writing so folder-level EN2 protection, label
      // restrictions, or cross-node deletions that landed mid-render can never resurrect a forbidden cover.
      const current = await loadSource(workspace, fileId).catch(() => undefined);
      if (!current || current.inTrash || current.protected) {
        await store.remove(workspace, fileId).catch(() => undefined);
        throw new WorkspaceError(current?.protected ? "forbidden" : "not_found", current?.protected ? "This file is protected." : "File not found.");
      }
      // A person or an agent can finish a write while Chromium draws the previous revision.
      // Join the new draw once. Further edits are coalesced by the ordinary save queue.
      if (current.revision > source.revision && (current.snapshot || current.blobKey)) {
        if (followSave) return renderAndStore(workspace, fileId, current, false);
        throw new WorkspaceError("unavailable", "The file was updated while drawing its cover. Retry with the newest revision.");
      }
      await store.write(workspace, fileId, source.revision, rendered, source.kind);
      return { ...rendered, revision: source.revision };
    })();
    inFlight.set(rKey, work);
    try {
      return await work;
    } finally {
      inFlight.delete(rKey);
    }
  }

  function enqueueBackground(workspace: string, fileId: string) {
    if (closed) return;
    const key = fileKey(workspace, fileId);
    if (bgQueuedKeys.has(key)) return;
    bgQueuedKeys.add(key);
    bgQueue.push({ key, workspace, fileId });
    drainBackground();
  }

  function drainBackground() {
    while (!closed && bgActive < concurrency && bgQueue.length > 0) {
      const next = bgQueue.shift()!;
      bgQueuedKeys.delete(next.key);
      bgActive++;
      void (async () => {
        try {
          const source = await loadSource(next.workspace, next.fileId);
          if (!source || source.inTrash || source.protected) return;
          if (source.kind !== "site" && source.kind !== "form" && !source.snapshot && !source.blobKey) return;
          await renderAndStore(next.workspace, next.fileId, source);
        } catch (error) {
          // Background pre-rendering is best-effort: outages or unrenderable files never crash the server.
          log(`cover background render skipped for ${next.fileId}: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          bgActive--;
          drainBackground();
        }
      })();
    }
  }

  function armTimer(workspace: string, fileId: string, delayMs: number) {
    if (closed) return;
    const key = fileKey(workspace, fileId);
    const existing = timers.get(key);
    const currentNow = now();
    const firstAt = existing?.firstAt ?? currentNow;
    if (existing) clearTimeout(existing.timer);
    const boundedDelay = delayMs <= 0 ? 0 : Math.min(delayMs, Math.max(0, maxWaitMs - (currentNow - firstAt)));
    if (boundedDelay <= 0) {
      timers.delete(key);
      enqueueBackground(workspace, fileId);
      return;
    }
    const timer = setTimeout(() => {
      timers.delete(key);
      enqueueBackground(workspace, fileId);
    }, boundedDelay);
    timer.unref?.();
    timers.set(key, { timer, firstAt });
  }

  return {
    async getOrRender(workspace, fileId, source) {
      const cached = await store.read(workspace, fileId, source.revision, source.kind);
      if (cached) return cached;
      cancelTimer(fileKey(workspace, fileId));
      return renderAndStore(workspace, fileId, source);
    },
    schedule(workspace, fileId, scene) {
      if (closed) return;
      if (scene === "immediate" || debounceMs === 0) {
        armTimer(workspace, fileId, 0);
        return;
      }
      // First-ever cover for a file renders immediately; subsequent edits debounce by `debounceMs`.
      void store.has(workspace, fileId).then((exists) => {
        if (closed) return;
        armTimer(workspace, fileId, exists ? debounceMs : 0);
      }).catch(() => {
        if (!closed) armTimer(workspace, fileId, debounceMs);
      });
    },
    invalidate(workspace, fileId) {
      const key = fileKey(workspace, fileId);
      epochs.set(key, epochOf(key) + 1);
      cancelTimer(key);
      if (bgQueuedKeys.delete(key)) {
        for (let i = bgQueue.length - 1; i >= 0; i--) {
          if (bgQueue[i]!.key === key) bgQueue.splice(i, 1);
        }
      }
    },
    async remove(workspace, fileId) {
      const key = fileKey(workspace, fileId);
      epochs.set(key, epochOf(key) + 1);
      cancelTimer(key);
      if (bgQueuedKeys.delete(key)) {
        for (let i = bgQueue.length - 1; i >= 0; i--) {
          if (bgQueue[i]!.key === key) bgQueue.splice(i, 1);
        }
      }
      await store.remove(workspace, fileId);
    },
    close() {
      closed = true;
      for (const entry of timers.values()) clearTimeout(entry.timer);
      timers.clear();
      bgQueue.length = 0;
      bgQueuedKeys.clear();
    },
  };
}
