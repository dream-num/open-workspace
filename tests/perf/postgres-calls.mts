import pg from "pg";

/** One counter per benchmark process. Count calls at the driver boundary,
 * including transaction control, without recording SQL, values or results. */
export function countPostgresCalls(timed = false) {
  let calls = 0, completed = 0, elapsed = 0;
  const query = pg.Client.prototype.query;
  pg.Client.prototype.query = new Proxy(query, {
    apply(target, client, args) {
      calls++;
      if (!timed) return Reflect.apply(target, client, args);
      // The pool uses callbacks, while a checked-out client can return a
      // promise. Include transport and event-loop time for either interface.
      const start = performance.now();
      const finish = () => {
        completed++;
        elapsed += performance.now() - start;
      };
      const callback = args.at(-1);
      if (typeof callback === "function") {
        args[args.length - 1] = function(this: unknown, ...values: unknown[]) {
          finish();
          return Reflect.apply(callback, this, values);
        };
      }
      const result = Reflect.apply(target, client, args);
      if (typeof callback !== "function" && result?.then) void result.then(finish, finish);
      return result;
    },
  });
  return {
    read: () => calls,
    timing: () => ({ completed, elapsed }),
    restore: () => { pg.Client.prototype.query = query; },
  };
}
