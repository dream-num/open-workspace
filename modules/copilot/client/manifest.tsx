import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { Assistant } from "@open-workspace/client-core/ui/icons";

registerMessages("copilot", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Copilot: the workspace's own assistant (C1). Its button sits in every app's header and opens its panel beside the
 * page; its own page is the global entry with the person's conversations. Both load when first opened.
 */
export const copilot: AppManifest = {
  id: "copilot",
  name: "Copilot",
  color: "#0b57d0",
  icon: Assistant,
  Page: lazy(() => import("./Page")),
  sidePanel: { label: "Ask Copilot", icon: Assistant, Panel: lazy(() => import("./Panel")) },
  title: (_route, _files, t) => t("copilot.pageTitle"),
};
