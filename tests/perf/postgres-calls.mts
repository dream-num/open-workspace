import pg from "pg";

/** Fixed names only. Attribute a compound statement once, even if it touches
 * several tables. Never send SQL text, identifiers or parameters to the driver. */
export function queryGroup(query: unknown) {
  const sql = typeof query === "string" ? query
    : query && typeof query === "object" && "text" in query && typeof query.text === "string" ? query.text : "";
  if (/^\s*(?:BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(sql)) return "transaction";
  if (/^\s*SELECT\s+pg_(?:try_)?advisory/i.test(sql)) return "locks";
  const match = /\b(chat_|knowledge_|automation_|config_|workspace_feature_suites\b|audit_log\b|tasks\b|outbox\b|memberships\b|sessions\b|rtc_|meet_)/i.exec(sql);
  return match ? match[1].toLowerCase().replace(/_$/, "") : "other";
}

export type QueryGroups = Record<string, number>;
export function queryDifference(before: QueryGroups, after: QueryGroups): QueryGroups {
  return Object.fromEntries(Object.entries(after).map(([group, count]) => [group, count - (before[group] ?? 0)]));
}

/** One counter per benchmark process. Count calls at the driver boundary,
 * including transaction control, without recording SQL, values or results. */
export function countPostgresCalls(timed = false, group = false) {
  const groups: QueryGroups = {};
  let calls = 0, completed = 0, elapsed = 0;
  const query = pg.Client.prototype.query;
  pg.Client.prototype.query = new Proxy(query, {
    apply(target, client, args) {
      calls++;
      if (group) {
        const key = queryGroup(args[0]);
        groups[key] = (groups[key] ?? 0) + 1;
      }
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
    groups: () => ({ ...groups }),
    timing: () => ({ completed, elapsed }),
    restore: () => { pg.Client.prototype.query = query; },
  };
}
