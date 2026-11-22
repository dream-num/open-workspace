import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

export const transcription: ServerModule = {
  manifest: { id: "transcription", version: "0.0.0", platform: PLATFORM_API, state: "planned" },
  start() {
    throw new Error("transcription is planned and not built yet (R6).");
  },
};
