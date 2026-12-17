import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { adminPrivilegeIds as ids } from "@open-workspace/core/admin-privileges";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("sites", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/*
 * Admin › Apps › Sites (S4, SITE-12): the organization's company home, the Site its administrators designate, with its
 * name, logo, colors, navigation, audience and publishers. It is the module's own settings page, so the console draws
 * Sites' settings under it: whether people land on the company home, whether programs publish, a draft's limits.
 */
export const sitesPages: AdminPage[] = [
  { id: "sites.settings", section: "apps", name: "Sites", messages: "sites", order: 45, privileges: { organization: [ids.sitesHomeManage] }, Page: lazy(() => import("./AdminSites")) },
];
