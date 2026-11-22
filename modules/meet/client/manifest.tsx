import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { Video } from "@open-workspace/client-core/ui/icons";

registerMessages("meet", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Meet: meetings with a link and calls between people, following Google Meet (R2). The page and its calls load when
 * Meet is opened; mediasoup's client only when a call starts. A phone gets the same page in one column, with its
 * controls in reach and a switch between its cameras (RTC-058).
 */
export const meet: AppManifest = {
  id: "meet",
  name: "Meet",
  color: "#00897b",
  icon: Video,
  description: "Video meetings with screen sharing, captions and recordings.",
  Page: lazy(() => import("./Meet")),
  mobile: { Page: lazy(() => import("./Meet").then((module) => ({ default: module.MeetPhone }))) },
  title: (route, _files, t) => {
    const part = route.replace(/^\/+/, "").split("/")[1];
    if (!part) return undefined;
    if (part === "calls") return t("meet.home.calls");
    if (part === "call") return t("meet.call.title");
    return part;
  },
};
