import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("identity", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/*
 * The identity module's pages in the Admin console, where Google's console has them: Security › API controls › App
 * access control, and Apps › Web and mobile apps for the tools people sign in to with their workspace account (K8).
 * The capabilities behind them (modules/identity/server/apps.ts, openid.ts) decide what the caller may do.
 */
export const identityPages: AdminPage[] = [
  { id: "security.apps", section: "security", name: "App access control", messages: "identity", order: 30, Page: lazy(() => import("./Apps")) },
  // Apps › Web and mobile apps, where Google's console keeps the custom apps people sign in to with their account (K8).
  { id: "apps.web", section: "apps", name: "Web and mobile apps", messages: "identity", order: 20, Page: lazy(() => import("./SignInApps")) },
  // Admin › Connections › Chat platforms (decision 0071): the console has no Connections section, so the page sits right
  // after Apps › Connections and leads back to it. It holds the apps installed on chat platforms and the targets.
  { id: "identity.platforms", section: "apps", name: "Chat platforms", messages: "identity", order: 41.5, Page: lazy(() => import("./ChatPlatforms")) },
];
