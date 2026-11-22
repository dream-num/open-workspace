import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";

/**
 * The console's own contributed pages (platform/client-core/src/admin.ts). They load when opened.
 */
export const reportPages: AdminPage[] = [
  { id: "console.audit", section: "reporting", name: "Audit and investigation", messages: "admin", order: 10, Page: lazy(() => import("./reports").then((module) => ({ default: module.Audit }))) },
  { id: "console.tasks", section: "reporting", name: "Tasks", messages: "admin", order: 15, Page: lazy(() => import("./reports").then((module) => ({ default: module.Tasks }))) },
  { id: "console.developers", section: "security", name: "Developer tools", messages: "admin", order: 40, Page: lazy(() => import("./developer")) },
];
