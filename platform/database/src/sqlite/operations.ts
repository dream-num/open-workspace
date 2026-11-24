import type { RestoreRepository } from "@open-workspace/server-core/operations/restore";
import { invalidations, pauseSubscriptions, restoreOf, restoreValues, type OperationsStore, type RestoreRow } from "../schema/operations.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteRestores(database: SqliteDatabase): RestoreRepository {
  const latest = () => database.prepare("SELECT * FROM operations_restores ORDER BY restored_at DESC, id DESC LIMIT 1").get() as RestoreRow | undefined;
  return repositoryOf<RestoreRepository>(database, {
    latest() {
      const row = latest();
      return row && restoreOf(row);
    },
    put(report) {
      database.prepare("INSERT INTO operations_restores (id, state, restored_at, report) VALUES (?,?,?,?) ON CONFLICT (id) DO UPDATE SET state=excluded.state, restored_at=excluded.restored_at, report=excluded.report")
        .run(...restoreValues(report));
    },
    release(id, by, at) {
      const row = database.prepare("SELECT * FROM operations_restores WHERE id=?").get(id) as RestoreRow | undefined;
      if (!row) return undefined;
      if (row.state !== "held") return restoreOf(row);
      const released = { ...restoreOf(row), state: "released" as const, releasedBy: by, releasedAt: at };
      database.prepare("UPDATE operations_restores SET state=?, report=? WHERE id=? AND state='held'").run("released", JSON.stringify(released), id);
      return restoreOf(database.prepare("SELECT * FROM operations_restores WHERE id=?").get(id) as RestoreRow);
    },
  });
}

export function sqliteOperations(database: SqliteDatabase): OperationsStore {
  return {
    restores: sqliteRestores(database),
    async invalidate(now) {
      return database.transaction(() => Object.fromEntries(invalidations.map(([name, statement]) => [name, Number(database.prepare(statement.replace("{now}", "?")).run(...(statement.includes("{now}") ? [now] : [])).changes)])))();
    },
    async pauseSubscriptions(now) {
      return Number(database.prepare(pauseSubscriptions.replace("{now}", "?")).run(now).changes);
    },
  };
}
