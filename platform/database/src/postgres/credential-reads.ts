import { checkingLiveCredentials } from "@open-workspace/server-core/identity";
import type { Queryable } from "./database.ts";

/** Only concurrent live rechecks on the standalone primary share a statement. A later read always starts fresh. */
export function credentialReads<T>(primary: Queryable, read: (on: Queryable, partition: string, keys: string[]) => Promise<Map<string, T>>) {
  const pending = new Map<string, { keys: Set<string>; rows: Promise<Map<string, T>> }>();
  return async (on: Queryable, partition: string, key: string): Promise<T | undefined> => {
    if (on !== primary || !checkingLiveCredentials.getStore()) return (await read(on, partition, [key])).get(key);
    let batch = pending.get(partition);
    if (!batch) {
      const keys = new Set<string>();
      const rows = Promise.resolve().then(() => {
        pending.delete(partition);
        return read(on, partition, [...keys]);
      });
      batch = { keys, rows };
      pending.set(partition, batch);
    }
    batch.keys.add(key);
    return (await batch.rows).get(key);
  };
}
