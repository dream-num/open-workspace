import type { AdminPage } from "@open-workspace/client-core/admin";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("models", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/*
 * The models module has no app of its own: what a person sees of it is Admin › Apps › AI models, where an
 * administrator connects providers and chooses the model of each use (docs/design/models.md, section 6).
 */
export const modelsPages: AdminPage[] = [];
