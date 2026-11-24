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
      try { parseRecurrence(rule); } catch (problem) {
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
