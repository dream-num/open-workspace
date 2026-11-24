import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("flows", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Admin › Apps › Flows (FLW-041): every flow of the organization, pausing one, and the settings beside it; and
 * Admin › Apps › Connections for flows (X6, AGF-013): the outside services flows may call, and the approvals they wait for.
 */
export const flowsPages: AdminPage[] = [
  { id: "automation.flows", section: "apps", name: "Flows of the organization", messages: "flows", order: 40, Page: lazy(() => import("./AdminFlows")) },
  { id: "automation.connections", section: "apps", name: "Connections for flows", messages: "flows", order: 41, Page: lazy(() => import("./AdminConnections")) },
];
