import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { Link } from "@open-workspace/client-core/ui/icons";

registerMessages("flows", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Settings › Connections (X8; AGF-028): in the account menu among the person's own settings, the outside services
 * offered to them, connecting with their own account, and the MCP servers of their own where the organization allows.
 * The page loads when it opens.
 */
export const connectionsSettings: AppManifest = {
  id: "connections", service: "automation", name: "Connections", messages: "flows", color: "#1a73e8", icon: Link, account: () => true,
  Page: lazy(() => import("./Connections")),
  connectionManager: lazy(() => import("./Connections").then(module => ({ default: module.ConnectionManager }))),
};
