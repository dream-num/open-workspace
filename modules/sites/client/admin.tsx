import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("sites", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/** Admin › Apps › Sites: the organization's company home (S4). Its capabilities decide who may use it. */
export const sitesPages: AdminPage[] = [
  { id: "sites.home", section: "apps", name: "Sites", messages: "sites", order: 40, Page: lazy(() => import("./AdminSites")) },
];
