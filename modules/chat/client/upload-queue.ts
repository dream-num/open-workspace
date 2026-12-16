import type { WorkspaceFile } from "@open-workspace/client-core/model";

/*
 * Bounded concurrency runner and state helpers for the Chat composer's multi-file upload queue (CHAT-042, CHAT-151).
 * Keeps at most MAX_CONCURRENT_UPLOADS uploads (and their thumbnail generation) in flight at once so dropping many
 * files stays responsive, and allows cancelling queued items or retrying failed ones without disturbing typed text.
 */

export const MAX_CONCURRENT_UPLOADS = 2;

export type UploadState = "uploading" | "ready" | "failed";

export interface QueuedAttachment {
  /** Stable local identifier for queue tracking, retry, and removal before a Drive id exists. */
  key: string;
  /** Drive file id once uploaded or picked from Drive. */
  id?: string;
  name: string;
  state: UploadState;
  /** Original File kept in memory so Retry re-uploads the exact file without re-picking. */
  file?: File;
  /** Drive picks can be native documents with no extension, or uploads with a known media type. */
  drive?: WorkspaceFile;
  /** Optional local thumbnail data URL generated during upload. */
  preview?: string;
  /** Localized or server error text when state === "failed". */
  error?: string;
  /** Made by the composer's capture button (CHAT-173): a screen recording keeps a way to copy its link. */
  captured?: "screenshot" | "recording";
}

export function canSendAttachments(items: readonly QueuedAttachment[]): boolean {
  return !items.some((item) => item.state === "uploading" || item.state === "failed");
}

export function readyAttachmentIds(items: readonly QueuedAttachment[]): string[] {
  return items.flatMap((item) => (item.state === "ready" && item.id ? [item.id] : []));
}

interface PendingTask {
  key: string;
  run: () => Promise<void>;
}

export interface UploadRunner {
  enqueue(key: string, run: () => Promise<void>): void;
  cancel(key: string): void;
  isCancelled(key: string): boolean;
  dispose(): void;
  inFlight(): number;
  queued(): number;
}

export function createUploadRunner(concurrency = MAX_CONCURRENT_UPLOADS): UploadRunner {
  const limit = Math.max(1, concurrency);
  let active = 0;
  let disposed = false;
  const pending: PendingTask[] = [];
  const cancelled = new Set<string>();

  function pump() {
    while (!disposed && active < limit && pending.length > 0) {
      const next = pending.shift()!;
      if (cancelled.has(next.key)) continue;
      active += 1;
      void next.run().catch(() => {}).finally(() => {
        active -= 1;
        pump();
      });
    }
  }

  return {
    enqueue(key, run) {
      if (disposed) return;
      cancelled.delete(key);
      pending.push({ key, run });
      pump();
    },
    cancel(key) {
      cancelled.add(key);
      for (let index = pending.length - 1; index >= 0; index -= 1) {
        if (pending[index].key === key) pending.splice(index, 1);
      }
    },
    isCancelled(key) {
      return disposed || cancelled.has(key);
    },
    dispose() {
      disposed = true;
      pending.length = 0;
      cancelled.clear();
    },
    inFlight: () => active,
    queued: () => pending.length,
  };
}
