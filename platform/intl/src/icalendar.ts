import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { Instant, LocalDateTime, PlainDate } from "@open-workspace/core/localization";
import { parseRecurrence, type EventSeries, type EventTime, type SeriesOverride } from "./recurrence.ts";
import {
  addDays, epochMilliseconds, icalendarDstPolicy, instant, localDateTime, localFromMilliseconds, localMilliseconds, parseLocalDateTime, parsePlainDate, plainDate,
  type ITimeService,
} from "./time.ts";

/*
 * Events as calendars exchange them: RFC 5545's VEVENT, read into the time types and written back (GLB-029 to
 * GLB-031). What the source said decides: a date stays a date with its exclusive end, a time with a TZID stays a
 * local time in that zone with RFC 5545's reading of skipped and repeated hours, a time with a Z stays an instant,
 * and a time with neither stays floating. A rule is kept as it was written, and so is every property this does not
 * model, so that writing an event back loses nothing. Where something cannot be kept as it was, the difference is
 * listed for the person; nothing is quietly replaced by this workspace's own defaults.
 *
 * Limits: a zone is taken by its IANA name (RFC 7809), so a VTIMEZONE in the source is not read and none is written;
 * a TZID that is no IANA zone leaves the time floating with the name kept and the difference listed.
 */

export interface CalendarProperty { name: string; params: Record<string, string>; value: string }
export interface CalendarComponent { name: string; properties: CalendarProperty[]; components: CalendarComponent[] }

function invalid(message: string): never {
  throw new WorkspaceError("invalid_input", message);
}

/** Reads iCalendar text into its components, lines unfolded. The values are left as they were written. */
export function parseICalendar(text: string): CalendarComponent[] {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n[ \t]/g, "").split("\n").filter((line) => line.trim() !== "");
  const root: CalendarComponent = { name: "", properties: [], components: [] };
  const stack = [root];
  for (const line of lines) {
    // The name and its parameters end at the first colon outside quotes.
    let colon = -1, quoted = false;
    for (let index = 0; index < line.length; index++) {
      if (line[index] === "\"") quoted = !quoted;
      else if (line[index] === ":" && !quoted) { colon = index; break; }
    }
    if (colon < 1) invalid(`"${line.slice(0, 40)}" is not a line of iCalendar: it has no name before a colon.`);
    const [name = "", ...rest] = line.slice(0, colon).match(/(?:[^;"]|"[^"]*")+/g) ?? [];
    const value = line.slice(colon + 1);
    const upper = name.toUpperCase();
    if (upper === "BEGIN") { const component = { name: value.toUpperCase(), properties: [], components: [] }; stack[stack.length - 1].components.push(component); stack.push(component); continue; }
    if (upper === "END") { if (stack.length < 2 || stack.pop()!.name !== value.toUpperCase()) invalid(`END:${value} closes nothing that is open.`); continue; }
    const params: Record<string, string> = {};
    for (const param of rest) { const at = param.indexOf("="); if (at > 0) params[param.slice(0, at).toUpperCase()] = param.slice(at + 1).replace(/^"(.*)"$/, "$1"); }
    stack[stack.length - 1].properties.push({ name: upper, params, value });
  }
  if (stack.length !== 1) invalid(`${stack[stack.length - 1].name} is opened and never closed.`);
  return root.components;
}

const encoder = new TextEncoder();
/** One content line, folded so that no line is longer than 75 octets and no character is cut in two. */
function fold(line: string): string {
  const out: string[] = [];
  let current = "", size = 0;
  for (const character of line) {
    const bytes = encoder.encode(character).length;
    if (size + bytes > (out.length ? 74 : 75)) { out.push(current); current = ""; size = 0; }
    current += character;
    size += bytes;
  }
  out.push(current);
  return out.join("\r\n ");
}
const paramText = (value: string) => /[:;,]/.test(value) ? `"${value}"` : value;
const line = ({ name, params, value }: CalendarProperty) => fold(`${name}${Object.entries(params).map(([key, param]) => `;${key}=${paramText(param)}`).join("")}:${value}`);

export function writeICalendar(component: CalendarComponent): string {
  const lines: string[] = [];
  const write = (part: CalendarComponent) => {
    lines.push(`BEGIN:${part.name}`);
    for (const property of part.properties) lines.push(line(property));
    for (const child of part.components) write(child);
    lines.push(`END:${part.name}`);
  };
  write(component);
  return `${lines.join("\r\n")}\r\n`;
}

const escapeText = (value: string) => value.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const unescapeText = (value: string) => value.replace(/\\([\\;,nN])/g, (_, character: string) => character === "n" || character === "N" ? "\n" : character);

const compactDate = (date: PlainDate) => date.replace(/-/g, "");
const compactLocal = (local: LocalDateTime) => localDateTime(parseLocalDateTime(local)).replace(/[-:]/g, "").slice(0, 15);
const compactInstant = (at: Instant) => `${instant(epochMilliseconds(at)).replace(/[-:]/g, "").slice(0, 15)}Z`;
const dateFrom = (text: string): PlainDate => plainDate(parsePlainDate(`${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`));
const localFrom = (text: string): LocalDateTime => localDateTime(parseLocalDateTime(`${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}T${text.slice(9, 11)}:${text.slice(11, 13)}:${text.slice(13, 15)}`));

/** A value of DATE or DATE-TIME, by what it is: a date, an instant, a local time in a named zone, or a floating local time. */
type Moment = { kind: "date"; date: PlainDate } | { kind: "instant"; instant: Instant } | { kind: "local"; local: LocalDateTime; tzid?: string };
function moment(property: CalendarProperty, value = property.value): Moment {
  const text = value.trim();
  if (/^\d{8}$/.test(text)) return { kind: "date", date: dateFrom(text) };
  if (/^\d{8}T\d{6}Z$/.test(text)) return { kind: "instant", instant: instant(localMilliseconds(localFrom(text))) };
  if (/^\d{8}T\d{6}$/.test(text)) return { kind: "local", local: localFrom(text), ...(property.params.TZID ? { tzid: property.params.TZID } : {}) };
  return invalid(`${property.name}:${value} is not a date or a date and time as RFC 5545 writes them.`);
}

/** An RFC 5545 duration, such as PT1H30M or P1D, in days and milliseconds: a day is a day on the calendar, not 24 hours. */
function duration(text: string): { days: number; ms: number } {
  const match = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(text.trim());
  if (!match || match[1] === "-") invalid(`DURATION:${text} is not a length of time an event can have.`);
  return { days: Number(match[2] ?? 0) * 7 + Number(match[3] ?? 0), ms: Number(match[4] ?? 0) * 3_600_000 + Number(match[5] ?? 0) * 60_000 + Number(match[6] ?? 0) * 1000 };
}

/** An event read from iCalendar: its times and series, and beside them everything else the source said, as it was written. */
export interface CalendarEvent {
  series: EventSeries;
  summary?: string;
  /** The name of a zone the source used that is no IANA zone here. The event's times are floating until someone chooses one. */
  sourceTimeZone?: string;
  /** Properties this does not model, in their order: written back unchanged. */
  kept?: CalendarProperty[];
  /** Components inside the event, such as alarms: written back unchanged. */
  keptComponents?: CalendarComponent[];
}
/** Something of the source that could not be kept exactly as it was, said so that a person can decide. */
export interface CalendarDifference {
  uid: string;
  code: "time_zone_unknown" | "recurrence_not_expanded" | "end_zone_converted" | "range_not_applied" | "period_dropped" | "event_skipped";
  message: string;
}

const MODELED = new Set(["UID", "DTSTART", "DTEND", "DURATION", "RRULE", "EXDATE", "RDATE", "RECURRENCE-ID", "SUMMARY"]);

/**
 * Reads the events of iCalendar text. Each keeps its kind of time, its zone, its rule, its exceptions and its id;
 * `differences` lists what could not be kept as written. Nothing is invented: an event whose zone is unknown is not
 * moved into the reader's zone, and a rule this cannot expand is kept and named, not run as a simpler one.
 */
export function importICalendar(text: string, time: ITimeService): { events: CalendarEvent[]; differences: CalendarDifference[] } {
  const differences: CalendarDifference[] = [];
  const components = parseICalendar(text).flatMap((calendar) => calendar.name === "VCALENDAR" ? calendar.components : [calendar]).filter((component) => component.name === "VEVENT");
  const byUid = new Map<string, CalendarComponent[]>();
  for (const component of components) {
    const uid = component.properties.find((property) => property.name === "UID")?.value;
    if (!uid) { differences.push({ uid: "", code: "event_skipped", message: "An event without a UID was left out: nothing could tell it from another when it comes again." }); continue; }
    byUid.set(uid, [...byUid.get(uid) ?? [], component]);
  }

  const events: CalendarEvent[] = [];
  for (const [uid, group] of byUid) {
    const one = (component: CalendarComponent, name: string) => component.properties.find((property) => property.name === name);
    const master = group.find((component) => !one(component, "RECURRENCE-ID"));
    if (!master || !one(master, "DTSTART")) {
      differences.push({ uid, code: "event_skipped", message: `${uid} was left out: it has changed occurrences and no event they belong to, or no start.` });
      continue;
    }
    let sourceTimeZone: string | undefined;
    /** The time of a component, in the kind its start has. */
    const timeOf = (component: CalendarComponent): EventTime => {
      const startProperty = one(component, "DTSTART")!;
      const start = moment(startProperty);
      const endProperty = one(component, "DTEND");
      const length = one(component, "DURATION") ? duration(one(component, "DURATION")!.value) : undefined;
      if (start.kind === "date") {
        const end = endProperty ? moment(endProperty) : undefined;
        // Without an end a date event lasts its one day (RFC 5545, 3.6.1).
        return { kind: "allDay", start: start.date, end: end?.kind === "date" ? end.date : addDays(start.date, length ? Math.max(1, length.days) : 1) };
      }
      const after = (ms: number) => ms + (length ? length.days * 86_400_000 + length.ms : 0);
      if (start.kind === "instant") {
        const end = endProperty ? moment(endProperty) : undefined;
        const endMs = end?.kind === "instant" ? epochMilliseconds(end.instant) : after(epochMilliseconds(start.instant));
        return { kind: "instant", start: start.instant, end: instant(endMs) };
      }
      const zone = start.tzid && time.isZone(start.tzid) ? start.tzid : undefined;
      if (start.tzid && !zone) {
        sourceTimeZone = start.tzid;
        if (!differences.some((entry) => entry.uid === uid && entry.code === "time_zone_unknown")) {
          differences.push({ uid, code: "time_zone_unknown", message: `"${start.tzid}" is not an IANA time zone. The times are kept as written, without a zone, until one is chosen; they were not moved into yours.` });
        }
      }
      let endLocal = localFromMilliseconds(after(localMilliseconds(start.local)));
      const end = endProperty ? moment(endProperty) : undefined;
      if (end?.kind === "local") {
        endLocal = end.local;
        if (zone && end.tzid && end.tzid !== zone && time.isZone(end.tzid)) {
          // One event has one zone here: the end is the same instant, shown on the start's wall clock.
          endLocal = time.toLocal(time.toInstant(end.local, end.tzid, icalendarDstPolicy).instant!, zone);
          differences.push({ uid, code: "end_zone_converted", message: `The end was written in ${end.tzid} and is kept as the same moment in ${zone}, the zone of the start.` });
        }
      } else if (end?.kind === "instant" && zone) endLocal = time.toLocal(end.instant, zone);
      return zone ? { kind: "zoned", start: start.local, end: endLocal, timeZone: zone, dst: { ...icalendarDstPolicy } } : { kind: "floating", start: start.local, end: endLocal };
    };
    const series: EventSeries = { uid, time: timeOf(master) };
    /** A start as the series names its occurrences: a date, a local time or an instant, by the series' kind. */
    const idOf = (property: CalendarProperty, value = property.value): string => {
      const at = moment(property, value);
      if (series.time.kind === "allDay") return at.kind === "date" ? at.date : at.kind === "local" ? at.local.slice(0, 10) : at.instant.slice(0, 10);
      if (series.time.kind === "instant") return at.kind === "instant" ? at.instant : invalid(`${property.name} of ${uid} is not in UTC, as its event is.`);
      if (at.kind === "local") return at.local;
      if (at.kind === "instant" && series.time.kind === "zoned") return time.toLocal(at.instant, series.time.timeZone);
      return invalid(`${property.name} of ${uid} does not name a time of its event.`);
    };

    const rule = one(master, "RRULE")?.value;
    if (rule) {
      series.recurrence = rule;
      try { parseRecurrence(rule, series.time.kind); } catch (problem) {
        if (!isWorkspaceError(problem)) throw problem;
        differences.push({ uid, code: "recurrence_not_expanded", message: `The rule ${rule} is kept as written and its occurrences are not shown: ${problem.message}` });
      }
    }
    for (const name of ["EXDATE", "RDATE"] as const) {
      const ids: string[] = [];
      for (const property of master.properties.filter((entry) => entry.name === name)) {
        if (property.params.VALUE === "PERIOD") { differences.push({ uid, code: "period_dropped", message: "An RDATE given as a period is not kept: its start and length cannot be an occurrence of this event's own length." }); continue; }
        for (const value of property.value.split(",")) ids.push(idOf(property, value));
      }
      if (ids.length) series[name === "EXDATE" ? "exdates" : "rdates"] = ids;
    }
    const overrides: SeriesOverride[] = [];
    for (const component of group) {
      const recurrence = one(component, "RECURRENCE-ID");
      if (!recurrence) continue;
      if (recurrence.params.RANGE) differences.push({ uid, code: "range_not_applied", message: "A change written for one occurrence and all after it is applied to that occurrence only." });
      const recurrenceId = idOf(recurrence);
      if (one(component, "STATUS")?.value.toUpperCase() === "CANCELLED") overrides.push({ recurrenceId, cancelled: true });
      else if (one(component, "DTSTART")) {
        const changed = timeOf(component);
        if (changed.kind === series.time.kind) overrides.push({ recurrenceId, time: changed });
        else differences.push({ uid, code: "event_skipped", message: `The changed occurrence ${recurrenceId} has another kind of time than its event and was left out.` });
      }
    }
    if (overrides.length) series.overrides = overrides;
    const summary = one(master, "SUMMARY")?.value;
    const kept = master.properties.filter((property) => !MODELED.has(property.name));
    events.push({
      series, ...(summary !== undefined ? { summary: unescapeText(summary) } : {}), ...(sourceTimeZone ? { sourceTimeZone } : {}),
      ...(kept.length ? { kept } : {}), ...(master.components.length ? { keptComponents: master.components } : {}),
    });
  }
  return { events, differences };
}

/** The start and end of a time as iCalendar's properties. */
function timeProperties(at: EventTime, sourceTimeZone?: string): CalendarProperty[] {
  if (at.kind === "allDay") {
    return [{ name: "DTSTART", params: { VALUE: "DATE" }, value: compactDate(at.start) }, { name: "DTEND", params: { VALUE: "DATE" }, value: compactDate(at.end) }];
  }
  if (at.kind === "instant") return [{ name: "DTSTART", params: {}, value: compactInstant(at.start) }, { name: "DTEND", params: {}, value: compactInstant(at.end) }];
  const zone = at.kind === "zoned" ? at.timeZone : sourceTimeZone;
  const params: Record<string, string> = zone ? { TZID: zone } : {};
  return [{ name: "DTSTART", params, value: compactLocal(at.start) }, { name: "DTEND", params: { ...params }, value: compactLocal(at.end) }];
}

/**
 * Writes events as one VCALENDAR. A date is written as a date with its exclusive end, a zoned time with its TZID, an
 * instant with a Z; rules, exceptions and kept properties go out as they came in. `stamp` is when this was written
 * (DTSTAMP), for events that bring none.
 */
export function exportICalendar(events: CalendarEvent[], options: { productId: string; stamp: Instant }): string {
  const calendar: CalendarComponent = {
    name: "VCALENDAR", properties: [{ name: "VERSION", params: {}, value: "2.0" }, { name: "PRODID", params: {}, value: options.productId }], components: [],
  };
  for (const event of events) {
    const { series } = event;
    const stamp = event.kept?.find((property) => property.name === "DTSTAMP") ?? { name: "DTSTAMP", params: {}, value: compactInstant(options.stamp) };
    const idProperty = (name: string, id: string): CalendarProperty => {
      const kind = series.time.kind;
      if (kind === "allDay") return { name, params: { VALUE: "DATE" }, value: compactDate(id) };
      if (kind === "instant") return { name, params: {}, value: compactInstant(id) };
      const zone = series.time.kind === "zoned" ? series.time.timeZone : event.sourceTimeZone;
      return { name, params: zone ? { TZID: zone } : {}, value: compactLocal(id) };
    };
    calendar.components.push({
      name: "VEVENT",
      properties: [
        { name: "UID", params: {}, value: series.uid }, stamp, ...timeProperties(series.time, event.sourceTimeZone),
        ...(series.recurrence ? [{ name: "RRULE", params: {}, value: series.recurrence.replace(/^RRULE:/i, "") }] : []),
        ...(series.exdates ?? []).map((id) => idProperty("EXDATE", id)), ...(series.rdates ?? []).map((id) => idProperty("RDATE", id)),
        ...(event.summary !== undefined ? [{ name: "SUMMARY", params: {}, value: escapeText(event.summary) }] : []),
        ...(event.kept ?? []).filter((property) => property.name !== "DTSTAMP"),
      ],
      components: event.keptComponents ?? [],
    });
    for (const override of series.overrides ?? []) {
      calendar.components.push({
        name: "VEVENT",
        properties: [
          { name: "UID", params: {}, value: series.uid }, stamp, idProperty("RECURRENCE-ID", override.recurrenceId),
          ...(override.time ? timeProperties(override.time, event.sourceTimeZone) : [idProperty("DTSTART", override.recurrenceId)]),
          ...(override.cancelled ? [{ name: "STATUS", params: {}, value: "CANCELLED" }] : []),
          ...(event.summary !== undefined ? [{ name: "SUMMARY", params: {}, value: escapeText(event.summary) }] : []),
        ],
        components: [],
      });
    }
  }
  return writeICalendar(calendar);
}

/*
 * Scheduling messages (iTIP, RFC 5546) for invitations sent by mail (G7). A request, a cancellation or a reply is one
 * VCALENDAR with its METHOD; an occurrence of a repeating event is named by RECURRENCE-ID in the series' own terms, so
 * that a mail program changes, cancels or answers that occurrence only. Times are written in the event's own zone,
 * as everywhere here, and each program shows them on its reader's clock.
 */

/** Where someone stands with an invitation (RFC 5545, 3.2.12), for the values a person answers with and the one before. */
export type ItipPartstat = "NEEDS-ACTION" | "ACCEPTED" | "DECLINED" | "TENTATIVE";
export interface ItipParty { address: string; name?: string; partstat?: ItipPartstat }
export interface ItipMessage {
  method: "REQUEST" | "CANCEL" | "REPLY";
  productId: string;
  stamp: Instant;
  series: EventSeries;
  /** One occurrence only, by the start its rule gave it, in the series' terms. Absent: the whole event. */
  recurrenceId?: string;
  /** The time of that occurrence as it is now, which a changed occurrence no longer has from its rule. */
  time?: EventTime;
  /** Increases with each change a recipient should take over an earlier one (RFC 5545, 3.8.7.4). */
  sequence: number;
  summary?: string;
  description?: string;
  location?: string;
  organizer: ItipParty;
  attendees: ItipParty[];
  sourceTimeZone?: string;
}

const mailto = (address: string) => `mailto:${address}`;
const partyParams = (party: ItipParty, attendee: boolean, method: ItipMessage["method"]): Record<string, string> => ({
  ...(party.name ? { CN: party.name.replace(/"/g, "'") } : {}),
  ...(attendee ? { ROLE: "REQ-PARTICIPANT", PARTSTAT: party.partstat ?? "NEEDS-ACTION", ...(method === "REQUEST" && !party.partstat ? { RSVP: "TRUE" } : {}) } : {}),
});

/** One scheduling message as iCalendar text: a request, a cancellation or a reply, for a whole event or one occurrence. */
export function writeItip(message: ItipMessage): string {
  const { series } = message;
  const idProperty = (name: string, id: string): CalendarProperty => {
    const kind = series.time.kind;
    if (kind === "allDay") return { name, params: { VALUE: "DATE" }, value: compactDate(id) };
    if (kind === "instant") return { name, params: {}, value: compactInstant(id) };
    const zone = series.time.kind === "zoned" ? series.time.timeZone : message.sourceTimeZone;
    return { name, params: zone ? { TZID: zone } : {}, value: compactLocal(id) };
  };
  const common = (): CalendarProperty[] => [
    ...(message.summary !== undefined ? [{ name: "SUMMARY", params: {}, value: escapeText(message.summary) }] : []),
    ...(message.description ? [{ name: "DESCRIPTION", params: {}, value: escapeText(message.description) }] : []),
    ...(message.location ? [{ name: "LOCATION", params: {}, value: escapeText(message.location) }] : []),
    { name: "ORGANIZER", params: partyParams(message.organizer, false, message.method), value: mailto(message.organizer.address) },
    ...message.attendees.map((party) => ({ name: "ATTENDEE", params: partyParams(party, true, message.method), value: mailto(party.address) })),
    ...(message.method === "CANCEL" ? [{ name: "STATUS", params: {}, value: "CANCELLED" }] : []),
  ];
  const head = (): CalendarProperty[] => [
    { name: "UID", params: {}, value: series.uid }, { name: "DTSTAMP", params: {}, value: compactInstant(message.stamp) },
    { name: "SEQUENCE", params: {}, value: String(Math.max(0, Math.floor(message.sequence))) },
  ];
  const components: CalendarComponent[] = [];
  if (message.recurrenceId !== undefined) {
    components.push({
      name: "VEVENT", components: [],
      properties: [...head(), idProperty("RECURRENCE-ID", message.recurrenceId),
        ...(message.time ? timeProperties(message.time, message.sourceTimeZone) : [idProperty("DTSTART", message.recurrenceId)]), ...common()],
    });
  } else {
    components.push({
      name: "VEVENT", components: [],
      properties: [
        ...head(), ...timeProperties(message.time ?? series.time, message.sourceTimeZone),
        ...(series.recurrence ? [{ name: "RRULE", params: {}, value: series.recurrence.replace(/^RRULE:/i, "") }] : []),
        ...(series.exdates ?? []).map((id) => idProperty("EXDATE", id)), ...(series.rdates ?? []).map((id) => idProperty("RDATE", id)), ...common(),
      ],
    });
    // A request for the whole event carries its occurrences changed one by one, each by its RECURRENCE-ID (RFC 5546, 3.2.2).
    if (message.method === "REQUEST") {
      for (const override of series.overrides ?? []) {
        if (!override.time || override.cancelled) continue;
        components.push({ name: "VEVENT", components: [], properties: [...head(), idProperty("RECURRENCE-ID", override.recurrenceId), ...timeProperties(override.time, message.sourceTimeZone), ...common()] });
      }
    }
  }
  return writeICalendar({
    name: "VCALENDAR", components,
    properties: [{ name: "VERSION", params: {}, value: "2.0" }, { name: "PRODID", params: {}, value: message.productId }, { name: "METHOD", params: {}, value: message.method }],
  });
}

/** A date, an instant, or a local time with the zone it was written in, as a RECURRENCE-ID gives it. */
export type ItipMoment = { date: PlainDate } | { instant: Instant } | { local: LocalDateTime; timeZone?: string };
export interface ItipEvent {
  uid: string;
  sequence?: number;
  recurrenceId?: ItipMoment;
  status?: string;
  organizer?: string;
  attendees: { address: string; name?: string; partstat?: string }[];
}

const addressOf = (value: string) => value.trim().replace(/^mailto:/i, "").toLowerCase();

/** Reads a scheduling message: its method and, for each VEVENT, what names it and who answers what. */
export function readItip(text: string): { method?: string; events: ItipEvent[] } {
  const calendars = parseICalendar(text);
  const method = calendars.find((calendar) => calendar.name === "VCALENDAR")?.properties.find((property) => property.name === "METHOD")?.value.trim().toUpperCase();
  const events: ItipEvent[] = [];
  for (const component of calendars.flatMap((calendar) => calendar.name === "VCALENDAR" ? calendar.components : [calendar]).filter((entry) => entry.name === "VEVENT")) {
    const one = (name: string) => component.properties.find((property) => property.name === name);
    const uid = one("UID")?.value.trim();
    if (!uid) invalid("A scheduling message names its event by UID, and this one has none.");
    const recurrence = one("RECURRENCE-ID");
    let recurrenceId: ItipMoment | undefined;
    if (recurrence) {
      const at = moment(recurrence);
      recurrenceId = at.kind === "date" ? { date: at.date } : at.kind === "instant" ? { instant: at.instant } : { local: at.local, ...(at.tzid ? { timeZone: at.tzid } : {}) };
    }
    const sequence = one("SEQUENCE") ? Number(one("SEQUENCE")!.value) : undefined;
    events.push({
      uid, ...(sequence !== undefined && Number.isFinite(sequence) ? { sequence } : {}), ...(recurrenceId ? { recurrenceId } : {}),
      ...(one("STATUS") ? { status: one("STATUS")!.value.trim().toUpperCase() } : {}), ...(one("ORGANIZER") ? { organizer: addressOf(one("ORGANIZER")!.value) } : {}),
      attendees: component.properties.filter((property) => property.name === "ATTENDEE").map((property) => ({
        address: addressOf(property.value), ...(property.params.CN ? { name: property.params.CN } : {}), ...(property.params.PARTSTAT ? { partstat: property.params.PARTSTAT.toUpperCase() } : {}),
      })),
    });
  }
  return { ...(method ? { method } : {}), events };
}

/**
 * The occurrence a RECURRENCE-ID names, in the series' own terms: a date for an all-day series, an instant for one in
 * UTC, else the local time on the series' wall clock. A time written in another zone is the same moment there.
 */
export function occurrenceIdOf(series: EventSeries, at: ItipMoment, time: ITimeService): string {
  const kind = series.time.kind;
  const toInstant = (local: LocalDateTime, zone: string) => time.toInstant(local, zone, icalendarDstPolicy).instant ?? invalid(`${local} does not exist in ${zone}.`);
  if (kind === "allDay") return "date" in at ? at.date : "local" in at ? at.local.slice(0, 10) : at.instant.slice(0, 10);
  if ("date" in at) return invalid("RECURRENCE-ID names a date, and this event's occurrences have times.");
  if (kind === "instant") {
    if ("instant" in at) return instant(epochMilliseconds(at.instant));
    return at.timeZone && time.isZone(at.timeZone) ? instant(epochMilliseconds(toInstant(at.local, at.timeZone))) : invalid("RECURRENCE-ID names a local time, and this event's occurrences are instants.");
  }
  const own = series.time.kind === "zoned" ? series.time.timeZone : undefined;
  if ("instant" in at) return own ? time.toLocal(at.instant, own) : invalid("RECURRENCE-ID names an instant, and this event is on each reader's own clock.");
  const local = localDateTime(parseLocalDateTime(at.local));
  if (!own || !at.timeZone || at.timeZone === own || !time.isZone(at.timeZone)) return local;
  return time.toLocal(toInstant(local, at.timeZone), own);
}
