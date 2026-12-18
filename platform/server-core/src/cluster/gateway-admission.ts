import { channel } from "node:diagnostics_channel";

const refused = channel("open-workspace.gateway.admission");

// Each API reports the window it can currently serve. Share one waiting
// budget across the roster, but keep each request on its selected owner.
// A slow owner must not hold up a read or a different owner's work.
export function gatewayAdmission(now = () => performance.now()) {
  type Owner = { window: number; active: number; routes: Map<string, number>; queued: Map<string, number>; served: Map<string, number[]>; extra: number };
  type Waiter = { owner: Owner; route: string; admit(ok: boolean): void };
  const owners = new Map<string, Owner>();
  const waiting = new Set<Waiter>();
  let capacity = 0;
  let buffered = 0;
  let extra = 0;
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
    return (served = false) => {
      if (!held) return;
      held = false;
      owner.active--;
      decrement(owner.routes, route);
      if (served) {
        const recent = owner.served.get(route) ?? [];
        recent.push(now());
        if (recent.length > owner.window * 2) recent.splice(0, recent.length - owner.window * 2);
        owner.served.set(route, recent);
      }
      drain();
      if (!owner.routes.has(route)) owner.served.delete(route);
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
      if (owner) {
        if (window < owner.window) owner.served.clear();
        // Overflow belongs to the current depth, not the turn that
        // happened to join at the back. A resize changes every lane.
        extra -= owner.extra;
        owner.extra = 0;
        for (const depth of owner.queued.values()) owner.extra += Math.max(0, depth - window);
        extra += owner.extra;
        owner.window = window;
      } else owners.set(key, { window, active: 0, routes: new Map(), queued: new Map(), served: new Map(), extra: 0 });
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
      // Only expand a busy lane if it actually finished that much work
      // inside the retry interval. Extra turns are separate from the space
      // reserved for unrelated routes. The active limit never increases.
      const queued = owner.queued.get(route) ?? 0;
      const reject = (reason: string) => {
        if (refused.hasSubscribers) refused.publish({ reason, route, queued, window: owner.window, extra: owner.extra });
        return false as const;
      };
      if (buffered + bytes > 8 * 1024 * 1024) return reject("bytes");
      const extended = queued >= owner.window;
      if (extended) {
        const recent = owner.served.get(route);
        if (owner.extra >= owner.window) return reject("overflow");
        if (!recent || recent.length <= queued) return reject("throughput");
        if (now() - recent[recent.length - queued - 1] >= 1000) return reject("stale");
        owner.extra++;
        extra++;
      } else if (waiting.size - extra >= capacity * 2) return reject("reserve");
      return new Promise<false | ((served?: boolean) => void)>(resolve => {
        const cancel = () => waiter.admit(false);
        const waiter: Waiter = {
          owner, route,
          admit(ok) {
            if (!waiting.delete(waiter)) return;
            const depth = owner.queued.get(route)!;
            decrement(owner.queued, route);
            if (depth > owner.window) {
              owner.extra--;
              extra--;
            }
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
        const timer = setTimeout(() => {
          reject("deadline");
          cancel();
        }, 1000);
        timer.unref();
      });
    },
  };
}
