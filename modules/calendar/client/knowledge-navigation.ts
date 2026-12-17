import type { PassageAnchor } from "@open-workspace/core/knowledge";
import type { PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import { createTimeService, dateOf, isInstant, isPlainDate } from "@open-workspace/intl/time";
import type { EventView, Occurrence } from "./api";

const time = createTimeService();

export type CalendarEventAnchor = Extract<PassageAnchor, { kind: "calendarEvent" }>;
export type TaskAnchor = Extract<PassageAnchor, { kind: "task" }>;

export interface CalendarEventAnchorTarget {
  calendarId?: string;
  eventId?: string;
  occurrence?: string;
  passageId?: string;
  anchor: boolean;
}

export interface TaskAnchorTarget {
  listId?: string;
  taskId?: string;
  passageId?: string;
  anchor: boolean;
}

function plainDateFromOccurrence(occurrence: string | undefined, timeZone: TimeZoneId): PlainDate | undefined {
  const value = occurrence?.trim();
  if (!value) return undefined;
  const fallback = value.slice(0, 10);
  if (isPlainDate(value)) return value;
  if (isInstant(value)) {
    try {
      return dateOf(time.toLocal(value, timeZone));
    } catch {
      return isPlainDate(fallback) ? fallback : undefined;
    }
  }
  return isPlainDate(fallback) ? fallback : undefined;
}

/**
 * Builds an internal hash href opening Calendar directly on the cited event & occurrence
 * with anchor highlighting enabled (Z.17 E.8, E.9).
 */
export function calendarEventHref(
  anchor: CalendarEventAnchor,
  options?: { timeZone?: TimeZoneId; passageId?: string; date?: PlainDate },
): string {
  const zone = options?.timeZone ?? "UTC";
  const date = plainDateFromOccurrence(anchor.occurrence, zone) ?? options?.date;
  const params = new URLSearchParams();
  params.set("event", anchor.eventId);
  params.set("calendar", anchor.calendarId);
  if (anchor.occurrence) {
    params.set("occurrence", anchor.occurrence);
    params.set("start", anchor.occurrence);
  }
  if (options?.passageId) params.set("passage", options.passageId);
  params.set("anchor", "1");
  const base = date ? `#/calendar/day/${date}` : "#/calendar";
  return `${base}?${params.toString()}`;
}

/** Navigates directly to a `calendarEvent` anchor in Calendar. */
export function navigateToCalendarEvent(
  anchor: CalendarEventAnchor,
  options?: { timeZone?: TimeZoneId; passageId?: string },
): string {
  const href = calendarEventHref(anchor, options);
  if (typeof location !== "undefined") location.hash = href;
  return href;
}

/** Parses Calendar route query parameters for `calendarEvent` anchor navigation (and legacy `?event=...&start=...`). */
export function parseCalendarEventRoute(route: string): CalendarEventAnchorTarget | undefined {
  const [path, query = ""] = route.split("?", 2);
  const parts = path.split("/");
  if (parts[1] !== "calendar" || parts[2] === "tasks" || parts[2] === "booking") return undefined;
  if (!query) return undefined;
  const params = new URLSearchParams(query);
  const eventId = params.get("event")?.trim() || undefined;
  const passageId = params.get("passage")?.trim() || undefined;
  if (!eventId && !passageId) return undefined;
  const calendarId = params.get("calendar")?.trim() || undefined;
  const occurrence = params.get("occurrence")?.trim() || params.get("start")?.trim() || undefined;
  const anchor = params.get("anchor") === "1" || Boolean(calendarId) || Boolean(params.get("occurrence")) || Boolean(passageId);
  return {
    ...(calendarId ? { calendarId } : {}),
    ...(eventId ? { eventId } : {}),
    ...(occurrence ? { occurrence } : {}),
    ...(passageId ? { passageId } : {}),
    anchor,
  };
}

/** Finds the visible, non-hidden occurrence matching a `calendarEvent` anchor in the currently loaded window. */
export function findMatchingOccurrence(
  occurrences: readonly Occurrence[],
  target: { calendarId?: string; eventId: string; occurrence?: string },
): Occurrence | undefined {
  const byEvent = occurrences.filter(
    item => !item.hidden && item.event === target.eventId && (!target.calendarId || item.calendar === target.calendarId),
  );
  if (!byEvent.length) return undefined;
  if (!target.occurrence) return byEvent[0];
  return byEvent.find(item => item.start === target.occurrence || item.recurrenceId === target.occurrence);
}

/** Resolves the calendar day to navigate to for a readable event when an anchor omitted `occurrence` or opened on another date. */
export function dateOfCalendarEvent(event: Pick<EventView, "time">, timeZone: TimeZoneId, occurrence?: string): PlainDate | undefined {
  const fromOccurrence = plainDateFromOccurrence(occurrence, timeZone);
  if (fromOccurrence) return fromOccurrence;
  if (event.time.kind === "allDay") return isPlainDate(event.time.start) ? event.time.start : undefined;
  if (event.time.kind === "instant") return plainDateFromOccurrence(event.time.start, timeZone);
  const prefix = event.time.start.slice(0, 10);
  return isPlainDate(prefix) ? prefix : undefined;
}

/**
 * Builds an internal hash href opening Tasks directly on the cited task's list & item
 * with anchor highlighting enabled (Z.17 E.8, E.9).
 */
export function taskAnchorHref(
  anchor: TaskAnchor,
  options?: { passageId?: string },
): string {
  const params = new URLSearchParams();
  params.set("list", anchor.listId);
  params.set("anchor", "1");
  if (options?.passageId) params.set("passage", options.passageId);
  return `#/calendar/tasks/item/${encodeURIComponent(anchor.taskId)}?${params.toString()}`;
}

/** Navigates directly to a `task` anchor in Tasks. */
export function navigateToTaskAnchor(
  anchor: TaskAnchor,
  options?: { passageId?: string },
): string {
  const href = taskAnchorHref(anchor, options);
  if (typeof location !== "undefined") location.hash = href;
  return href;
}

function safeDecodeURIComponent(raw: string): string | undefined {
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded ? decoded : undefined;
  } catch {
    return undefined;
  }
}

/** Parses Tasks route parameters for `task` anchor navigation. */
export function parseTaskAnchorRoute(route: string): TaskAnchorTarget | undefined {
  const [path, query = ""] = route.split("?", 2);
  const parts = path.split("/");
  if (parts[1] !== "calendar" || parts[2] !== "tasks") return undefined;
  const params = new URLSearchParams(query);
  let taskId: string | undefined;
  if (parts[3] === "item" && parts[4]) {
    taskId = safeDecodeURIComponent(parts[4]);
    if (!taskId) return undefined;
  } else {
    taskId = params.get("task")?.trim() || undefined;
  }
  const listId = params.get("list")?.trim() || undefined;
  const passageId = params.get("passage")?.trim() || undefined;
  if (!taskId && !passageId) return undefined;
  const anchor = params.get("anchor") === "1" || Boolean(listId && taskId) || Boolean(passageId);
  return {
    ...(listId ? { listId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(passageId ? { passageId } : {}),
    anchor,
  };
}
