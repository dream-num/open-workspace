import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { FileVideo, Video } from "@open-workspace/client-core/ui/icons";

import { registerResourceCardBody } from "@open-workspace/client-core/resource-card-slot";
import { ScheduleCard } from "./ScheduleCard";

registerResourceCardBody("meeting", ScheduleCard);
registerMessages("meet", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Meet: meetings with a link and calls between people, following Google Meet (R2). The page and its calls load when
 * Meet is opened. A phone gets the same page in one column, with its
 * controls in reach and a switch between its cameras (RTC-058).
 */
export const meet: AppManifest = {
  id: "meet",
  name: "Meet",
  color: "#00897b",
  icon: Video,
  description: "Video meetings with screen sharing, captions and recordings.",
  startPage: true,
  sessionOverlay: lazy(() => import("./Ringer")),
  // One shared page adapts through useFormFactor so resizing across 600px keeps an active call mounted (RTC-058).
  Page: lazy(() => import("./Meet")),
  embeddedPages: { call: lazy(() => import("./CallWindow")) },
  // A meeting's recording saved in Drive, as Google Meet saves one in its organizer's Meet Recordings (R5); the recording module makes it.
  kinds: [{
    id: "recording", label: "Recording", plural: "Recordings", title: "Recording", color: "#d93025", icon: FileVideo, creatable: false, frame: "slide",
    View: lazy(() => import("./RecordingFile")),
  }],
  title: (route, _files, t) => {
    const part = route.replace(/^\/+/, "").split("/")[1];
    if (!part) return undefined;
    if (part === "calls") return t("meet.home.calls");
    if (part === "call") return t("meet.call.title");
    return part;
  },
  resourceLinks: [
    {
      module: "meet",
      patterns: [
        "#/meet/call/:meeting",
        "#/meet/join/:meeting",
        "#/meet/:meeting",
      ],
      types: [["meet", "meeting"].join(".")],
      idParam: "meeting",
    },
  ],
};
