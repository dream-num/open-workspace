import { CHAT_PLATFORMS } from "@open-workspace/server-core/chat-platforms";
import type { ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { discordConversations } from "./conversations.ts";
import { discordConnector, discordGateway, discordInstallation, discordSupport } from "./index.ts";

export const discord: ServerModule = {
  manifest: { id: "discord", version: "0.1.0", platform: 1, requires: [CHAT_PLATFORMS], optional: [SERVER_SKILLS] },
  start(_context, services) {
    // Discord delivers over its Gateway, which the workers keep open for each active installation (BRG-061).
    services.get(CHAT_PLATFORMS).register({ platform: "discord", supports: discordSupport, conversations: discordConversations, connect: discordConnector, installation: discordInstallation, keep: discordGateway });
    // The runbook for setting it up, for an administrator's agent (X9), as Slack's and Feishu's connectors add theirs.
    services.find(SERVER_SKILLS)?.add("discord", new URL("./skills/", import.meta.url));
    return {};
  },
};
