import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("drive", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/*
 * Drive's page in the Admin console (W13): the organization's files, for its administrators to manage without
 * opening them. The capabilities behind it (modules/drive/server/admin.ts) decide who may.
 */
export const drivePages: AdminPage[] = [
  { id: "drive.files", section: "apps", name: "Files", messages: "drive", order: 20, Page: lazy(() => import("./AdminFiles")) },
];
