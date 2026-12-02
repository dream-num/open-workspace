import { calendarOccurrenceDue } from "@open-workspace/core/calendar-occurrence";
import type { FlowDocument } from "./index.ts";

export interface CalendarOffset { calendar: string; anchor: "start" | "end"; minutes: number }
export function withCalendarOffset(definition: FlowDocument, offset: Partial<CalendarOffset>, event?: string): FlowDocument {
  return { ...definition, document: { ...definition.document, metadata: { ...definition.document.metadata, calendarOffset: offset } },
    schedule: { on: { one: { with: { type: calendarOccurrenceDue.type, ...(event !== undefined && { subject: event }) } } } } };
}
export const onCalendarOffset = (definition: FlowDocument) => definition.schedule?.on?.one?.with.type === calendarOccurrenceDue.type;
export function calendarOffsetOf(definition: FlowDocument): CalendarOffset | undefined {
  if (!onCalendarOffset(definition)) return;
  const settings = definition.document.metadata?.calendarOffset as Partial<CalendarOffset> | undefined;
  if (!settings || typeof settings.calendar !== "string" || !settings.calendar || !["start", "end"].includes(String(settings.anchor)) ||
      typeof settings.minutes !== "number" || !Number.isSafeInteger(settings.minutes) || !Number.isSafeInteger(settings.minutes * 60000)) return;
  return settings as CalendarOffset;
}
