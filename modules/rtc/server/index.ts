import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { rtcSettings } from "./settings.ts";

export const rtc: ServerModule = {
  manifest: {
    id: "rtc", version: "0.0.0", platform: PLATFORM_API, state: "planned",
    configuration: rtcSettings,
  },
  start() {
    throw new Error("rtc is planned and not built yet.");
  },
};
