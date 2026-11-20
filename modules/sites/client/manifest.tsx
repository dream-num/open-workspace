import type { AppManifest } from "@open-workspace/client-core/apps";
import { PlannedApp } from "@open-workspace/client-core/home";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { AppWindow } from "@open-workspace/client-core/ui/icons";

registerMessages("sites", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Sites: Websites for teams and projects, made without code.
 * Planned: the launcher shows it greyed and its page says what it will do, until its first work package writes
 * the app's page and removes `state`.
 */
export const sites: AppManifest = {
  id: "sites",
  name: "Sites",
  color: "#5e35b1",
  icon: AppWindow,
  state: "planned",
  description: "Websites for teams and projects, made without code.",
  Page: PlannedApp,
};
