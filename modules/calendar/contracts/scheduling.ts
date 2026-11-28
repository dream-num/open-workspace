import type { JsonSchema } from "@open-workspace/core/capability";
import { instantSchema, plainDateSchema, timeZoneSchema, type Instant, type PlainDate, type TimeZoneId } from "@open-workspace/core/localization";

/** An unsaved event on the caller's primary calendar. The organizer is always the caller. */
export interface SchedulingInput {
  guest: string;
  date: PlainDate;
  timeZone: TimeZoneId;
  preferredStart: string;
  durationMinutes: number;
  preference?: string;
}

export type SchedulingAnswer = { state: "suggested"; start: Instant; end: Instant } | { state: "unavailable" | "noCommonTime" };

export const schedulingInput: JsonSchema & { type: "object" } = {
  type: "object", additionalProperties: false, required: ["guest", "date", "timeZone", "preferredStart", "durationMinutes"],
  properties: {
    guest: { type: "string", minLength: 1, description: "The other workspace member's person ID." }, date: plainDateSchema, timeZone: timeZoneSchema,
    preferredStart: { type: "string", pattern: "^(?:[01][0-9]|2[0-3]):[0-5][0-9]$", description: "The preferred starting time on that date in the supplied zone." },
    durationMinutes: { type: "integer", minimum: 1, maximum: 1440 },
    preference: { type: "string", maxLength: 500, description: "Optional timing preference to send to the configured model, such as after lunch." },
  },
};

export const schedulingOutput: JsonSchema = {
  type: "object", additionalProperties: false, required: ["state"],
  properties: { state: { type: "string", enum: ["suggested", "noCommonTime", "unavailable"] }, start: instantSchema, end: instantSchema },
};
