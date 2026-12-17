import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { adminPrivilegeIds as ids } from "@open-workspace/core/admin-privileges";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("flows", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Admin › Apps › Flows (FLW-041): every flow of the organization, pausing one, and the settings beside it; Admin ›
 * Connections › Outside services and agents (X8, AGF-028; the owner moved it out of Apps on 2026-11-28): connectors to
 * outside agents and MCP servers, who they are offered to, the organization's connections and the servers people
 * added; and Admin › Connections › Connections for flows (X6, AGF-013): the outside HTTP services flows may call, and the
 * approvals they wait for.
 */
export const flowsPages: AdminPage[] = [
  { id: "automation.flows", section: "apps", name: "Flows of the organization", messages: "flows", order: 40, privileges: { organization: [ids.automationFlowsManage] }, Page: lazy(() => import("./AdminFlows")) },
  {
    id: "automation.connectors", section: "connections", name: "Outside services and agents", messages: "flows", order: 20,
    fullPage: (route) => {
      const [id, page, from] = route.split("/");
      if (page === "audience") return { title: "flows.connectors.changeAudience", backRoute: from === "list" ? "" : id };
    },
    privileges: { organization: [ids.automationConnectionsManage] },
    Page: lazy(() => import("./AdminConnectors")),
  },
  { id: "automation.connections", section: "connections", name: "Connections for flows", messages: "flows", order: 42, privileges: { organization: [ids.automationConnectionsManage] }, Page: lazy(() => import("./AdminConnections")) },
  { id: "automation.datasync", section: "connections", name: "Data connections & nodes", messages: "flows", order: 43, privileges: { organization: [ids.automationConnectionsManage, ids.departmentsConnections, ids.departmentsNodeGrants], department: [ids.departmentsConnections, ids.departmentsNodeGrants] }, Page: lazy(() => import("./AdminDataSync")) },
];
