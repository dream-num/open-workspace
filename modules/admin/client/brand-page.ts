import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { adminPrivilegeIds as ids } from "@open-workspace/core/admin-privileges";

/**
 * Account › Brand (U4): the organization's name, marks, color, font, corner shape and navigation links, where Google's
 * console has Account settings › Personalization. It loads when opened.
 */
export const brandPage: AdminPage = { id: "console.brand", section: "account", name: "Brand", messages: "admin", order: 15, privileges: { organization: [ids.adminBrandManage] }, Page: lazy(() => import("./brand")) };
