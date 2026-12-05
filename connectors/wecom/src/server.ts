import { CHAT_PLATFORMS } from "@open-workspace/server-core/chat-platforms";
import type { ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { wecomConnector, wecomInstallation, wecomSupport } from "./index.ts";

export const wecom: ServerModule = {
  manifest: { id: "wecom", version: "0.1.0", platform: 1, requires: [CHAT_PLATFORMS], optional: [SERVER_SKILLS] },
  start(_context, services) {
    services.get(CHAT_PLATFORMS).register({
      platform: "wecom",
      supports: wecomSupport,
      connect: bot => wecomConnector(bot),
      installation: wecomInstallation,
    });
    // The runbook for setting WeCom up, for an administrator's agent (X9).
    services.find(SERVER_SKILLS)?.add("wecom", new URL("../skills/", import.meta.url));
    return {};
  },
};
