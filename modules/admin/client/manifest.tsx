import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { ShieldCheck } from "@open-workspace/client-core/ui/icons";

registerMessages("admin", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Admin: the settings of every module the server has, for those who administer the workspace. The launcher shows
 * it to them alone; the page loads when it is opened.
 */
export const admin: AppManifest = {
  id: "admin",
  name: "Admin",
  color: "#1a73e8",
  icon: ShieldCheck,
  scope: "admin",
  Page: lazy(() => import("./Admin")),
};
