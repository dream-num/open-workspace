import { token } from "@open-workspace/server-core/module";

export interface PlatformScheduleRepository {}
export const PLATFORM_SCHEDULE_REPOSITORY = token<PlatformScheduleRepository>("identity.platform-schedules-repository", "scheduled work for chat installations");
