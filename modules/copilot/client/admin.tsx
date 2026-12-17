import { lazy } from "react";
import { FEATURE_SUITES } from "@open-workspace/core/feature-suites";
import { platformSteps } from "@open-workspace/core/setup";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { adminPrivilegeIds as ids } from "@open-workspace/core/admin-privileges";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("copilot", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/*
 * Admin › Apps › Workspace Agent (WSA-041): the organization's agents with their state. The agents' rules for the
 * organization and each group are Copilot's settings, which the console draws beside it with their locks, and which a
 * group's administrators see for their group. Admin › Apps › Skills lists the skills the organization published (WA6).
 */
export const copilotPages: AdminPage[] = [
  { id: "copilot.agents", section: "apps", name: "Workspace Agent", messages: "copilot", order: 45, requiresModel: true, requiresSuite: FEATURE_SUITES.aiAssistant, privileges: { organization: [ids.copilotAgentsManage, ids.adminSettingsManage] }, Page: lazy(() => import("./AdminAgents")),
    setup: [{ step: platformSteps.agent, Step: lazy(() => import("./SetupAgent")) }],
  },
  { id: "copilot.setup", section: "apps", name: "Setup help", messages: "copilot", order: 47, requiresModel: true, requiresSuite: FEATURE_SUITES.aiAssistant, setupHelp: true, Page: lazy(() => import("./SetupHelp")) },
  // The organization's published skills (WA6), each taken away from here.
  { id: "copilot.skills", section: "apps", name: "Skills", messages: "copilot", order: 46, requiresModel: true, requiresSuite: FEATURE_SUITES.aiAssistant, privileges: { organization: [ids.copilotSkillsManage] }, Page: lazy(() => import("./AdminSkills")) },
];
