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

const CalendarPage = lazy(() => import("./Calendar"));

/**
 * Calendar: calendars, events, free and busy and sharing on the workspace's own store (L1), laid out as Google
 * Calendar (docs/ui/calendar.md). Its page loads when it is opened: `#/calendar/<day|week|month>/<date>`.
 */
export const calendar: AppManifest = {
  id: "calendar",
  notificationFeed: { sources: [{ app: "calendar" }], Actions: lazy(() => import("./CalendarActions")) },
  name: "Calendar",
  color: "#1967d2",
  icon: CalendarDays,
  description: "Calendars, events, availability and invitations.",
  startPage: true,
  Page: CalendarPage,
  Schedule: lazy(() => import("./Calendar").then(module => ({ default: module.InlineSchedule }))),
  publicPage: { path: "bookings", Page: lazy(() => import("./GuestBooking")) },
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
  ],
};

/**
 * Tasks: personal and shared to-dos, lists and filters at `#/tasks` (and `#/calendar/tasks` via the Calendar/Tasks
 * switch), served by the `todos` module.
 */
export const tasks: AppManifest = {
  id: "tasks",
  notificationFeed: { sources: [{ app: "todos" }], Actions: lazy(() => import("./TaskActions")) },
  name: "Tasks",
  messages: "calendar",
  service: "todos",
  color: "#3267da",
  icon: ListChecks,
  description: "Personal and shared to-dos, due dates and task lists.",
  startPage: true,
  Page: CalendarPage,
  resourceLinks: [
    {
      module: "todos",
      patterns: [
        "#/tasks/item/:task",
        "#/tasks?task=:task",
        "#/tasks/:task",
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
