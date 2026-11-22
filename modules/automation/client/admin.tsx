import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("flows", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/** Admin › Apps › Flows (FLW-041): every flow of the organization, pausing one, and the settings beside it. */
export const flowsPages: AdminPage[] = [
  { id: "automation.flows", section: "apps", name: "Flows of the organization", messages: "flows", order: 40, Page: lazy(() => import("./AdminFlows")) },
];
