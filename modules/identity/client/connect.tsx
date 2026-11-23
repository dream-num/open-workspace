import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { Sparkles } from "@open-workspace/client-core/ui/icons";

registerMessages("identity", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * "Connect an AI assistant", in the account menu among the person's own settings (AGF-016): the address to give an
 * assistant, the scopes it asks for, the command line, and the apps that have access. The page loads when it opens.
 */
export const connectAssistant: AppManifest = {
  id: "connect", service: "identity", name: "Connect an AI assistant", messages: "identity", color: "#1a73e8", icon: Sparkles, account: () => true,
  Page: lazy(() => import("./ConnectAssistant")),
};
