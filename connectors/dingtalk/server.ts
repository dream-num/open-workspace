import { CHAT_PLATFORMS } from "@open-workspace/server-core/chat-platforms";
import type { ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { dingtalkConnector, dingtalkInstallation, dingtalkSupport } from "./index.ts";

export const dingtalk: ServerModule = {
  manifest: { id: "dingtalk", version: "0.1.0", platform: 1, requires: [CHAT_PLATFORMS], optional: [SERVER_SKILLS] },
  start(_context, services) {
    services.get(CHAT_PLATFORMS).register({ platform: "dingtalk", supports: dingtalkSupport, connect: bot => dingtalkConnector(bot), installation: dingtalkInstallation });
    // The runbook for setting DingTalk up, for an administrator's agent (X9).
    services.find(SERVER_SKILLS)?.add("dingtalk", new URL("./skills/", import.meta.url));
    return {};
  },
};
