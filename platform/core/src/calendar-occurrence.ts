import type { EventDefinition } from "./event.ts";
import { instantSchema } from "./localization.ts";

/** A deadline belongs to one active subscription; Calendar owns the public occurrence metadata. */
export const calendarOccurrenceDue = {
  type: "calendar.occurrence.due", version: 1, resource: "calendar.event",
  description: "The time chosen by one active Flow before or after a Calendar occurrence's start or end has arrived. The subscribing principal can still read the occurrence.",
  data: {
    type: "object", required: ["flow", "calendar", "event", "recurrenceId", "start", "end", "at"], additionalProperties: false,
    properties: { flow: { type: "string" }, calendar: { type: "string" }, event: { type: "string" }, recurrenceId: { type: "string" }, start: instantSchema, end: instantSchema, at: instantSchema },
  },
} as const satisfies EventDefinition;
