import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("calendar", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/*
 * The calendar's page in Admin, under Apps: the organization's business calendars (G4, GLB-016, GLB-033), which its
 * administrators keep and everyone's working-day deadlines are worked out on.
 */
export const calendarPages: AdminPage[] = [
  { id: "calendar.business", section: "apps", name: "Business calendars", messages: "calendar", order: 40, Page: lazy(() => import("./Business")) },
];
