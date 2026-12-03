import { CHAT_PLATFORMS } from "@open-workspace/server-core/chat-platforms";
import type { ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { teamsConnector, teamsSupport } from "./index.ts";
import { teamsChannels } from "./channel.ts";
import { teamsInstallation } from "./receive.ts";

export const teams: ServerModule = {
  manifest: { id: "teams", version: "0.1.0", platform: 1, requires: [CHAT_PLATFORMS], optional: [SERVER_SKILLS] },
  start(_context, services) {
    services.get(CHAT_PLATFORMS).register({ platform: "teams", supports: teamsSupport, connect: teamsConnector, installation: teamsInstallation, conversations: teamsChannels });
    // The runbook for setting Teams up, for an administrator's agent (X9), as the other connectors add their own.
    services.find(SERVER_SKILLS)?.add("teams", new URL("./skills/", import.meta.url));
    return {};
  },
};
