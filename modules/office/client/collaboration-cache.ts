interface CollaborationCache {
  readonly saveTaskMap: ReadonlyMap<string, number>;
  exhaustSavingTask(): Promise<void>;
}

/** The SDK takes a snapshot of its scheduled and active writes at each drain. Changes made while it
 * writes may schedule another one for this user and unit. A blocked browser store must not hang a save. */
export async function flushCollaborationCache(cache: CollaborationCache, key: string, deadline: number): Promise<void> {
  const timedOut = () => new Error("The browser did not finish saving this document's collaboration state in time.");
  while (cache.saveTaskMap.has(key)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timedOut();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        cache.exhaustSavingTask(),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(timedOut()), remaining); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
