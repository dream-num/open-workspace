import type { AppManifest } from "@open-workspace/client-core/apps";
import { PlannedApp } from "@open-workspace/client-core/home";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { Contact } from "@open-workspace/client-core/ui/icons";

registerMessages("contacts", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Contacts: The people you work with, and your organization's directory.
 * Planned: the launcher shows it greyed and its page says what it will do, until its first work package writes
 * the app's page and removes `state`.
 */
export const contacts: AppManifest = {
  id: "contacts",
  name: "Contacts",
  color: "#1a73e8",
  icon: Contact,
  state: "planned",
  description: "The people you work with, and your organization's directory.",
  Page: PlannedApp,
};
