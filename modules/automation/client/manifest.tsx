import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { Workflow } from "@open-workspace/client-core/ui/icons";

registerMessages("flows", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Flows (FLW-001; decision 0034): an app in the launcher at `#/flows`, a quick panel in Chat, and the kind
 * of file a flow is kept as in Drive. The automation module serves it; an organization that turned automation off has
 * neither the app nor the panel.
 */
export const flows: AppManifest = {
  id: "flows",
  name: "Flows",
  color: "#8430ce",
  icon: Workflow,
  service: "automation",
  Page: lazy(() => import("./Flows")),
  panelHosts: ["chat"],
  panel: lazy(() => import("./Panel")),
  title: (route, _files, t) => route.startsWith("/flows/mine") ? t("flows.nav.mine") : route.startsWith("/flows/activity") ? t("flows.nav.activity") : route.startsWith("/flows/traces") ? t("flows.nav.traces") : route.startsWith("/flows/external-ref") ? t("flows.extref.title") : undefined,
  kinds: [{
    id: "flow", label: "Flow", plural: "Flows", title: "Untitled flow", color: "#8430ce", icon: Workflow, creatable: false,
    View: lazy(() => import("./FlowFile")),
  }],
};
