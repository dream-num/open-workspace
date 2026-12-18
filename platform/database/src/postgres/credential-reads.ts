import { checkingLiveCredentials } from "@open-workspace/server-core/identity";
import type { Queryable } from "./database.ts";

type Lookup<T> = (on: Queryable, partition: string, keys: string[]) => Promise<Map<string, T>>;

export const primaryBatchLimit = 128;

// Count only outstanding primary batches, never their callers or their data.
// An idle pool can dispatch immediately after poll. When many queries overlap,
// let independent poll callbacks join before taking another connection.
const pressure = new WeakMap<Queryable, { outstanding: number }>();
const busyBatches = 8;

export function credentialReads<T>(primary: Queryable, read: Lookup<T>) {
  const collect = primaryBatch(primary, read);
  // An independent Live role can supply two whole pages at once. Keep its
  // sweep, delivery and ordinary callers in separate collection windows.
  const refresh = primaryBatch(primary, read, undefined, 2 * primaryBatchLimit);
  const deliver = primaryBatch(primary, read, undefined, 2 * primaryBatchLimit);
  return async (on: Queryable, partition: string, key: string) => {
    const lane = checkingLiveCredentials.getStore();
    const lookup = lane === "refresh" ? refresh : lane === "delivery" ? deliver : collect;
    return (await lookup(on, partition, key)).get(key);
  };
}

/** Join concurrent primary calls only until the statement starts. No later
 * caller may receive a result from before a revocation or configuration edit.
 * A transaction and a replica always use their own connection and snapshot. */
export function primaryBatch<K, T>(primary: Queryable, run: (on: Queryable, partition: string, keys: K[]) => Promise<T>,
  weight: (key: K) => number = () => 1, limit = primaryBatchLimit) {
  type Batch = { keys: Set<K>; rows: Promise<T>; size: number; flush?: () => void };
  const pending = new Map<string, Batch>();
  const reading = new Map<string, number>();
  const pool = pressure.get(primary) ?? { outstanding: 0 };
  pressure.set(primary, pool);
  return async (on: Queryable, partition: string, key: K): Promise<T> => {
    const live = checkingLiveCredentials.getStore();
    if (on !== primary) return run(on, partition, [key]);
    // A weighted config read must not inherit the background caller's
    // pool just because that caller opened the collection window first.
    const window = (live === "audience" ? "a" : live === "delivery" ? "d" : live === "refresh" ? "r" : "o") + partition;
    let batch = pending.get(window);
    if (batch?.keys.has(key)) return batch.rows;
    // A page is one snapshot. Bound the combined work without splitting a
    // caller's page across two statements or attaching to a started query.
    const size = weight(key);
    if (batch && batch.size + size > limit) batch = undefined;
    if (!batch) {
      const keys = new Set<K>();
      // Full batches leave early. A transaction never joins this window.
      let flush: (() => void) | undefined;
      // A single-page sweep starts together. On dedicated shards, readers
      // completing separate session and membership lookups arrive across
      // poll callbacks even on an idle connection. Collect the short tail.
      const dedicated = live === "refresh" || live === "delivery" || live === "audience";
      const quiet = pool.outstanding < busyBatches && !primary.congested?.();
      const ready = live === true && quiet ? Promise.resolve() : new Promise<void>(resolve => {
        // A remote primary may already be reading this partition while the
        // rest of the pool is idle. Group the next wave, never reuse that read.
        if (!dedicated && quiet && !reading.has(window)) {
          setImmediate(resolve);
          return;
        }
        const timer = setTimeout(resolve, 3);
        flush = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      pool.outstanding++;
      const rows = ready.then(async () => {
        if (pending.get(window)?.keys === keys) pending.delete(window);
        reading.set(window, (reading.get(window) ?? 0) + 1);
        try {
          return await run(on, partition, [...keys]);
        } finally {
          const left = reading.get(window)! - 1;
          if (left) reading.set(window, left);
          else reading.delete(window);
          pool.outstanding--;
        }
      });
      batch = { keys, rows, size: 0, flush };
      pending.set(window, batch);
    }
    batch.keys.add(key);
    batch.size += size;
    if (batch.size >= limit) {
      pending.delete(window);
      batch.flush?.();
    }
    return batch.rows;
  };
}
