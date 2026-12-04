import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("identity", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/*
 * The identity module's pages in the Admin console, where Google's console has them: Security › Session control,
 * Security › API controls › App access control, and Apps › Web and mobile apps for the tools people sign in to with their workspace account (K8);
 * and Connections › Chat platforms, which Google's console has no place for.
 * The capabilities behind them (modules/identity/server/apps.ts, openid.ts) decide what the caller may do.
 */
export const identityPages: AdminPage[] = [
  // Security › Session control, for Google's "Google session control" and "Google Cloud session control" (BP18).
  { id: "identity.sessions", section: "security", name: "Session control", messages: "identity", order: 25, Page: lazy(() => import("./SessionControl")) },
  { id: "security.apps", section: "security", name: "App access control", messages: "identity", order: 30, Page: lazy(() => import("./Apps")) },
  // Apps › Web and mobile apps, where Google's console keeps the custom apps people sign in to with their account (K8).
  { id: "apps.web", section: "apps", name: "Web and mobile apps", messages: "identity", order: 20, Page: lazy(() => import("./SignInApps")) },
  // Admin › Connections › Chat platforms (decision 0071; the owner gave Connections a section of its own on 2026-11-28):
  // the apps installed on chat platforms and the targets, beside automation's Outside services and agents.
  { id: "identity.platforms", section: "connections", name: "Chat platforms", messages: "identity", order: 10, Page: lazy(() => import("./ChatPlatforms")) },
];
