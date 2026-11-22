import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { recordingSettings } from "./settings.ts";

export const recording: ServerModule = {
  manifest: {
    id: "recording", version: "0.0.0", platform: PLATFORM_API, state: "planned",
    configuration: recordingSettings,
  },
  start() {
    throw new Error("recording is planned and not built yet.");
  },
};
