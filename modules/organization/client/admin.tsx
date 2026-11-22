import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("organization", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/*
 * The organization's pages in the Admin console, where Google's console has them: Directory › Users and Groups,
 * Account › Account settings, Admin roles and Domains. The deployment's administrators have one more, the
 * deployment's organizations. Every page calls the organization's capabilities (modules/organization/server), which
 * decide what the caller may do whatever the page shows.
 */
export const organizationPages: AdminPage[] = [
  { id: "organization.users", section: "directory", name: "Users", messages: "organization", order: 10, Page: lazy(() => import("./Users")) },
  // A group's administrators see their groups here too (W16).
  { id: "organization.groups", section: "directory", name: "Groups", messages: "organization", order: 20, groupAdministrators: true, Page: lazy(() => import("./Groups")) },
  { id: "organization.account", section: "account", name: "Account settings", messages: "organization", order: 5, Page: lazy(() => import("./Account")) },
  { id: "console.roles", section: "account", name: "Admin roles", messages: "organization", order: 20, Page: lazy(() => import("./Roles")) },
  { id: "organization.domains", section: "account", name: "Domains", messages: "organization", order: 25, Page: lazy(() => import("./Domains")) },
  { id: "organization.organizations", section: "account", name: "Organizations", messages: "organization", order: 60, deployment: true,
    Page: lazy(() => import("./Organizations")) },
];
