import type { RestoreRepository } from "@open-workspace/server-core/operations/restore";
import { invalidations, pauseSubscriptions, restoreOf, restoreValues, type OperationsStore, type RestoreRow } from "../schema/operations.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresRestores(database: PostgresDatabase): RestoreRepository {
  return repositoryOf<RestoreRepository>(database, {
    async latest(on) {
      const row = (await on.query<RestoreRow>("SELECT * FROM operations_restores ORDER BY restored_at DESC, id DESC LIMIT 1")).rows[0];
      return row && restoreOf(row);
    },
    async put(on, report) {
      await on.query("INSERT INTO operations_restores (id, state, restored_at, report) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO UPDATE SET state=excluded.state, restored_at=excluded.restored_at, report=excluded.report",
        [...restoreValues(report)]);
    },
    async release(on, id, by, at) {
      const row = (await on.query<RestoreRow>("SELECT * FROM operations_restores WHERE id=$1", [id])).rows[0];
      if (!row) return undefined;
      if (row.state !== "held") return restoreOf(row);
      const released = { ...restoreOf(row), state: "released" as const, releasedBy: by, releasedAt: at };
      await on.query("UPDATE operations_restores SET state='released', report=$1 WHERE id=$2 AND state='held'", [JSON.stringify(released), id]);
      return restoreOf((await on.query<RestoreRow>("SELECT * FROM operations_restores WHERE id=$1", [id])).rows[0]!);
    },
  }, { lock: "operations" });
}

export function postgresOperations(database: PostgresDatabase): OperationsStore {
  return {
    restores: postgresRestores(database),
    async invalidate(now) {
      const client = await database.pool.connect();
      try {
        await client.query("BEGIN");
        const counts: Record<string, number> = {};
        for (const [name, statement] of invalidations) {
          counts[name] = (await client.query(statement.replace("{now}", "$1"), statement.includes("{now}") ? [now] : [])).rowCount ?? 0;
        }
        await client.query("COMMIT");
        return counts;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    async pauseSubscriptions(now) {
      return (await database.pool.query(pauseSubscriptions.replace("{now}", "$1"), [now])).rowCount ?? 0;
    },
  };
}
