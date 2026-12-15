// Each API reports the window it can currently serve. Share one waiting
// budget across the roster, but keep each request on its selected owner.
// A slow owner must not hold up a read or a different owner's work.
export function gatewayAdmission() {
  type Owner = { window: number; active: number; routes: Map<string, number>; queued: Map<string, number> };
  type Waiter = { owner: Owner; route: string; admit(ok: boolean): void };
  const owners = new Map<string, Owner>();
  const waiting = new Set<Waiter>();
  let capacity = 0;
  let buffered = 0;
  function decrement(counts: Map<string, number>, route: string) {
    const remaining = counts.get(route)! - 1;
    if (remaining) counts.set(route, remaining);
    else counts.delete(route);
  }
  function available(owner: Owner, route: string) {
    // One write can trigger both a read and a read mark. Leave a fourth
    // window for unrelated capabilities. The API owns the checkout limit.
    return owner.active < owner.window * 4 && (owner.routes.get(route) ?? 0) < owner.window;
  }
  function drain() {
    for (const item of waiting) {
      if (available(item.owner, item.route)) item.admit(true);
    }
  }
  function take(owner: Owner, route: string) {
    owner.active++;
    owner.routes.set(route, (owner.routes.get(route) ?? 0) + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      owner.active--;
      decrement(owner.routes, route);
      drain();
    };
  }
  return {
    observed: (key: string) => owners.has(key),
    pressure(key: string, route: string) {
      const owner = owners.get(key);
      if (!owner) return 0;
      // Compare utilization, not counts. Work sent over a slower link
      // occupies a slot for longer even with equally sized pools.
      return Math.max(owner.active / 4, owner.routes.get(route) ?? 0) / owner.window;
    },
    observe(key: string, window: number) {
      if (!Number.isSafeInteger(window) || window < 1) return;
      const owner = owners.get(key);
      if (owner?.window === window) return;
      capacity += window - (owner?.window ?? 0);
      if (owner) owner.window = window;
      else owners.set(key, { window, active: 0, routes: new Map(), queued: new Map() });
      drain();
    },
    retain(known: ReadonlySet<string>) {
      for (const [key, owner] of owners) {
        if (known.has(key)) continue;
        owners.delete(key);
        capacity -= owner.window;
        for (const item of waiting) if (item.owner === owner) item.admit(false);
      }
    },
    async acquire(key: string, route: string, bytes: number, connection: NodeJS.EventEmitter) {
      const owner = owners.get(key);
      // Older APIs and SQLite have no advertised window.
      if (!owner) return;
      if (available(owner, route)) return take(owner, route);
      // One saturated write route can fill only half the waiting budget.
      const queued = owner.queued.get(route) ?? 0;
      if (queued >= owner.window || waiting.size >= capacity * 2 || buffered + bytes > 8 * 1024 * 1024) return false;
      return new Promise<false | (() => void)>(resolve => {
        const cancel = () => waiter.admit(false);
        const waiter: Waiter = {
          owner, route,
          admit(ok) {
            if (!waiting.delete(waiter)) return;
            decrement(owner.queued, route);
            clearTimeout(timer);
            connection.off("close", cancel);
            buffered -= bytes;
            resolve(ok && take(owner, route));
          },
        };
        buffered += bytes;
        owner.queued.set(route, queued + 1);
        waiting.add(waiter);
        connection.once("close", cancel);
        // Do not hold a burst longer than the retry delay advertised by the API.
        const timer = setTimeout(cancel, 1000);
        timer.unref();
      });
    },
  };
}
