import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { CircleCheckBig } from "@open-workspace/client-core/ui/icons";

registerMessages("approvals", {
  "en-US": () => import("./messages"),
  "zh-CN": () => import("./messages.zh-CN"),
});

/**
 * Approvals Hub & Templates (BP55 Step 2; Part B.2–B.4): unified list across template approvals,
 * Drive file approvals, Flow decisions, access requests, and agent confirmations, plus template
 * authoring, conditional/DoA chains, pre-submit route preview, and away/AX1 delegations.
 */
export const approvals: AppManifest = {
  id: "approvals",
  notificationFeed: { sources: [{ app: "approvals" }] },
  name: "Approval Center",
  color: "#1a73e8",
  icon: CircleCheckBig,
  description: "Review and track every approval request, configure templates, conditional routes, and DoA chains.",
  Page: lazy(() => import("./Approvals")),
  approvalForm: lazy(() => import("./RequestModal").then((m) => ({ default: m.RequestModal }))),
  embeddedPages: { inbox: lazy(() => import("./Approvals").then((m) => ({ default: m.ApprovalInbox }))) },
  title: (route, _files, t) =>
    route.startsWith("/approvals/templates") ? t("approvals.nav.templates") : undefined,
  count: async () => {
    try {
      const { callCapability } = await import("@open-workspace/client-core/capabilities");
      const result = await callCapability<{ items: unknown[] }>("approvals.hub.list", {
        view: "awaiting_me",
        state: "pending",
        limit: 100,
      });
      return result.items.length;
    } catch {
      return 0;
    }
  },
};
