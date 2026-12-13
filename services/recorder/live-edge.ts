/**
 * One private program per edge instance. The caller checks viewer access before each read.
 * The origin announces completed sequences out of band. Concurrent cache misses share one fetch.
 */
export function createLiveEdge(fetchPart: (name: string) => Promise<Buffer | undefined>) {
  const cache = new Map<string, Promise<Buffer | undefined>>();
  let first = 0, end = 0, closed = false;
  function available(name: string) {
    if (closed || first === end) return false;
    if (name === "index.m3u8" || name === "init.mp4") return true;
    if (!/^(0|[1-9][0-9]*)\.m4s$/.test(name)) return false;
    const sequence = Number(name.slice(0, -4));
    return sequence >= first && sequence < end;
  }
  function close() {
    closed = true;
    cache.clear();
  }
  return {
    close,
    update(range: { first: number; end: number } | undefined) {
      if (!range) return close();
      if (closed || range.end <= end) return;
      first = range.first;
      end = range.end;
      cache.delete("index.m3u8");
      for (const name of cache.keys()) if (!available(name)) cache.delete(name);
    },
    async read(name: string) {
      while (available(name)) {
        let pending = cache.get(name);
        if (!pending) {
          pending = fetchPart(name);
          cache.set(name, pending);
        }
        let part;
        try { part = await pending; }
        finally {
          // An old fetch must never evict a new playlist or retain a transient failure.
          if (!part && cache.get(name) === pending) cache.delete(name);
        }
        if (!available(name) || !part) return;
        if (cache.get(name) === pending) return part;
      }
    },
  };
}
