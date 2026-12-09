import { Suspense, lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import {
  registerDecisionStanceRenderer,
  type DecisionStanceProposalTarget,
} from "@open-workspace/client-core/decision-stance-slot";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { ListChecks } from "@open-workspace/client-core/ui/icons";

registerMessages("decisions", {
  "en-US": () => import("./messages"),
  "zh-CN": () => import("./messages.zh-CN"),
});

const LazyDecisionStanceBar = lazy(() => import("./DecisionStanceBar"));

function LazyDecisionStanceSlotRenderer({ target }: { target: DecisionStanceProposalTarget }) {
  return (
    <Suspense fallback={null}>
      <LazyDecisionStanceBar target={target} />
    </Suspense>
  );
}

registerDecisionStanceRenderer(LazyDecisionStanceSlotRenderer);

/**
 * Decisions (BP73; Part Z.1, Z.2, Z.13, Z.14): system of record for working decisions,
 * versioned options, pinned materials, recommendations, rationale, linked actions, and
 * proposed decisions awaiting human confirmation.
 */
export const decisions: AppManifest = {
  id: "decisions",
  name: "Decisions",
  color: "#1a73e8",
  icon: ListChecks,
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
