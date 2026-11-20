import type { AppManifest } from "@open-workspace/client-core/apps";
import { PlannedApp } from "@open-workspace/client-core/home";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { Video } from "@open-workspace/client-core/ui/icons";

registerMessages("meet", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Meet: Video meetings with screen sharing, captions and recordings.
 * Planned: the launcher shows it greyed and its page says what it will do, until its first work package writes
 * the app's page and removes `state`.
 */
export const meet: AppManifest = {
  id: "meet",
  name: "Meet",
  color: "#00897b",
  icon: Video,
  state: "planned",
  description: "Video meetings with screen sharing, captions and recordings.",
  Page: PlannedApp,
};
