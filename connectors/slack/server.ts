import { CHAT_PLATFORMS } from "@open-workspace/server-core/chat-platforms";
import type { ServerModule } from "@open-workspace/server-core/module";
import { slackConnector, slackSupport } from "./index.ts";
import { slackInstallation } from "./receive.ts";

export const slack: ServerModule = {
  manifest: { id: "slack", version: "0.1.0", platform: 1, requires: [CHAT_PLATFORMS] },
  start(_context, services) {
    services.get(CHAT_PLATFORMS).register({ platform: "slack", supports: slackSupport, connect: slackConnector, installation: slackInstallation });
    return {};
  },
};
