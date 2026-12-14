import { Suspense, lazy } from "react";
import { useFeatureSuite } from "@open-workspace/client-core/account";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { FEATURE_SUITES } from "@open-workspace/core/feature-suites";
import { registerDecisionEvidencePicker } from "@open-workspace/client-core/decision-evidence-menu";
import { registerEditorGoalSlot, type EditorGoalSlotProps } from "@open-workspace/client-core/decision-identity";
import {
  registerDecisionStanceRenderer,
  type DecisionStanceProposalTarget,
} from "@open-workspace/client-core/decision-stance-slot";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { artworkIcon } from "@open-workspace/client-core/ui/symbol";
import sprite from "./product-mark.svg?no-inline";

registerMessages("decisions", {
  "en-US": () => import("./messages"),
  "zh-CN": () => import("./messages.zh-CN"),
});

const LazyDecisionStanceBar = lazy(() => import("./DecisionStanceBar"));
const LazyEditorGoalBar = lazy(() => import("./EditorGoalBar"));

function LazyEditorGoalSlotRenderer(props: EditorGoalSlotProps) {
  const coreEnabled = useFeatureSuite(FEATURE_SUITES.decisionsCore);
  if (!coreEnabled) return null;
  return (
    <Suspense fallback={null}>
      <LazyEditorGoalBar {...props} />
    </Suspense>
  );
}

registerEditorGoalSlot(LazyEditorGoalSlotRenderer);

function LazyDecisionStanceSlotRenderer({ target }: { target: DecisionStanceProposalTarget }) {
  const governanceEnabled = useFeatureSuite(FEATURE_SUITES.decisionsGovernance);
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

/**
 * Decisions (BP73; Part Z.1, Z.2, Z.13, Z.14): system of record for working decisions,
 * versioned options, pinned materials, recommendations, rationale, linked actions, and
 * proposed decisions awaiting human confirmation.
 */
export const decisions: AppManifest = {
  id: "decisions",
  name: "Decisions",
  color: "#3267da",
  icon: artworkIcon(sprite, "app-decisions"),
  requiresSuite: FEATURE_SUITES.decisionsCore,
  description: "Track working decisions, versioned options, pinned materials, recommendations, rationale, and proposed decisions.",
  Page: lazy(() => import("./Decisions")),
  count: async () => {
    try {
      const { callCapability } = await import("@open-workspace/client-core/capabilities");
      const [waiting, proposals] = await Promise.all([
        callCapability<{ decisions: unknown[] }>("decisions.decision.list", {
          role: "decider",
          states: ["open", "preparing", "ready"],
          limit: 100,
        }),
        callCapability<{ proposals: unknown[] }>("decisions.proposal.list", {
          status: "pending",
          limit: 100,
        }),
      ]);
      return waiting.decisions.length + proposals.proposals.length;
    } catch {
      return 0;
    }
  },
};
