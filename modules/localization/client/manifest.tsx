import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { hasLocalizationPreferences } from "@open-workspace/client-core/localization";
import { Settings } from "@open-workspace/client-core/ui/icons";

registerMessages("localization", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

export const localizationSettings: AppManifest = {
  id: "settings", service: "localization", name: "Settings", messages: "localization", color: "#435d76", icon: Settings, account: hasLocalizationPreferences,
  Page: lazy(() => import("./LanguageAndRegion")),
};
