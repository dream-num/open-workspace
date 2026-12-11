import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { registerPersonAction } from "@open-workspace/client-core/people/actions";
import { CalendarDays, ListChecks } from "@open-workspace/client-core/ui/icons";

import { registerResourceCardBody } from "@open-workspace/client-core/resource-card-slot";
import { ScheduleCard } from "./ScheduleCard";

registerResourceCardBody("event", ScheduleCard);
registerMessages("calendar", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

registerPersonAction({
  id: ["calendar", "schedule"].join("."),
  service: "calendar",
  order: 30,
  label: "calendar.personAction.schedule",
  icon: CalendarDays,
  applies: (entry) => (entry.kind === "person" || entry.kind === "group") && Boolean(entry.email),
  run: (entry) => {
    if (!entry.email) return;
    window.location.hash = `#/calendar?invite=${encodeURIComponent(entry.email)}`;
  },
});

/**
 * Calendar: calendars, events, free and busy and sharing on the workspace's own store (L1), laid out as Google
 * Calendar (docs/ui/calendar.md). Its page loads when it is opened: `#/calendar/<day|week|month>/<date>`.
 * Tasks lives in Calendar's full-screen Tasks view (`#/calendar/tasks`) and as a persistent side panel across Drive,
 * Office editors, Chat, and Mail (Part T — no separate Tasks app in the launcher).
 */
export const calendar: AppManifest = {
  id: "calendar",
  name: "Calendar",
  color: "#1967d2",
  icon: CalendarDays,
  description: "Calendars, events, availability and invitations.",
  startPage: true,
  Page: lazy(() => import("./Calendar")),
  publicPage: { path: "bookings", Page: lazy(() => import("./GuestBooking")) },
  sidePanel: { label: "Tasks", icon: ListChecks, defaultPinned: false, route: "#/calendar/tasks", Panel: lazy(() => import("./TasksSidePanel")) },
  resourceLinks: [
    {
      module: "calendar",
      patterns: [
        "#/calendar/event/:event",
        "#/calendar/events/:event",
        "#/calendar/:view/:date?event=:event",
        "#/calendar?event=:event",
      ],
      types: [["calendar", "event"].join(".")],
      idParam: "event",
    },
    {
      module: "todos",
      patterns: [
        "#/calendar/tasks/item/:task",
        "#/calendar/tasks?task=:task",
        "#/calendar/tasks/:task",
        "#/todos/:task",
      ],
      types: [["todos", "item"].join(".")],
      idParam: "task",
    },
  ],
};
