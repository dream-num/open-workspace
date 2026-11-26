import type { PlatformScheduleRepository } from "@open-workspace/identity-server/chat-platform-schedules-repository";
import type { PostgresDatabase } from "./database.ts";

export function postgresPlatformSchedules(_database: PostgresDatabase): PlatformScheduleRepository {
  return {};
}
