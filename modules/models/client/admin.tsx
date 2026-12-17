import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { adminPrivilegeIds as ids } from "@open-workspace/core/admin-privileges";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { FEATURE_SUITES } from "@open-workspace/core/feature-suites";
import { platformSteps } from "@open-workspace/core/setup";

registerMessages("models", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/*
 * The models module has no app of its own: what a person sees of it is Admin › Apps › AI models, where Google's Admin
 * console keeps its generative AI settings (docs/design/models.md, section 6). One page, with a tab for each part.
 */
export const modelsPages: AdminPage[] = [
  {
    id: "models.ai", section: "apps", name: "AI models and policies", messages: "models", order: 30, privileges: { organization: [ids.modelsConnectionsManage, ids.modelsBudgetManage, ids.modelsFeaturesManage, ids.modelsLearningManage, ids.modelsAssetsManage, ids.modelsTraceRead] }, Page: lazy(() => import("./Models")),
    // The first set-up's models steps (FR1), drawn by the set-up pages beside this page's tabs.
    setup: [
      { step: platformSteps.connection, Step: lazy(() => import("./Setup").then((module) => ({ default: module.Connection }))) },
      { step: platformSteps.speech, Step: lazy(() => import("./Setup").then((module) => ({ default: module.Speech }))) },
      { step: platformSteps.features, Step: lazy(() => import("./Setup").then((module) => ({ default: module.Features }))) },
    ],
  },
  {
    id: "models.disclosure", section: "apps", name: "AI disclosure", messages: "models", order: 31, privileges: { organization: [ids.modelsDisclosureManage] }, Page: lazy(() => import("./AiDisclosurePage")),
  },
  {
    id: "models.processes", section: "reporting", name: "Processes", messages: "models", order: 25, requiresModel: true, requiresSuite: FEATURE_SUITES.aiOperations, privileges: { organization: [ids.modelsProcessManage, ids.modelsReleasePromote, ids.modelsTraceRead] }, Page: lazy(() => import("./ProcessesPage")),
  },
];
