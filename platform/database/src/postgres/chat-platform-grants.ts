import type { PlatformGrantRepository } from "@open-workspace/identity-server/chat-platform-grants-repository";
import type { PostgresDatabase } from "./database.ts";

export function postgresPlatformGrants(_database: PostgresDatabase): PlatformGrantRepository {
  return {};
}
