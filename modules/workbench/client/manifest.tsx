import type { AppManifest } from "@open-workspace/client-core/apps";
import { lazy } from "react";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { LayoutTemplate } from "@open-workspace/client-core/ui/icons";

registerMessages("workbench", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Workbench: See your tasks, approvals, upcoming events and recent work across the workspace.
 */
export const workbench: AppManifest = {
  id: "workbench",
  name: "Workbench",
  color: "#1a73e8",
  icon: LayoutTemplate,
  launcherGroup: "footer",
  startPage: true,
  Page: lazy(() => import("./Workbench")),
};
