import { WorkspaceError } from "@open-workspace/core/errors";
import type { TimeZoneId } from "@open-workspace/core/localization";
import { exportICalendar, importICalendar } from "@open-workspace/intl/icalendar";
import type { EventSeries, EventTime } from "@open-workspace/intl/recurrence";
import { icalendarDstPolicy, instant, isPlainDate, type ITimeService } from "@open-workspace/intl/time";
import type { GoogleChange, GoogleDate } from "./providers/google-meetings.ts";
import type { EventRecord } from "./repository.ts";

export function googleTime(time: ITimeService, start?: GoogleDate, end?: GoogleDate, fallback = "UTC"): EventTime {
  if (start?.date && end?.date && isPlainDate(start.date) && isPlainDate(end.date)) return { kind: "allDay", start: start.date, end: end.date };
  if (!start?.dateTime || !end?.dateTime) throw new WorkspaceError("invalid_input", "Google event has an incomplete time interval.");
  const zone = (start.timeZone || fallback) as TimeZoneId;
  const startsAt = instant(Date.parse(start.dateTime)), endsAt = instant(Date.parse(end.dateTime));
  if (!time.isZone(zone)) return { kind: "instant", start: startsAt, end: endsAt };
  return { kind: "zoned", start: time.toLocal(startsAt, zone), end: time.toLocal(endsAt, zone), timeZone: zone, dst: icalendarDstPolicy };
}

export function googleDates(time: ITimeService, value: EventTime, fallback: TimeZoneId): { start: GoogleDate; end: GoogleDate } {
  if (value.kind === "allDay") return { start: { date: value.start }, end: { date: value.end } };
  if (value.kind === "instant") return { start: { dateTime: value.start, timeZone: "UTC" }, end: { dateTime: value.end, timeZone: "UTC" } };
  const timeZone = value.kind === "zoned" ? value.timeZone : fallback;
  const dst = value.kind === "zoned" ? value.dst : icalendarDstPolicy;
  const start = time.toInstant(value.start, timeZone, dst).instant;
  const end = time.toInstant(value.end, timeZone, dst).instant;
  if (!start || !end) throw new WorkspaceError("invalid_input", "The Google meeting needs a valid start and end in its time zone.");
  return { start: { dateTime: start, timeZone }, end: { dateTime: end, timeZone } };
}

const calendarFormat = { productId: "Open Workspace", stamp: "1970-01-01T00:00:00Z" } as const;

export function googleRecurrence(time: ITimeService, event: GoogleChange, when: EventTime): Pick<EventSeries, "recurrence" | "exdates" | "rdates"> {
  const lines = event.recurrence ?? [];
  if (!lines.length) return {};
  if (lines.some(line => /[\r\n]/.test(line) || !/^(?:RRULE|RDATE|EXDATE)[:;]/.test(line)) || lines.filter(line => line.startsWith("RRULE:")).length > 1) {
    throw new WorkspaceError("precondition_failed", "This Google recurrence cannot be represented on the private calendar.", { detail: { googleMeetingIssue: "recurrence" } });
  }
  const template = exportICalendar([{ series: { uid: "meeting", time: when } }], calendarFormat);
  const parsed = importICalendar(template.replace("END:VEVENT", () => [...lines, "END:VEVENT"].join("\r\n")), time);
  if (parsed.differences.length || !parsed.events.length) throw new WorkspaceError("precondition_failed", "This Google recurrence needs an unsupported calendar rule.", { detail: { googleMeetingIssue: "recurrence" } });
  const { recurrence, rdates, exdates } = parsed.events[0].series;
  return { recurrence, rdates, exdates };
}

export function googleRecurrenceLines(series: EventSeries): string[] {
  const text = exportICalendar([{ series: { ...series, overrides: undefined } }], calendarFormat);
  return text.replace(/\r\n[ \t]/g, "").split(/\r?\n/).filter(line => /^(?:RRULE|RDATE|EXDATE)[:;]/.test(line));
}

export function originalId(time: ITimeService, start: GoogleDate, series: EventTime) {
  if (start.date) return start.date;
  if (!start.dateTime) throw new WorkspaceError("invalid_input", "Google recurrence exception has no original start.");
  const at = instant(Date.parse(start.dateTime));
  return series.kind === "zoned" ? time.toLocal(at, series.timeZone) : at;
}

export function googleGuests(event: GoogleChange, prior?: NonNullable<EventRecord["googleMeeting"]>["guests"]) {
  const returned = (event.attendees ?? []).map(guest => ({
    email: guest.email, name: guest.displayName, response: guest.responseStatus ?? "needsAction", self: guest.self,
  }));
  const emails = new Set(returned.map(g => g.email.toLowerCase()));
  const previous = event.attendeesOmitted ? (prior ?? []).filter(g => !emails.has(g.email.toLowerCase())) : [];
  return [...previous, ...returned];
}

export function googleJoinUrl(event: GoogleChange) {
  const url = event.conferenceData?.entryPoints?.find(entry => entry.entryPointType === "video")?.uri ?? event.hangoutLink;
  return url && /^https:\/\//i.test(url) ? url : undefined;
}

export function googleMetadata(event: GoogleChange, prior?: EventRecord["googleMeeting"]): NonNullable<EventRecord["googleMeeting"]> {
  const url = googleJoinUrl(event);
  return {
    organizer: Boolean(event.organizer?.self),
    ...(event.attendeesOmitted && { guestsIncomplete: true }),
    ...(url && { joinUrl: url }),
    guests: googleGuests(event, prior?.guests),
    ...(prior?.instances ? { instances: prior.instances } : {}),
  };
}
