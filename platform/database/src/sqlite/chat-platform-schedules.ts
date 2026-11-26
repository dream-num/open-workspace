import type { PlatformScheduleRepository } from "@open-workspace/identity-server/chat-platform-schedules-repository";
import { scheduleOf, scheduleStatements, type ScheduleRow } from "../chat-platform-schedules.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqlitePlatformSchedules(database: SqliteDatabase): PlatformScheduleRepository {
  const sql = scheduleStatements(() => "?");
  const add = database.prepare(sql.add), list = database.prepare(sql.list), get = database.prepare(sql.get);
  const advance = database.prepare(sql.advance), remove = database.prepare(sql.remove);
  return repositoryOf<PlatformScheduleRepository>(database, {
    add: (org, row, next) => add.run(row.id, row.conversation, JSON.stringify(row.schedule), next, org, row.installationId, row.serviceAccount).changes === 1,
    list: (org, installation) => (list.all(org, installation) as ScheduleRow[]).map(scheduleOf),
    get(org, installation, id) {
      const row = get.get(org, installation, id) as ScheduleRow | undefined;
      return row && scheduleOf(row);
    },
    advance: (org, installation, id, at, next) => advance.run(next, org, installation, id, at).changes === 1,
    remove: (org, installation, id) => remove.run(org, installation, id).changes === 1,
  });
}
