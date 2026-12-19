import { CHAT_PLATFORMS } from "@open-workspace/server-core/chat-platforms";
import type { ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { slackConnector, slackSupport } from "./index.ts";
import { slackInstallation } from "./receive.ts";
import { slackSocket } from "./socket.ts";
import { slackConversations } from "./conversations.ts";

export const slack: ServerModule = {
  manifest: { id: "slack", version: "0.1.0", platform: 1, requires: [CHAT_PLATFORMS], optional: [SERVER_SKILLS] },
  start(_context, services) {
    services.get(CHAT_PLATFORMS).register({ platform: "slack", supports: slackSupport, connect: slackConnector, installation: slackInstallation, conversations: slackConversations,
      socket: { connect: bot => slackConnector(bot, true), keep: slackSocket } });
    // The runbook for setting Slack up, for an administrator's agent (X9). A connector for another platform adds its own the same way.
    services.find(SERVER_SKILLS)?.add("slack", new URL("./skills/", import.meta.url));
    return {};
  },
};
