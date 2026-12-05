import { createHash } from "node:crypto";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { EXPORT_IMPORT_MAX_ICS_BYTES, EXPORT_IMPORT_MAX_ICS_EVENTS } from "@open-workspace/core/export-import";
import type { Instant, LocalDateTime, PlainDate } from "@open-workspace/core/localization";
import type { CalendarComponent, CalendarProperty } from "@open-workspace/intl/icalendar";
import { parseRecurrence, type EventSeries, type EventTime, type SeriesOverride } from "@open-workspace/intl/recurrence";
import {
  addDays,
  epochMilliseconds,
  icalendarDstPolicy,
  instant,
  localDateTime,
  localFromMilliseconds,
  localMilliseconds,
  parseLocalDateTime,
  parsePlainDate,
  plainDate,
  type ITimeService,
} from "@open-workspace/intl/time";

/*
 * Linear-time, bounded RFC 5545 iCalendar (.ics) parser (BP53).
 *
 * Features:
 * - Strict size bound (default 10 MiB) and event count bound (default 5,000 VEVENTs).
 * - Linear-time line unfolding (`CRLF + space/tab` and `LF + space/tab`) with zero backtracking regexes (no ReDoS).
 * - Parses VEVENT blocks: UID (with deterministic SHA-256 fallback if absent), SUMMARY, DESCRIPTION, LOCATION,
 *   DTSTART / DTEND / DURATION (UTC `Z`, floating local time, IANA or Windows/Feishu/DingTalk `TZID=...`,
 *   and `VALUE=DATE` all-day events), RRULE, EXDATE, RDATE, RECURRENCE-ID overrides, ATTENDEE (mailto + CN),
 *   TRANSP, CLASS, and preserves unknown properties and nested VALARM components.
 */

export interface IcsParseLimits {
  maxBytes?: number;
  maxEvents?: number;
}

export interface ParsedIcsAttendee {
  email: string;
  name?: string;
}

export interface ParsedIcsEvent {
  series: EventSeries;
  title: string;
  description?: string;
  location?: string;
  busy: boolean;
  visibility: "default" | "public" | "private";
  attendees: ParsedIcsAttendee[];
  sourceTimeZone?: string;
  kept?: CalendarProperty[];
  keptComponents?: CalendarComponent[];
}

export interface ParsedIcsResult {
  events: ParsedIcsEvent[];
  warnings: string[];
}

/** Common Windows / Exchange / Feishu / DingTalk TZID aliases mapped to canonical IANA zones. */
const TZID_ALIASES: Readonly<Record<string, string>> = {
  "utc": "UTC",
  "gmt": "UTC",
  "etc/utc": "UTC",
  "etc/gmt": "UTC",
  "china standard time": "Asia/Shanghai",
  "beijing": "Asia/Shanghai",
  "asia/beijing": "Asia/Shanghai",
  "cst": "Asia/Shanghai",
  "singapore standard time": "Asia/Singapore",
  "tokyo standard time": "Asia/Tokyo",
  "korea standard time": "Asia/Seoul",
  "taipei standard time": "Asia/Taipei",
  "india standard time": "Asia/Kolkata",
  "pacific standard time": "America/Los_Angeles",
  "mountain standard time": "America/Denver",
  "central standard time": "America/Chicago",
  "eastern standard time": "America/New_York",
  "gmt standard time": "Europe/London",
  "w. europe standard time": "Europe/Berlin",
  "central europe standard time": "Europe/Budapest",
  "central european standard time": "Europe/Warsaw",
  "romance standard time": "Europe/Paris",
  "aus eastern standard time": "Australia/Sydney",
};

const MODELED_PROPS = new Set([
  "UID", "DTSTART", "DTEND", "DURATION", "RRULE", "EXDATE", "RDATE",
  "RECURRENCE-ID", "SUMMARY", "DESCRIPTION", "LOCATION", "TRANSP", "CLASS",
]);

function invalid(message: string): never {
  throw new WorkspaceError("invalid_input", message);
}

/** Linear-time RFC 5545 text unescaping (`\n`, `\N`, `\,`, `\;`, `\\`). */
export function unescapeIcsText(value: string): string {
  if (!value.includes("\\")) return value;
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "\\" && i + 1 < value.length) {
      const next = value[i + 1];
      if (next === "n" || next === "N") { out += "\n"; i++; continue; }
      if (next === "\\" || next === ";" || next === ",") { out += next; i++; continue; }
    }
    out += ch;
  }
  return out;
}

/**
 * Unfolds RFC 5545 content lines in strictly linear O(n) time (no catastrophic regexes).
 * Strips a leading UTF-8 BOM, handles CRLF/LF/CR endings, and joins continuation lines beginning with SP or HTAB.
 */
export function unfoldIcsLines(text: string): string[] {
  const start = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const lines: string[] = [];
  let current = "";
  let hasCurrent = false;
  let i = start;
  const len = text.length;

  while (i < len) {
    let lineEnd = i;
    while (lineEnd < len && text[lineEnd] !== "\r" && text[lineEnd] !== "\n") {
      lineEnd++;
    }
    const segment = text.slice(i, lineEnd);
    // Advance past CRLF, LF, or CR.
    if (lineEnd < len) {
      if (text[lineEnd] === "\r" && lineEnd + 1 < len && text[lineEnd + 1] === "\n") {
        i = lineEnd + 2;
      } else {
        i = lineEnd + 1;
      }
    } else {
      i = len;
    }

    if (segment.length > 0 && (segment[0] === " " || segment[0] === "\t")) {
      if (hasCurrent) {
        current += segment.slice(1);
      } else {
        current = segment.slice(1);
        hasCurrent = true;
      }
    } else {
      if (hasCurrent && current.trim().length > 0) {
        lines.push(current);
      }
      current = segment;
      hasCurrent = segment.length > 0;
    }
  }
  if (hasCurrent && current.trim().length > 0) {
    lines.push(current);
  }
  return lines;
}

/** Linear-time content-line parser splitting `NAME(;PARAM=VAL)*:VALUE` while honoring quoted parameter strings. */
function parseContentLine(line: string): { name: string; params: Record<string, string>; value: string } {
  let colon = -1;
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\"") quoted = !quoted;
    else if (ch === ":" && !quoted) { colon = i; break; }
  }
  if (colon < 1) {
    invalid(`Invalid iCalendar line "${line.slice(0, 48)}": missing property name or colon.`);
  }

  const header = line.slice(0, colon);
  const value = line.slice(colon + 1);

  // Split header by unquoted semicolons in linear time.
  const parts: string[] = [];
  let partStart = 0;
  quoted = false;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i];
    if (ch === "\"") quoted = !quoted;
    else if (ch === ";" && !quoted) {
      parts.push(header.slice(partStart, i));
      partStart = i + 1;
    }
  }
  parts.push(header.slice(partStart));

  const name = (parts[0] ?? "").trim().toUpperCase();
  if (!name) invalid("Invalid iCalendar line: empty property name.");
  const params: Record<string, string> = {};
  for (let idx = 1; idx < parts.length; idx++) {
    const param = parts[idx];
    const eq = param.indexOf("=");
    if (eq <= 0) continue;
    const key = param.slice(0, eq).trim().toUpperCase();
    let val = param.slice(eq + 1).trim();
    if (val.length >= 2 && val[0] === "\"" && val[val.length - 1] === "\"") {
      val = val.slice(1, -1);
    }
    params[key] = val;
  }

  return { name, params, value };
}

type Moment =
  | { kind: "date"; date: PlainDate }
  | { kind: "instant"; instant: Instant }
  | { kind: "local"; local: LocalDateTime; tzid?: string };

function parseDateValue(text: string): PlainDate {
  return plainDate(parsePlainDate(`${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`));
}

function parseLocalValue(text: string): LocalDateTime {
  return localDateTime(parseLocalDateTime(
    `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}T${text.slice(9, 11)}:${text.slice(11, 13)}:${text.slice(13, 15)}`,
  ));
}

function parseMoment(property: CalendarProperty, rawValue = property.value): Moment {
  const text = rawValue.trim();
  if (/^\d{8}$/.test(text)) {
    return { kind: "date", date: parseDateValue(text) };
  }
  if (/^\d{8}T\d{6}Z$/i.test(text)) {
    return { kind: "instant", instant: instant(localMilliseconds(parseLocalValue(text.toUpperCase()))) };
  }
  if (/^\d{8}T\d{6}$/i.test(text)) {
    return {
      kind: "local",
      local: parseLocalValue(text.toUpperCase()),
      ...(property.params.TZID ? { tzid: property.params.TZID } : {}),
    };
  }
  // Tolerate ISO date-only `YYYY-MM-DD` when VALUE=DATE is set.
  if (property.params.VALUE?.toUpperCase() === "DATE" && /^\d{4}-\d{2}-\d{2}$/.test(text)) {
    return { kind: "date", date: plainDate(parsePlainDate(text)) };
  }
  invalid(`${property.name}:${rawValue} is not a valid RFC 5545 DATE or DATE-TIME value.`);
}

function parseDuration(raw: string): { days: number; ms: number } {
  const match = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(raw.trim());
  if (!match || match[1] === "-") invalid(`DURATION:${raw} is not a valid positive RFC 5545 duration.`);
  return {
    days: Number(match[2] ?? 0) * 7 + Number(match[3] ?? 0),
    ms: Number(match[4] ?? 0) * 3_600_000 + Number(match[5] ?? 0) * 60_000 + Number(match[6] ?? 0) * 1000,
  };
}

function resolveZone(tzid: string | undefined, time: ITimeService): string | undefined {
  if (!tzid) return undefined;
  const trimmed = tzid.trim().replace(/^\//, "");
  if (time.isZone(trimmed)) return trimmed;
  const aliased = TZID_ALIASES[trimmed.toLowerCase()];
  if (aliased && time.isZone(aliased)) return aliased;
  return undefined;
}

function visibilityOf(raw: string | undefined): "default" | "public" | "private" {
  const upper = raw?.trim().toUpperCase();
  if (upper === "PRIVATE" || upper === "CONFIDENTIAL") return "private";
  if (upper === "PUBLIC") return "public";
  return "default";
}

function parseAttendee(property: CalendarProperty): ParsedIcsAttendee | undefined {
  const cleaned = property.value.trim().replace(/^mailto:/i, "").trim().toLowerCase();
  if (!cleaned || !cleaned.includes("@") || cleaned.length > 320) return undefined;
  const cn = property.params.CN?.trim();
  return { email: cleaned, ...(cn ? { name: cn } : {}) };
}

/**
 * Parses an RFC 5545 iCalendar (`.ics`) string into bounded, deduplicatable VEVENT records.
 */
export function parseIcsEvents(
  text: string,
  time: ITimeService,
  limits: IcsParseLimits = {},
): ParsedIcsResult {
  const maxBytes = limits.maxBytes ?? EXPORT_IMPORT_MAX_ICS_BYTES;
  const maxEvents = limits.maxEvents ?? EXPORT_IMPORT_MAX_ICS_EVENTS;
  if (typeof text !== "string" || text.trim().length === 0) {
    invalid("The iCalendar (.ics) file is empty.");
  }
  const byteLength = Buffer.byteLength(text, "utf8");
  if (byteLength > maxBytes) {
    invalid(`The iCalendar (.ics) file exceeds the maximum allowed size (${Math.floor(maxBytes / (1024 * 1024))} MiB).`);
  }

  const lines = unfoldIcsLines(text);
  const root: CalendarComponent = { name: "", properties: [], components: [] };
  const stack: CalendarComponent[] = [root];
  let veventCount = 0;

  for (const line of lines) {
    const parsed = parseContentLine(line);
    if (parsed.name === "BEGIN") {
      const compName = parsed.value.trim().toUpperCase();
      if (compName === "VEVENT") {
        veventCount++;
        if (veventCount > maxEvents) {
          invalid(`The iCalendar (.ics) file exceeds the maximum limit of ${maxEvents} events per file.`);
        }
      }
      if (stack.length >= 16) invalid("iCalendar component nesting depth exceeds limit.");
      const component: CalendarComponent = { name: compName, properties: [], components: [] };
      stack[stack.length - 1].components.push(component);
      stack.push(component);
      continue;
    }
    if (parsed.name === "END") {
      const compName = parsed.value.trim().toUpperCase();
      if (stack.length < 2 || stack[stack.length - 1].name !== compName) {
        invalid(`END:${compName} does not match an open iCalendar component.`);
      }
      stack.pop();
      continue;
    }
    stack[stack.length - 1].properties.push({ name: parsed.name, params: parsed.params, value: parsed.value });
  }

  if (stack.length !== 1) {
    invalid(`Unclosed iCalendar component: ${stack[stack.length - 1].name}.`);
  }

  const vevents = root.components
    .flatMap((comp) => comp.name === "VCALENDAR" ? comp.components : [comp])
    .filter((comp) => comp.name === "VEVENT");

  const warnings: string[] = [];
  const byUid = new Map<string, CalendarComponent[]>();
  let syntheticCounter = 0;

  for (const component of vevents) {
    const rawUid = component.properties.find((p) => p.name === "UID")?.value.trim();
    let uid = rawUid;
    if (!uid) {
      syntheticCounter++;
      const dtStart = component.properties.find((p) => p.name === "DTSTART")?.value ?? "";
      const dtEnd = component.properties.find((p) => p.name === "DTEND")?.value ?? "";
      const summary = component.properties.find((p) => p.name === "SUMMARY")?.value ?? "";
      const hash = createHash("sha256").update(`${dtStart}\0${dtEnd}\0${summary}\0${syntheticCounter}`).digest("hex").slice(0, 24);
      uid = `ics-generated-${hash}@open-workspace.local`;
      warnings.push(`Generated fallback UID for event "${unescapeIcsText(summary) || "(untitled)"}" missing a UID property.`);
    }
    const list = byUid.get(uid);
    if (list) list.push(component);
    else byUid.set(uid, [component]);
  }

  const events: ParsedIcsEvent[] = [];
  const one = (comp: CalendarComponent, name: string) => comp.properties.find((p) => p.name === name);

  for (const [uid, group] of byUid) {
    const master = group.find((comp) => !one(comp, "RECURRENCE-ID"));
    if (!master || !one(master, "DTSTART")) {
      warnings.push(`Skipped event "${uid}": missing DTSTART or master VEVENT.`);
      continue;
    }

    let sourceTimeZone: string | undefined;
    const buildTime = (comp: CalendarComponent): EventTime => {
      const startProp = one(comp, "DTSTART")!;
      const start = parseMoment(startProp);
      const endProp = one(comp, "DTEND");
      const durProp = one(comp, "DURATION");
      const dur = durProp ? parseDuration(durProp.value) : undefined;

      if (start.kind === "date") {
        const end = endProp ? parseMoment(endProp) : undefined;
        let endDate = end?.kind === "date" ? end.date : addDays(start.date, dur ? Math.max(1, dur.days) : 1);
        if (endDate <= start.date) endDate = addDays(start.date, 1);
        return { kind: "allDay", start: start.date, end: endDate };
      }

      const defaultLengthMs = 60 * 60 * 1000;
      const computeEndMs = (startMs: number) => startMs + (dur ? dur.days * 86_400_000 + dur.ms : defaultLengthMs);

      if (start.kind === "instant") {
        const end = endProp ? parseMoment(endProp) : undefined;
        const startMs = epochMilliseconds(start.instant);
        const endMs = end?.kind === "instant" ? Math.max(startMs, epochMilliseconds(end.instant)) : computeEndMs(startMs);
        return { kind: "instant", start: start.instant, end: instant(endMs) };
      }

      const zone = resolveZone(start.tzid, time);
      if (start.tzid && !zone) {
        sourceTimeZone = start.tzid;
        warnings.push(`Event "${uid}" uses unrecognized timezone "${start.tzid}"; kept as floating local time.`);
      }

      const startLocalMs = localMilliseconds(start.local);
      let endLocal = localFromMilliseconds(computeEndMs(startLocalMs));
      const end = endProp ? parseMoment(endProp) : undefined;
      if (end?.kind === "local") {
        endLocal = end.local;
        const endZone = resolveZone(end.tzid, time);
        if (zone && endZone && endZone !== zone) {
          const endInstant = time.toInstant(end.local, endZone, icalendarDstPolicy).instant;
          if (endInstant) endLocal = time.toLocal(endInstant, zone);
        }
        if (localMilliseconds(endLocal) < startLocalMs) endLocal = start.local;
      } else if (end?.kind === "instant" && zone) {
        endLocal = time.toLocal(end.instant, zone);
      }

      return zone
        ? { kind: "zoned", start: start.local, end: endLocal, timeZone: zone, dst: { ...icalendarDstPolicy } }
        : { kind: "floating", start: start.local, end: endLocal };
    };

    let seriesTime: EventTime;
    try {
      seriesTime = buildTime(master);
    } catch (error) {
      warnings.push(`Skipped event "${uid}": ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }

    const series: EventSeries = { uid, time: seriesTime };

    const recurrenceIdOf = (prop: CalendarProperty, val = prop.value): string | undefined => {
      try {
        const at = parseMoment(prop, val);
        if (series.time.kind === "allDay") {
          return at.kind === "date" ? at.date : at.kind === "local" ? at.local.slice(0, 10) : at.instant.slice(0, 10);
        }
        if (series.time.kind === "instant") {
          return at.kind === "instant" ? at.instant : undefined;
        }
        if (at.kind === "local") return at.local;
        if (at.kind === "instant" && series.time.kind === "zoned") {
          return time.toLocal(at.instant, series.time.timeZone);
        }
        return undefined;
      } catch {
        return undefined;
      }
    };

    const rrule = one(master, "RRULE")?.value.trim();
    if (rrule) {
      series.recurrence = rrule.replace(/^RRULE:/i, "");
      try {
        parseRecurrence(series.recurrence, series.time.kind);
      } catch (problem) {
        if (!isWorkspaceError(problem)) throw problem;
        warnings.push(`Event "${uid}" kept recurrence rule "${series.recurrence}" as written (${problem.message}).`);
      }
    }

    for (const propName of ["EXDATE", "RDATE"] as const) {
      const ids: string[] = [];
      for (const prop of master.properties.filter((p) => p.name === propName)) {
        if (prop.params.VALUE?.toUpperCase() === "PERIOD") continue;
        for (const piece of prop.value.split(",")) {
          const rid = recurrenceIdOf(prop, piece);
          if (rid) ids.push(rid);
        }
      }
      if (ids.length) series[propName === "EXDATE" ? "exdates" : "rdates"] = ids;
    }

    const overrides: SeriesOverride[] = [];
    for (const comp of group) {
      const ridProp = one(comp, "RECURRENCE-ID");
      if (!ridProp) continue;
      const recurrenceId = recurrenceIdOf(ridProp);
      if (!recurrenceId) continue;
      if (one(comp, "STATUS")?.value.trim().toUpperCase() === "CANCELLED") {
        overrides.push({ recurrenceId, cancelled: true });
      } else if (one(comp, "DTSTART")) {
        try {
          const changed = buildTime(comp);
          if (changed.kind === series.time.kind) overrides.push({ recurrenceId, time: changed });
        } catch {
          warnings.push(`Skipped malformed recurrence override ${recurrenceId} for event "${uid}".`);
        }
      }
    }
    if (overrides.length) series.overrides = overrides;

    const summaryRaw = one(master, "SUMMARY")?.value;
    const descriptionRaw = one(master, "DESCRIPTION")?.value;
    const locationRaw = one(master, "LOCATION")?.value;
    const transpRaw = one(master, "TRANSP")?.value;
    const classRaw = one(master, "CLASS")?.value;

    const attendees: ParsedIcsAttendee[] = [];
    const seenEmails = new Set<string>();
    for (const prop of master.properties) {
      if (prop.name !== "ATTENDEE") continue;
      const att = parseAttendee(prop);
      if (att && !seenEmails.has(att.email)) {
        seenEmails.add(att.email);
        attendees.push(att);
      }
    }

    const kept = master.properties.filter((p) => !MODELED_PROPS.has(p.name));
    events.push({
      series,
      title: summaryRaw !== undefined ? unescapeIcsText(summaryRaw).trim() : "",
      ...(descriptionRaw !== undefined && descriptionRaw.length > 0 ? { description: unescapeIcsText(descriptionRaw) } : {}),
      ...(locationRaw !== undefined && locationRaw.length > 0 ? { location: unescapeIcsText(locationRaw).trim() } : {}),
      busy: transpRaw?.trim().toUpperCase() !== "TRANSPARENT",
      visibility: visibilityOf(classRaw),
      attendees,
      ...(sourceTimeZone ? { sourceTimeZone } : {}),
      ...(kept.length > 0 ? { kept } : {}),
      ...(master.components.length > 0 ? { keptComponents: master.components } : {}),
    });
  }

  return { events, warnings };
}
