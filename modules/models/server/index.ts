import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

/*
 * Connections to model providers, the models they offer and the uses modules declare, called through one service.
 */
export const models: ServerModule = {
  manifest: { id: "models", version: "0.1.0", platform: PLATFORM_API },
  start() {
    return { status: () => ({ ready: true }) };
  },
};
