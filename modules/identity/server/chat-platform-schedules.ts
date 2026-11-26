import type { EventDefinition } from "@open-workspace/core/event";
import type { RunningModule, ServerContext, Services } from "@open-workspace/server-core/module";
import { SERVICE_ACCOUNTS } from "@open-workspace/server-core/service-accounts";
import { PLATFORM_SCHEDULE_REPOSITORY } from "./chat-platform-schedules-repository.ts";

export const platformScheduleServices = [SERVICE_ACCOUNTS, PLATFORM_SCHEDULE_REPOSITORY];
// C declares the schedule events in the Identity manifest when the capabilities can emit them.
export const registeredPlatformScheduleEvents: EventDefinition[] = [];
export function registerPlatformSchedules(_context: ServerContext, _services: Services, _running: RunningModule) {}
