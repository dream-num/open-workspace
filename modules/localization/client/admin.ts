import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { adminPrivilegeIds as ids } from "@open-workspace/core/admin-privileges";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("localization", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * The organization's language packs, under Account beside Language and region (G3.2). Only the organization's
 * administrators reach it: the capabilities behind it are administration.
 */
export const localizationPages: AdminPage[] = [
  { id: "localization.packs", section: "account", name: "Language packs", messages: "localization", order: 35, privileges: { organization: [ids.localizationPacksManage] }, Page: lazy(() => import("./LanguagePacks")) },
];
