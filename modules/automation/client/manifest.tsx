import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { Workflow } from "@open-workspace/client-core/ui/icons";

registerMessages("flows", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Studio (FLW-001; decision 0034): an app in the launcher at `#/flows`, a quick panel in Chat, and the kind
 * of file a flow is kept as in Drive. The automation module serves it; an organization that turned automation off has
 * neither the app nor the panel.
 */
export const flows: AppManifest = {
  id: "flows",
  notificationFeed: { sources: [{ app: "automation" }] },
  name: "Studio",
  color: "#8430ce",
  icon: Workflow,
  service: "automation",
  Page: lazy(() => import("./Flows")),
  panelHosts: ["chat"],
  panel: lazy(() => import("./Panel")),
  title: (route, _files, t) => {
    switch (route.split("?")[0].split("/")[2]) {
      case "catalog": return t("flows.catalog.title");
      case "mine": return t("flows.nav.label");
      case "activity": return t("flows.nav.activity");
      case "traces": return t("flows.nav.traces");
      case "connections": return t("flows.connectors.title");
      case "skills": return t("flows.nav.skills");
      case "approvals": return t("flows.nav.approvals");
      case "external-ref": return t("flows.extref.title");
    }
  },
  kinds: [{
    id: "flow", label: "Flow", plural: "Flows", title: "Untitled flow", color: "#8430ce", icon: Workflow, creatable: false,
    View: lazy(() => import("./FlowFile")),
  }],
};
