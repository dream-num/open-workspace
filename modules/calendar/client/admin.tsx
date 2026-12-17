import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { adminPrivilegeIds as ids } from "@open-workspace/core/admin-privileges";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("calendar", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

export const calendarPages: AdminPage[] = [
  { id: "calendar.settings", section: "apps", name: "Calendar", messages: "calendar", order: 31, privileges: { organization: [ids.calendarProvidersManage] }, Page: lazy(() => import("./AdminCalendarProviders")) },
  { id: "calendar.resources", section: "apps", name: "Calendar resources", messages: "calendar", order: 32, privileges: { organization: [ids.calendarResourcesManage] }, Page: lazy(() => import("./AdminResources")) },
];
