import { CHAT_PLATFORMS } from "@open-workspace/server-core/chat-platforms";
import type { ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { googleChatConnector, googleChatPlatform, googleChatSupport } from "./index.ts";
import { googleChatSpaces } from "./conversations.ts";
import { googleChatInstallation } from "./receive.ts";

export const googleChat: ServerModule = {
  manifest: { id: "googlechat", version: "0.1.0", platform: 1, requires: [CHAT_PLATFORMS], optional: [SERVER_SKILLS] },
  start(_context, services) {
    services.get(CHAT_PLATFORMS).register({ platform: googleChatPlatform, supports: googleChatSupport, connect: bot => googleChatConnector(bot), installation: googleChatInstallation, conversations: googleChatSpaces });
    // The runbook for setting Google Chat up, for an administrator's agent (X9), as the other connectors add their own.
    services.find(SERVER_SKILLS)?.add("googlechat", new URL("./skills/", import.meta.url));
    return {};
  },
};
