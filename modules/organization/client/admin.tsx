import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { accountProfileSettings } from "@open-workspace/core/accounts";
import { directorySettingKeys, seatSettingKeys } from "@open-workspace/core/directory-admin";
import { MINIMUM_GROUP_SIZE_SETTING_KEY } from "@open-workspace/core/privacy";
import { platformSteps } from "@open-workspace/core/setup";
import { trustedDomainSettingKeys } from "@open-workspace/core/trusted-domains";

registerMessages("organization", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/*
 * The organization's pages in the Admin console, where Google's console has them: Directory › Users and Groups,
 * Account › Account settings, Admin roles and Domains. The deployment's administrators have one more, the
 * deployment's organizations. Every page calls the organization's capabilities (modules/organization/server), which
 * decide what the caller may do whatever the page shows.
 */
export const organizationPages: AdminPage[] = [
  { id: "organization.users", section: "directory", name: "Users", messages: "organization", order: 10, Page: lazy(() => import("./Users")), managedSettings: [["organization", "departed", "showAvatar"].join(".")] },
  { id: "organization.csvImport", section: "directory", name: "Bulk CSV import", messages: "organization", order: 15, Page: lazy(() => import("./CsvImport")) },
  { id: "organization.groups", section: "directory", name: "Groups", messages: "organization", order: 20, Page: lazy(() => import("./Groups")) },
  { id: "organization.audiences", section: "directory", name: "Target audiences", messages: "organization", order: 25, Page: lazy(() => import("./TargetAudiences")) },
  { id: "organization.units", section: "directory", name: "Departments", messages: "organization", order: 30, Page: lazy(() => import("./Departments")) },
  { id: "organization.orgRoles", section: "directory", name: "Organization roles", messages: "organization", order: 32, Page: lazy(() => import("./OrgRoles")) },
  { id: "organization.orgchart", section: "directory", name: "Org chart", messages: "organization", order: 35, Page: lazy(() => import("./OrgChart")) },
  { id: "organization.directorySettings", section: "directory", name: "Directory settings", messages: "organization", order: 40,
    Page: lazy(() => import("./DirectorySettings")), managedSettings: [...Object.values(directorySettingKeys), ...Object.values(accountProfileSettings), MINIMUM_GROUP_SIZE_SETTING_KEY] },
  { id: "organization.account", section: "account", name: "Account settings", messages: "organization", order: 5,
    Page: lazy(() => import("./Account")), managedSettings: Object.values(seatSettingKeys),
    setup: [{ step: platformSteps.starterPack, Step: lazy(() => import("./SetupStarterPack")) }] },
  { id: "organization.starterPacks", section: "account", name: "Starter packs", messages: "organization", order: 8,
    Page: lazy(() => import("./SetupStarterPack").then((module) => ({ default: module.StarterPackAdminPage }))) },
  { id: "console.roles", section: "account", name: "Admin roles", messages: "organization", order: 20, Page: lazy(() => import("./Roles")) },
  { id: "organization.domains", section: "account", name: "Domains", messages: "organization", order: 25, Page: lazy(() => import("./Domains")) },
  // Security › Trusted domains, for limiting external sharing, guest invitations and outside messaging (BP18, ADP-040).
  { id: "organization.trustedDomains", section: "security", name: "Trusted domains", messages: "organization", order: 22, Page: lazy(() => import("./TrustedDomains")),
    managedSettings: Object.values(trustedDomainSettingKeys) },
  // Security › Access review, cross-app access inspection by person or subject with CSV/JSON audit export (BP57 Step D).
  { id: "organization.accessReview", section: "security", name: "Access review", messages: "organization", order: 24, Page: lazy(() => import("./AccessReview")) },
  { id: "organization.organizations", section: "account", name: "Organizations", messages: "organization", order: 60, deployment: true,
    Page: lazy(() => import("./Organizations")) },
];
