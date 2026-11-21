import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("models", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/*
 * The models module has no app of its own: what a person sees of it is Admin › Apps › AI models, where Google's Admin
 * console keeps its generative AI settings (docs/design/models.md, section 6). One page, with a tab for each part.
 */
export const modelsPages: AdminPage[] = [
  { id: "models.ai", section: "apps", name: "AI models", messages: "models", order: 30, Page: lazy(() => import("./Models")) },
];
