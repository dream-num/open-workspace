import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { Contact } from "@open-workspace/client-core/ui/icons";

registerMessages("contacts", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });
export const contacts: AppManifest = {
  id: "contacts", name: "Contacts", color: "#1a73e8", icon: Contact,
  description: "Manage your personal contacts and imported address books.",
  Page: lazy(() => import("./Contacts")),
};
