import { MAX_AVAILABILITY_IDS } from "@open-workspace/core/api";
import type { Availability, CatalogEntry } from "@open-workspace/core/capability";

// Keep the existing Chat badge freshness window. Expiration alone never starts a request.
const FRESH_MS = 20_000;
type Entry = Pick<CatalogEntry, "id" | "availability">;

export function createAvailabilityCache(load: (ids: string[]) => Promise<Entry[]>, now = Date.now) {
  const saved = new Map<string, { value?: Availability; until: number }>();
  const pending = new Map<string, Promise<Availability | undefined>>();
  let batch: { ids: string[]; result: Promise<Map<string, Availability>> } | undefined;
  let generation = 0;

  function read(id: string, refresh = false) {
    const hit = saved.get(id);
    if (!refresh && hit && hit.until > now()) return Promise.resolve(hit.value);
    const active = pending.get(id);
    if (active) return active;
    saved.delete(id);

    // Combine checks from controls mounted together, without a polling timer.
    const started = generation;
    if (!batch || batch.ids.length === MAX_AVAILABILITY_IDS) {
      const ids: string[] = [];
      const result = Promise.resolve().then(async () => {
        if (batch?.ids === ids) batch = undefined;
        if (started !== generation) return new Map<string, Availability>();
        const entries = await load(ids);
        return new Map(entries.map(entry => [entry.id, entry.availability]));
      });
      batch = { ids, result };
    }
    batch.ids.push(id);
    const promise = batch.result.then(entries => {
      if (started !== generation) return undefined;
      const value = entries.get(id);
      if (!value || value.state === "ready") saved.set(id, { value, until: now() + FRESH_MS });
      return value;
    }).finally(() => {
      if (pending.get(id) === promise) pending.delete(id);
    });
    pending.set(id, promise);
    return promise;
  }

  function clear() {
    generation++;
    batch = undefined;
    pending.clear();
    saved.clear();
  }
  return { read, clear };
}
