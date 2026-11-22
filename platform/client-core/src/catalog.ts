/** Keeps at most one catalog read running and replaces a burst of invalidations with one follow-up read. */
export function catalogRefresh<Catalog>(read: () => Promise<Catalog>, show: (catalog: Catalog) => void, fail: (error: unknown) => void) {
  let active = true;
  let reading = false;
  let pending = false;

  async function drain() {
    reading = true;
    try {
      while (active && pending) {
        pending = false;
        try {
          const catalog = await read();
          if (active && !pending) show(catalog);
        } catch (error) {
          if (active && !pending) fail(error);
        }
      }
    } finally { reading = false; }
  }

  return {
    reload() {
      if (!active) return;
      pending = true;
      if (!reading) void drain();
    },
    stop() { active = false; },
  };
}
