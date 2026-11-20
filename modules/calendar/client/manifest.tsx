import type { AppManifest } from "@open-workspace/client-core/apps";
import { PlannedApp } from "@open-workspace/client-core/home";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { CalendarDays } from "@open-workspace/client-core/ui/icons";

registerMessages("calendar", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Calendar: Calendars, events, availability and invitations.
 * Planned: the launcher shows it greyed and its page says what it will do, until its first work package writes
 * the app's page and removes `state`.
 */
export const calendar: AppManifest = {
  id: "calendar",
  name: "Calendar",
  color: "#1967d2",
  icon: CalendarDays,
  state: "planned",
  description: "Calendars, events, availability and invitations.",
  Page: PlannedApp,
};
