import type { PlatformScheduleRepository } from "@open-workspace/identity-server/chat-platform-schedules-repository";
import type { SqliteDatabase } from "./database.ts";

export function sqlitePlatformSchedules(_database: SqliteDatabase): PlatformScheduleRepository {
  return {};
}
