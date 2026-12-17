import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { adminPrivilegeIds as ids } from "@open-workspace/core/admin-privileges";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("contacts", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

export const contactsAdminPages: AdminPage[] = [
  { id: "contacts.external", section: "apps", name: "Contacts", messages: "contacts", order: 65, privileges: { organization: [ids.contactsExternalManage] }, Page: lazy(() => import("./AdminContacts")) },
];
