import type { ConfigDefinition } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventDefinition } from "@open-workspace/core/event";
import type { OrganizationAccess } from "@open-workspace/calendar-contracts";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import { EVENTS } from "@open-workspace/server-core/events";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { calendarAccess } from "./access.ts";
import { calendarCapabilities } from "./capabilities.ts";
import { CALENDAR_REPOSITORY } from "./repository.ts";
import { calendarService } from "./service.ts";
import { rulesVersion } from "./times.ts";

/*
 * Calendar (L1; COM-07, decision 0029): calendars and events in the workspace's own database, repeating events on
 * their local time (G4), guests from the organization with their free and busy time, sharing through the
 * authorization service, iCalendar in and out, and the organization's business calendars by version. Every action
 * is a capability on every channel, and every change an event.
 */

const settings: ConfigDefinition[] = [{
  key: "calendar.organizationAccess", version: 1, type: "enum", label: "What members see of a new calendar",
  description: "What every member of the organization sees of a person's calendar unless its owner shares more or less: nothing, when it is busy, or every detail. Google Workspace's default is when it is busy. It is fixed on each calendar when it is made.",
  options: ["none", "freeBusy", "details"], default: "freeBusy", scopes: ["organization"], effect: "live",
}, {
  key: "calendar.defaultEventMinutes", version: 1, type: "integer", label: "Length of a new event, in minutes",
  description: "How long a new event lasts when its end is not given. Google Calendar's default is 60 minutes.",
  default: 60, minimum: 5, maximum: 1440, scopes: ["organization", "user"], effect: "live",
}];

const calendarData = (extra: Record<string, unknown> = {}) => ({
  type: "object" as const, required: ["calendar"],
  properties: { calendar: { type: "string", description: "The calendar's id." }, ...extra },
});
const eventData = calendarData({
  event: { type: "string", description: "The event's id, or an occurrence's." }, series: { type: "string", description: "The series an occurrence belongs to." },
  scope: { type: "string", description: "For a series: this, following or all." }, imported: { type: "boolean", description: "Made or changed by an import of iCalendar." },
});
export const calendarEvents: EventDefinition[] = [
  { type: "calendar.calendar.created", version: 1, resource: "calendar.calendar", description: "A calendar was made: a person's first one, or another of theirs.", data: calendarData({ owner: { type: "string" }, primary: { type: "boolean" } }) },
  { type: "calendar.calendar.updated", version: 1, resource: "calendar.calendar", description: "A calendar's name, description, color, time zone or what the organization sees of it changed.", data: calendarData({ fields: { type: "array", items: { type: "string" } } }) },
  { type: "calendar.calendar.deleted", version: 1, resource: "calendar.calendar", description: "A calendar was deleted with its events.", data: calendarData() },
  { type: "calendar.calendar.shared", version: 1, resource: "calendar.calendar", description: "A calendar was shared with a person or a group, or their access changed or was taken away.", data: calendarData({ subject: { type: "object", description: "The person or group." }, access: { type: "string" } }) },
  { type: "calendar.event.created", version: 1, resource: "calendar.calendar", description: "An event was made in a calendar, by hand, by a program or by an import.", data: { ...eventData, required: ["calendar", "event"] } },
  { type: "calendar.event.updated", version: 1, resource: "calendar.calendar", description: "An event, an occurrence or a series changed.", data: { ...eventData, required: ["calendar", "event"] } },
  { type: "calendar.event.deleted", version: 1, resource: "calendar.calendar", description: "An event, an occurrence or a series was deleted.", data: { ...eventData, required: ["calendar", "event"] } },
  {
    type: "calendar.event.responded", version: 1, resource: "calendar.calendar", description: "A guest answered an invitation.",
    data: calendarData({ event: { type: "string" }, person: { type: "string" }, response: { type: "string", description: "accepted, declined or tentative." } }),
  },
  {
    type: "calendar.business.updated", version: 1, description: "A new version of one of the organization's business calendars was kept. Deadlines worked out on older ones are not changed: calendar.workday.effects lists what would.",
    data: { type: "object", required: ["calendar", "version"], properties: { calendar: { type: "string" }, version: { type: "integer" } } },
  },
  {
    type: "calendar.zonerules.applied", version: 1, description: "The server's time zone rules changed and future timed events were worked out again on them; past instants stayed.",
    data: { type: "object", required: ["rules", "events"], properties: { rules: { type: "string", description: "The version of the rules now in use." }, events: { type: "array", items: { type: "string" }, description: "The events whose instants moved." } } },
  },
];

export const calendar: ServerModule = {
  manifest: {
    id: "calendar", version: "0.1.0", platform: PLATFORM_API,
    requires: [CALENDAR_REPOSITORY], optional: [CONFIGURATION, AUTHORIZATION, EVENTS, MEMBERSHIPS],
    configuration: settings, events: calendarEvents,
  },
  start({ app }, services) {
    const repository = services.get(CALENDAR_REPOSITORY);
    const configuration = services.find(CONFIGURATION);
    const events = services.find(EVENTS);
    const access = calendarAccess(repository, services.find(AUTHORIZATION), services.find(MEMBERSHIPS));
    const settingsOf = async (context: ExecutionContext) => ({
      organizationAccess: await configuration?.value<OrganizationAccess>("calendar.organizationAccess", placesOf(context.workspace)) ?? "freeBusy",
      defaultEventMinutes: await configuration?.value<number>("calendar.defaultEventMinutes", placesOf(context.workspace, context.actor.id)) ?? 60,
    });
    const publish = async (context: ExecutionContext, type: string, data: Record<string, unknown>, subject?: string) => {
      await events?.publish(context, type, data, subject ? { subject } : {});
    };
    const service = calendarService({ repository, access, events, memberships: services.find(MEMBERSHIPS), settings: settingsOf });
    // New time zone rules move the future instants of timed events once the server is up (GLB-034).
    const applying = service.applyZoneRules(undefined).catch((error: unknown) => app.log.error(error));
    return {
      status: () => ({ rules: rulesVersion() }),
      capabilities: calendarCapabilities(service, repository, access, settingsOf, publish),
      close: async () => { await applying; },
    };
  },
};
