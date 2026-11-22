import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

export const minutes: ServerModule = {
  manifest: { id: "minutes", version: "0.0.0", platform: PLATFORM_API, state: "planned" },
  start() {
    throw new Error("minutes is planned and not built yet (R7).");
  },
};
