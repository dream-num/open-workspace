import { API } from "@open-workspace/core/api";
import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import type { Brand } from "@open-workspace/client-core/brand";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { ShieldCheck } from "@open-workspace/client-core/ui/icons";

registerMessages("admin", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Admin: the settings of every module the server has, for those who administer the workspace. The launcher shows
 * it to them alone; the page loads when it is opened.
 */
export const admin: AppManifest = {
  id: "admin",
  name: "Admin",
  color: "#1a73e8",
  icon: ShieldCheck,
  launcherGroup: "footer",
  scope: "admin",
  Page: lazy(() => import("./Admin")),
  // The organization's brand is kept as its settings (U4): everyone's page reads it, and again when it changes.
  brand: {
    read: () => callCapability<Brand>("admin.brand.get"),
    async signIn() {
      const response = await fetch(`${API}/brand/sign-in`, { cache: "no-store", credentials: "omit" });
      return response.ok ? response.json() : undefined;
    },
    events: ["admin.brand.*"],
  },
};
