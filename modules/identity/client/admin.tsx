import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("identity", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/*
 * The identity module's page in the Admin console, where Google's console has it: Security › API controls › App
 * access control. The capabilities behind it (modules/identity/server/apps.ts) decide what the caller may do.
 */
export const identityPages: AdminPage[] = [
  { id: "security.apps", section: "security", name: "App access control", messages: "identity", order: 30, Page: lazy(() => import("./Apps")) },
];
