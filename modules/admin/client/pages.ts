import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";

/**
 * The console's own reports (reports.tsx), as pages a module contributes (platform/client-core/src/admin.ts): they
 * take the places the console keeps for them, and load when opened.
 */
export const reportPages: AdminPage[] = [
  { id: "console.audit", section: "reporting", name: "Audit and investigation", messages: "admin", order: 10, Page: lazy(() => import("./reports").then((module) => ({ default: module.Audit }))) },
  { id: "console.tasks", section: "reporting", name: "Tasks", messages: "admin", order: 15, Page: lazy(() => import("./reports").then((module) => ({ default: module.Tasks }))) },
  // What programs and agents can use, after Google's API controls and its developer consoles (X5, AGF-010).
  { id: "console.developer", section: "apps", name: "Developers", messages: "admin", order: 5, Page: lazy(() => import("./developer")) },
];
