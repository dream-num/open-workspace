import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("mail", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/*
 * Admin › Apps › Mail (MAIL-010), where Google's Admin console keeps Gmail's settings: one page, with a tab for each
 * part. Its id is not the generated settings page's, which lists the deployment's mail settings beside it.
 */
export const mailPages: AdminPage[] = [
  { id: "mail.admin", section: "apps", name: "Mail", messages: "mail", order: 40, Page: lazy(() => import("./MailAdmin")) },
];
