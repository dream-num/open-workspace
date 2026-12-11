import { lazy } from "react";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { Assistant } from "@open-workspace/client-core/ui/icons";

registerMessages("identity", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * "My agents", in the account menu among the person's own settings (AGP-040): their own Workspace Agent and every
 * outside agent or app they connected, with what each may do and what each did. It is this module's, so it is there
 * without Copilot and without a model. The page loads when it opens.
 */
export const myAgents: AppManifest = {
  id: "agents", service: "identity", name: "My agents", messages: "identity", color: "#1a73e8", icon: Assistant, Mark: AgentEntryMark, account: () => true,
  Page: lazy(() => import("./AgentsPage")),
};
