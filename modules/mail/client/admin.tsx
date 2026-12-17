import { lazy } from "react";
import { mailPolicySettingKeys } from "@open-workspace/mail-contracts";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { adminPrivilegeIds as ids } from "@open-workspace/core/admin-privileges";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("mail", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/*
 * Admin › Apps › Mail (MAIL-010): how the organization's mail server stands, the ways to set one up, its domains and
 * the connection test. It is the module's own settings page, so the console draws Mail's settings under it: the mode,
 * the instance's address, its administrator and secret.
 */
export const mailPages: AdminPage[] = [
  { id: "mail.settings", section: "apps", name: "Mail", messages: "mail", order: 30, privileges: { organization: [ids.mailPolicyManage] },
    managedSettings: mailPolicySettingKeys, Page: lazy(() => import("./AdminMail")) },
];
