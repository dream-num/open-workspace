import type { PlatformScheduleRepository } from "@open-workspace/identity-server/chat-platform-schedules-repository";
import { scheduleOf, scheduleStatements, type ScheduleRow } from "../chat-platform-schedules.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresPlatformSchedules(database: PostgresDatabase): PlatformScheduleRepository {
  const sql = scheduleStatements(index => "$" + index);
  return repositoryOf<PlatformScheduleRepository>(database, {
    async add(on, org, row, next) {
      return (await on.query(sql.add, [row.id, row.conversation, JSON.stringify(row.schedule), next, org, row.installationId, row.serviceAccount])).rowCount === 1;
    },
    async list(on, org, installation) {
      return (await on.query<ScheduleRow>(sql.list, [org, installation])).rows.map(scheduleOf);
    },
    async get(on, org, installation, id) {
      const [row] = (await on.query<ScheduleRow>(sql.get, [org, installation, id])).rows;
      return row && scheduleOf(row);
    },
    async advance(on, org, installation, id, at, next) {
      return (await on.query(sql.advance, [next, org, installation, id, at])).rowCount === 1;
    },
    async remove(on, org, installation, id) {
      return (await on.query(sql.remove, [org, installation, id])).rowCount === 1;
    },
  }, { lock: "chat_platform_schedules" });
}
