import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";

/**
 * The console's own contributed pages (platform/client-core/src/admin.ts). They load when opened.
 */
export const reportPages: AdminPage[] = [
  { id: "console.audit", section: "reporting", name: "Audit and investigation", messages: "admin", order: 10, Page: lazy(() => import("./reports").then((module) => ({ default: module.Audit }))) },
  { id: "console.tasks", section: "reporting", name: "Tasks", messages: "admin", order: 15, Page: lazy(() => import("./reports").then((module) => ({ default: module.Tasks }))) },
  { id: "console.developers", section: "security", name: "Developer tools", messages: "admin", order: 40, Page: lazy(() => import("./developer")) },
  // The region module's pages (G9). The first takes the place the console kept for it and stands above the module's
  // settings, which are the residency policy; the second is the deployment's administrators'.
  { id: "region.settings", section: "account", name: "Data regions", messages: "admin", order: 40, Page: lazy(() => import("./regions")) },
  // The RTC module's page (R8), which has no client side either: how calls are set up, above its settings.
  { id: "rtc.settings", section: "apps", name: "Calls", messages: "admin", order: 34, Page: lazy(() => import("./calls")) },
  // The cluster's machines and join tokens (N2), the deployment's administrators' alone.
  { id: "console.cluster", section: "account", name: "Cluster", messages: "admin", order: 45, deployment: true, Page: lazy(() => import("./cluster")) },
  { id: "region.operations", section: "reporting", name: "Operations", messages: "admin", order: 30, deployment: true, Page: lazy(() => import("./operations")) },
];
