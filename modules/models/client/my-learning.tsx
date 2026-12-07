import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { ShieldCheck } from "@open-workspace/client-core/ui/icons";

registerMessages("models", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Personal learning privacy view (Part L.6): "What of my work was used for learning",
 * placed in the account menu right beside My agents. Lazy-loaded so the initial bundle stays small.
 */
export const myLearning: AppManifest = {
  id: "my-learning",
  service: "models",
  name: "What of my work was used for learning",
  messages: "models",
  color: "#1a73e8",
  icon: ShieldCheck,
  account: (workspace) => workspace?.role !== "guest",
  requiresModel: true,
  Page: lazy(() => import("./MyLearningPage")),
};
