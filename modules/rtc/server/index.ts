import { JOIN_GRANT_USES, RTC_PERMISSIONS } from "@open-workspace/server-core/call-permissions";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { createRtcPermissions } from "./permissions.ts";
import { rtcSettings } from "./settings.ts";

export const rtc: ServerModule = {
  manifest: { id: "rtc", version: "0.1.0", platform: PLATFORM_API, configuration: rtcSettings,
    requires: [CONFIGURATION, JOIN_GRANT_USES], provides: [RTC_PERMISSIONS] },
  start(_context, services) {
    services.provide(RTC_PERMISSIONS, createRtcPermissions(services.get(CONFIGURATION), services.get(JOIN_GRANT_USES)));
    return {};
  },
};
