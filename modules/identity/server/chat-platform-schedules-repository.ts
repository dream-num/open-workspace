import type { PlatformSchedule } from "@open-workspace/core/chat-platform-schedules";
import type { Instant } from "@open-workspace/core/localization";
import { token } from "@open-workspace/server-core/module";

export interface PlatformScheduleRepository {
  atomically<T>(change: (store: PlatformScheduleRepository) => Promise<T>): Promise<T>;
  /** Both the installation and the active service account must belong to this workspace. */
  add(workspace: string, schedule: PlatformSchedule, next: Instant): Promise<boolean>;
  list(workspace: string, installation: string): Promise<PlatformSchedule[]>;
  get(workspace: string, installation: string, id: string): Promise<PlatformSchedule | undefined>;
  advance(workspace: string, installation: string, id: string, occurrence: Instant, next: Instant): Promise<boolean>;
  remove(workspace: string, installation: string, id: string): Promise<boolean>;
}
export const PLATFORM_SCHEDULE_REPOSITORY = token<PlatformScheduleRepository>("identity.platform-schedules-repository", "scheduled work for chat installations");
