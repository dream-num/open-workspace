import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { CalendarDays } from "@open-workspace/client-core/ui/icons";

registerMessages("calendar", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Calendar (L1): calendars, events, free and busy, and invitations, after Google Calendar. Its page, the grid and
 * its dialogs load when it is first opened; the first page carries this manifest only.
 */
export const calendar: AppManifest = {
  id: "calendar",
  name: "Calendar",
  color: "#1967d2",
  icon: CalendarDays,
  description: "Calendars, events, availability and invitations.",
  Page: lazy(() => import("./Calendar")),
};
