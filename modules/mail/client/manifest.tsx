import type { AppManifest } from "@open-workspace/client-core/apps";
import { PlannedApp } from "@open-workspace/client-core/home";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { Mail } from "@open-workspace/client-core/ui/icons";

registerMessages("mail", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Mail: Email for your organization: conversations, labels and search.
 * Planned: the launcher shows it greyed and its page says what it will do, until its first work package writes
 * the app's page and removes `state`.
 */
export const mail: AppManifest = {
  id: "mail",
  name: "Mail",
  color: "#d93025",
  icon: Mail,
  state: "planned",
  description: "Email for your organization: conversations, labels and search.",
  Page: PlannedApp,
};
