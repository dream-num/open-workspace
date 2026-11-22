import type { Response } from "@open-workspace/calendar-contracts";
import type { TimeZoneId } from "@open-workspace/core/localization";
import { addDays } from "@open-workspace/intl/days";
import { formatRule, parseRule } from "@open-workspace/intl/recurrence";
import { time } from "@open-workspace/intl/time";
import type { StoredEvent } from "./repository.ts";

/*
 * iCalendar, RFC 5545 (GLB-030, GAT-15): what an import keeps of the source's semantics and what it says it could
 * not keep. A start in a zone keeps its zone and local time; a start in UTC keeps UTC as its zone, so its rule repeats
 * as the source meant; a floating time is read in the calendar's zone and says so; an all-day start stays a date.
 * Rules, removed starts and changed occurrences are kept by their RECURRENCE-ID. What has no place here (alarms,
 * outside guests, a second rule) is listed by name, never dropped in silence.
 */

export interface ImportedEvent {
  uid: string;
  /** The local start the occurrence replaces, for a changed occurrence of a series. */
  recurrenceId?: string;
  title: string;
  description?: string;
  location?: string;
  allDay: boolean;
  start: string;
  end: string;
  timeZone?: TimeZoneId;
  rule?: string;
  exdates: string[];
  rdates: string[];
  transparency: "busy" | "free";
  visibility: "default" | "public" | "private";
  cancelled: boolean;
  lost: string[];
}

export interface Parsed { events: ImportedEvent[]; skipped: { uid?: string; reason: string }[] }

interface Property { name: string; params: Record<string, string>; value: string }

function unfold(text: string): string[] {
  return text.replace(/\r\n/g, "\n").replace(/\n[ \t]/g, "").split("\n").filter((line) => line.trim());
}

function property(line: string): Property | undefined {
  // The value starts after the first colon that is not inside a quoted parameter.
  let quoted = false;
  let split = -1;
  for (let index = 0; index < line.length; index++) {
    if (line[index] === "\"") quoted = !quoted;
    else if (line[index] === ":" && !quoted) { split = index; break; }
  }
  if (split < 0) return undefined;
  const [name, ...rest] = line.slice(0, split).split(";");
  const params: Record<string, string> = {};
  for (const part of rest) {
    const at = part.indexOf("=");
    if (at > 0) params[part.slice(0, at).toUpperCase()] = part.slice(at + 1).replace(/^"|"$/g, "");
  }
  return { name: name.toUpperCase(), params, value: line.slice(split + 1) };
}

const unescape = (text: string) => text.replace(/\\[nN]/g, "\n").replace(/\\([,;\\])/g, "$1");
const escape = (text: string) => text.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

/** A DATE or DATE-TIME value as the event will keep it, in the zone its parameters name. */
function readTime(found: Property, calendarZone: TimeZoneId, lost: string[]): { allDay: boolean; value: string; zone?: TimeZoneId } {
  const value = found.value.trim();
  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (date || found.params.VALUE === "DATE") {
    if (!date) throw new Error(`${found.name} ${value} is not a date.`);
    return { allDay: true, value: `${date[1]}-${date[2]}-${date[3]}` };
  }
  const local = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(value);
  if (!local) throw new Error(`${found.name} ${value} is not a date and time.`);
  const text = `${local[1]}-${local[2]}-${local[3]}T${local[4]}:${local[5]}:${local[6]}`;
  if (local[7]) return { allDay: false, value: text, zone: "UTC" };
  if (found.params.TZID) {
    const zone = found.params.TZID.replace(/^\//, "");
    if (!time.isTimeZone(zone)) throw new Error(`The time zone ${found.params.TZID} is not an IANA zone this server knows.`);
    return { allDay: false, value: time.localDateTime(text), zone: time.zone(zone) };
  }
  if (!lost.includes("floating time")) lost.push("floating time");
  return { allDay: false, value: text, zone: calendarZone };
}

/** Reads the VEVENTs of an iCalendar text. An event that cannot be read is skipped with its reason; the others are kept. */
export function parseIcs(text: string, calendarZone: TimeZoneId): Parsed {
  const lines = unfold(text);
  if (!lines.some((line) => /^BEGIN:VCALENDAR$/i.test(line.trim()))) throw new Error("This is not iCalendar: it has no BEGIN:VCALENDAR.");
  const events: ImportedEvent[] = [];
  const skipped: Parsed["skipped"] = [];
  let current: Property[] | undefined;
  let nested = 0;
  let nestedNames: string[] = [];
  for (const line of lines) {
    const found = property(line);
    if (!found) continue;
    if (found.name === "BEGIN" && found.value.toUpperCase() === "VEVENT" && !current) { current = []; nestedNames = []; continue; }
    if (!current) continue;
    if (found.name === "BEGIN") { nested++; nestedNames.push(found.value.toUpperCase()); continue; }
    if (found.name === "END" && nested) { nested--; continue; }
    if (found.name === "END" && found.value.toUpperCase() === "VEVENT") {
      const properties = current;
      current = undefined;
      const uid = properties.find((entry) => entry.name === "UID")?.value;
      try {
        events.push(eventOf(properties, calendarZone, [...new Set(nestedNames)]));
      } catch (error) {
        skipped.push({ ...(uid ? { uid } : {}), reason: error instanceof Error ? error.message : String(error) });
      }
      continue;
    }
    if (!nested) current.push(found);
  }
  return { events, skipped };
}

const KEPT = new Set(["UID", "DTSTAMP", "CREATED", "LAST-MODIFIED", "SEQUENCE", "SUMMARY", "DESCRIPTION", "LOCATION", "DTSTART", "DTEND", "DURATION", "RRULE", "EXDATE", "RDATE", "RECURRENCE-ID", "STATUS", "TRANSP", "CLASS"]);

function eventOf(properties: Property[], calendarZone: TimeZoneId, nested: string[]): ImportedEvent {
  const one = (name: string) => properties.find((entry) => entry.name === name);
  const uid = one("UID")?.value.trim();
  if (!uid) throw new Error("An event without a UID cannot be imported again without being copied twice.");
  const lost: string[] = [...nested];
  const dtstart = one("DTSTART");
  if (!dtstart) throw new Error(`${uid} has no DTSTART.`);
  const start = readTime(dtstart, calendarZone, lost);
  let end: string;
  const dtend = one("DTEND");
  const duration = one("DURATION")?.value.trim();
  if (dtend) {
    const read = readTime(dtend, calendarZone, lost);
    if (read.allDay !== start.allDay) throw new Error(`${uid} starts and ends on different kinds of time.`);
    end = read.zone && start.zone && read.zone !== start.zone ? time.toLocal(time.toInstant(read.value, read.zone, { skipped: "shiftForward", repeated: "earlier" })!, start.zone) : read.value;
  } else if (duration) {
    const found = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(duration);
    if (!found) throw new Error(`${uid} has a DURATION ${duration} that is not understood.`);
    const days = Number(found[1] ?? 0) * 7 + Number(found[2] ?? 0);
    const minutes = Number(found[3] ?? 0) * 60 + Number(found[4] ?? 0);
    if (start.allDay) end = addDays(start.value, Math.max(1, days));
    else {
      const startInstant = time.toInstant(start.value, start.zone!, { skipped: "shiftForward", repeated: "earlier" })!;
      end = time.toLocal(time.addToInstant(startInstant, ((days * 24 * 60) + minutes) * 60_000 + Number(found[5] ?? 0) * 1000), start.zone!);
    }
  } else end = start.allDay ? addDays(start.value, 1) : start.value;
  const rules = properties.filter((entry) => entry.name === "RRULE");
  let rule: string | undefined;
  if (rules.length) {
    try {
      rule = formatRule(parseRule(rules[0].value));
    } catch (error) {
      throw new Error(`${uid} repeats by a rule that cannot be kept: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (rules.length > 1) lost.push("RRULE beyond the first");
  }
  const dates = (name: string) => properties.filter((entry) => entry.name === name).flatMap((entry) => entry.value.split(",").map((value) => {
    const read = readTime({ ...entry, value }, calendarZone, lost);
    // A removed start in another zone than the start's is the same moment, shown on the start's clock.
    return !read.allDay && read.zone && start.zone && read.zone !== start.zone
      ? time.toLocal(time.toInstant(read.value, read.zone, { skipped: "shiftForward", repeated: "earlier" })!, start.zone) : read.value;
  }));
  const recurrence = one("RECURRENCE-ID");
  let recurrenceId: string | undefined;
  if (recurrence) {
    const read = readTime(recurrence, calendarZone, lost);
    recurrenceId = !read.allDay && read.zone && start.zone && read.zone !== start.zone
      ? time.toLocal(time.toInstant(read.value, read.zone, { skipped: "shiftForward", repeated: "earlier" })!, start.zone) : read.value;
  }
  for (const entry of properties) if (!KEPT.has(entry.name) && !lost.includes(entry.name)) lost.push(entry.name);
  const visibility = one("CLASS")?.value.toUpperCase();
  return {
    uid, ...(recurrenceId ? { recurrenceId } : {}),
    title: unescape(one("SUMMARY")?.value ?? ""), ...(one("DESCRIPTION") ? { description: unescape(one("DESCRIPTION")!.value) } : {}),
    ...(one("LOCATION") ? { location: unescape(one("LOCATION")!.value) } : {}),
    allDay: start.allDay, start: start.value, end, ...(start.zone ? { timeZone: start.zone } : {}),
    ...(rule ? { rule } : {}), exdates: dates("EXDATE"), rdates: dates("RDATE"),
    transparency: one("TRANSP")?.value.toUpperCase() === "TRANSPARENT" ? "free" : "busy",
    visibility: visibility === "PRIVATE" || visibility === "CONFIDENTIAL" ? "private" : visibility === "PUBLIC" ? "public" : "default",
    cancelled: one("STATUS")?.value.toUpperCase() === "CANCELLED", lost,
  };
}

const basic = (value: string) => value.replace(/[-:]/g, "");
const partstat: Record<Response, string> = { needsAction: "NEEDS-ACTION", accepted: "ACCEPTED", declined: "DECLINED", tentative: "TENTATIVE" };

/** Folds a content line at 75 octets, as RFC 5545 asks. */
function fold(line: string): string {
  const bytes = new TextEncoder().encode(line);
  if (bytes.length <= 75) return line;
  const parts: string[] = [];
  let current = "";
  let size = 0;
  for (const character of line) {
    const length = new TextEncoder().encode(character).length;
    if (size + length > (parts.length ? 74 : 75)) { parts.push(current); current = ""; size = 0; }
    current += character;
    size += length;
  }
  parts.push(current);
  return parts.join("\r\n ");
}

/** Writes events as an iCalendar text: each zone by its IANA id, all-day starts as dates, changed occurrences by RECURRENCE-ID. */
export function writeIcs(events: StoredEvent[], name: string, now: string): string {
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Open Workspace//Calendar//EN", "CALSCALE:GREGORIAN", `X-WR-CALNAME:${escape(name)}`];
  const stamp = basic(now).replace(/\.\d+Z$/, "Z");
  const when = (name: string, event: StoredEvent, value: string) => event.allDay ? `${name};VALUE=DATE:${basic(value)}` : `${name};TZID=${event.timeZone}:${basic(value)}`;
  const uidOf = (event: StoredEvent) => event.source?.uid ?? `${event.id}@open-workspace`;
  const byId = new Map(events.map((event) => [event.id, event]));
  for (const event of events) {
    const series = event.seriesId ? byId.get(event.seriesId) : undefined;
    if (event.seriesId && !series) continue;
    lines.push("BEGIN:VEVENT", `UID:${series ? uidOf(series) : uidOf(event)}`, `DTSTAMP:${stamp}`);
    if (event.recurrenceId) lines.push(when("RECURRENCE-ID", event, event.recurrenceId));
    lines.push(when("DTSTART", event, event.start), when("DTEND", event, event.end));
    if (event.recurrence) {
      lines.push(`RRULE:${event.recurrence.rule}`);
      for (const value of event.recurrence.exdates ?? []) lines.push(when("EXDATE", event, value));
      for (const value of event.recurrence.rdates ?? []) lines.push(when("RDATE", event, value));
    }
    lines.push(`SUMMARY:${escape(event.title)}`);
    if (event.description) lines.push(`DESCRIPTION:${escape(event.description)}`);
    if (event.location) lines.push(`LOCATION:${escape(event.location)}`);
    lines.push(`TRANSP:${event.transparency === "free" ? "TRANSPARENT" : "OPAQUE"}`);
    if (event.visibility !== "default") lines.push(`CLASS:${event.visibility === "private" ? "PRIVATE" : "PUBLIC"}`);
    lines.push(`STATUS:${event.status === "cancelled" ? "CANCELLED" : "CONFIRMED"}`);
    const email = (id: string) => event.attendees.find((attendee) => attendee.id === id)?.email;
    if (event.attendees.length) {
      lines.push(`ORGANIZER;CN=${escape(event.organizer.name)}:${email(event.organizer.id) ? `mailto:${email(event.organizer.id)}` : `urn:open-workspace:user:${event.organizer.id}`}`);
      for (const attendee of event.attendees) {
        lines.push(`ATTENDEE;CN=${escape(attendee.name)};PARTSTAT=${partstat[attendee.response]}:${attendee.email ? `mailto:${attendee.email}` : `urn:open-workspace:user:${attendee.id}`}`);
      }
    }
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return `${lines.map(fold).join("\r\n")}\r\n`;
}
