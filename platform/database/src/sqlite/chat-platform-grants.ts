import type { PlatformGrantRepository } from "@open-workspace/identity-server/chat-platform-grants-repository";
import type { SqliteDatabase } from "./database.ts";

export function sqlitePlatformGrants(_database: SqliteDatabase): PlatformGrantRepository {
  return {};
}
