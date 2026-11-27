import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { KeyRound } from "@open-workspace/client-core/ui/icons";

registerMessages("identity", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Where a request is decided (AGP-030, AGP-033): the page a notification, a refusal's link and a link in an outside
 * chat open, after signing in. `#/requests/<id>` shows one request with what approving does; `#/requests` lists what
 * waits for the person's decision and what they asked. It has no tile and no menu entry of its own: a waiting
 * request is shown where its work is, and opened from there.
 */
export const requestsPage: AppManifest = {
  id: "requests", name: "Requests", service: "identity", messages: "identity",
  color: "#1a73e8", icon: KeyRound, account: () => false, Page: lazy(() => import("./RequestsPage")),
};
