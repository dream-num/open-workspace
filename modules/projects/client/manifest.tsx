import { Suspense, lazy } from "react";
import { useFeatureSuite } from "@open-workspace/client-core/account";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { FEATURE_SUITES } from "@open-workspace/core/feature-suites";
import { registerProjectCommunicationPicker } from "@open-workspace/client-core/project-communication";
import { registerEditorGoalSlot, type EditorGoalSlotProps } from "@open-workspace/client-core/project-identity";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { loadDialog, LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { artworkIcon } from "@open-workspace/client-core/ui/symbol";
import sprite from "./product-mark.svg?no-inline";

registerMessages("projects", {
  "en-US": () => import("./messages"),
  "zh-CN": () => import("./messages.zh-CN"),
});

const LazyEditorGoalBar = lazy(() => import("./EditorGoalBar"));

function LazyEditorGoalSlotRenderer(props: EditorGoalSlotProps) {
  const coreEnabled = useFeatureSuite(FEATURE_SUITES.projectsCore);
  if (!coreEnabled) return null;
  return (
    <Suspense fallback={<LoadingBar/>}>
      <LazyEditorGoalBar {...props} />
    </Suspense>
  );
}

registerEditorGoalSlot(LazyEditorGoalSlotRenderer);

registerProjectCommunicationPicker(async (target) => {
  const { openAddCommunication } = await loadDialog(import("./AddCommunication"));
  openAddCommunication(target);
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
