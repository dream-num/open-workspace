import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { adminPrivilegeIds as ids } from "@open-workspace/core/admin-privileges";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("office", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/*
 * Admin › Apps › Office import and export (N4): how the editors' collaboration runs across the deployment's machines
 * and what the Univer license allows there. It is the exchange module's own settings page, so the console draws that
 * module's settings under it: where documents are worked on and how many threads work on them.
 */
export const officePages: AdminPage[] = [
  {
    id: "exchange.settings", section: "apps", name: "Office import and export", messages: "office", order: 50, deployment: true, managedSettings: ["exchange.clusterLicense"],
    Page: lazy(() => import("./AdminCollaboration")),
  },
  {
    id: "office.document-management", section: "apps", name: "Template library", messages: "office", order: 51,
    privileges: { organization: [ids.officeTemplatesManage, ids.officeLibraryManage], department: [ids.officeLibraryManage] },
    Page: lazy(() => import("./AdminDocumentManagement")),
  },
  {
    id: "office.document-branding", section: "apps", name: "Document branding", messages: "office", order: 52,
    privileges: { organization: [ids.officeTemplatesManage] },
    Page: lazy(() => import("./AdminDocumentBranding")),
  },
];
