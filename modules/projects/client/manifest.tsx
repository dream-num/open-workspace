import { Suspense, lazy } from "react";
import { useFeatureSuite } from "@open-workspace/client-core/account";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { FEATURE_SUITES } from "@open-workspace/core/feature-suites";
import { registerDecisionEvidencePicker } from "@open-workspace/client-core/decision-evidence-menu";
import { registerEditorGoalSlot, type EditorGoalSlotProps } from "@open-workspace/client-core/project-identity";
import {
  registerDecisionStanceRenderer,
  type DecisionStanceProposalTarget,
} from "@open-workspace/client-core/decision-stance-slot";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { artworkIcon } from "@open-workspace/client-core/ui/symbol";
import sprite from "./product-mark.svg?no-inline";

registerMessages("projects", {
  "en-US": () => import("./messages"),
  "zh-CN": () => import("./messages.zh-CN"),
});

const LazyDecisionStanceBar = lazy(() => import("./DecisionStanceBar"));
const LazyEditorGoalBar = lazy(() => import("./EditorGoalBar"));

function LazyEditorGoalSlotRenderer(props: EditorGoalSlotProps) {
  const coreEnabled = useFeatureSuite(FEATURE_SUITES.projectsCore);
  if (!coreEnabled) return null;
  return (
    <Suspense fallback={null}>
      <LazyEditorGoalBar {...props} />
    </Suspense>
  );
}

registerEditorGoalSlot(LazyEditorGoalSlotRenderer);

function LazyDecisionStanceSlotRenderer({ target }: { target: DecisionStanceProposalTarget }) {
  const governanceEnabled = useFeatureSuite(FEATURE_SUITES.projectsGovernance);
  if (!governanceEnabled) return null;
  return (
    <Suspense fallback={null}>
      <LazyDecisionStanceBar target={target} />
    </Suspense>
  );
}

registerDecisionStanceRenderer(LazyDecisionStanceSlotRenderer);

// Lazy-load the GM3 "Use as evidence" picker only when invoked so the entry script stays well under budget (BP91).
registerDecisionEvidencePicker(async (target) => {
  const { openUseAsEvidenceDialog } = await import("./UseAsEvidenceDialog");
  openUseAsEvidenceDialog(target);
});

export const projects: AppManifest = {
  id: "projects",
  name: "Projects",
  color: "#3267da",
  icon: artworkIcon(sprite, "app-projects"),
  requiresSuite: FEATURE_SUITES.projectsCore,
  description: "Organize work, collaborate, submit approvals and review results in one project.",
  Page: lazy(() => import("./Projects")),
};
