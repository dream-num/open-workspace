import { CHAT_PLATFORMS } from "@open-workspace/server-core/chat-platforms";
import type { ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { feishuConnector, feishuHosts, feishuSupport, type FeishuPlatform } from "./index.ts";
import { feishuInstallation } from "./receive.ts";
import { feishuSocket } from "./socket.ts";
import { feishuConversations } from "./conversations.ts";

export const feishu: ServerModule = {
  manifest: { id: "feishu", version: "0.1.0", platform: 1, requires: [CHAT_PLATFORMS], optional: [SERVER_SKILLS] },
  start(_context, services) {
    // One connector serves both services. Which one an installation talks to is the platform it was made for.
    for (const platform of Object.keys(feishuHosts) as FeishuPlatform[]) {
      services.get(CHAT_PLATFORMS).register({ platform, supports: feishuSupport, connect: bot => feishuConnector(bot, platform), installation: feishuInstallation, conversations: feishuConversations(platform),
        socket: { connect: bot => feishuConnector(bot, platform, true), keep: feishuSocket(platform) } });
    }
    // The runbook for setting both up, for an administrator's agent (X9), as Slack's connector adds its own.
    services.find(SERVER_SKILLS)?.add("feishu", new URL("./skills/", import.meta.url));
    return {};
  },
};
